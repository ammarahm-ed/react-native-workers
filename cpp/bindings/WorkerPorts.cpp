#include "WorkerPorts.h"

#include <deque>
#include <initializer_list>
#include <functional>
#include <mutex>
#include <unordered_set>
#include <unordered_map>
#include <utility>
#include <vector>

#include "../core/MessageCodec.h"
#include "../public/rn_transferable.h"

namespace facebook::react::workers {

using namespace facebook::jsi;

namespace {

struct Queued {
  Message message;
  // Ports travelling inside the message; they belong to whoever receives it.
  std::vector<uint64_t> ports;
};

struct Port {
  uint64_t peer = 0;
  // The runtime that owns the port; 0 while it is in transit, carried by a
  // message (a payload of Message::transferables).
  uint32_t owner = 0;
  // Bumped each time the port is assigned to a runtime, so the finalizer of a
  // JS object the port has since left, and the payload of a message that carried
  // it earlier, cannot close or take it.
  uint64_t generation = 0;
  bool started = false;
  // The entangled port was closed: this one closes once its queue is delivered.
  bool peerClosed = false;
  // In transit, in a message that sits in some port's queue (as opposed to one
  // on its way over a worker channel, which only that channel's runtime holds).
  bool queued = false;
  // The runtime a drain task is already scheduled on, so a burst of posts
  // schedules one.
  uint32_t drainFor = 0;
  std::deque<Queued> queue;
};

using Task = std::function<void(Runtime&)>;
// What to do once the lock is released: work for a runtime's invoker, and
// messages whose destruction closes the ports they carry (a payload's destructor
// takes the lock).
struct Pending {
  std::vector<std::pair<std::shared_ptr<CallInvoker>, Task>> tasks;
  std::vector<Message> garbage;
  void emplace_back(std::shared_ptr<CallInvoker> invoker, Task task) {
    tasks.emplace_back(std::move(invoker), std::move(task));
  }
};

void callGlobal(Runtime& rt, const char* name, uint64_t id) {
  try {
    Value fn = rt.global().getProperty(rt, name);
    if (fn.isObject() && fn.asObject(rt).isFunction(rt)) {
      fn.asObject(rt).asFunction(rt).call(rt, static_cast<double>(id));
    }
  } catch (...) {
  }
}

class Router {
 public:
  static Router& get() {
    // Never destroyed: a finalizer may run during process teardown.
    static Router* router = new Router();
    return *router;
  }

  uint32_t registerRuntime(std::shared_ptr<CallInvoker> invoker) {
    std::lock_guard<std::mutex> lock(mutex_);
    uint32_t id = nextRuntime_++;
    runtimes_[id] = std::move(invoker);
    return id;
  }

  void unregisterRuntime(uint32_t runtime) {
    Pending pending;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      if (runtimes_.erase(runtime) == 0) return;
      std::vector<uint64_t> doomed;
      for (auto& entry : ports_) {
        if (entry.second.owner == runtime) doomed.push_back(entry.first);
      }
      for (uint64_t id : doomed) closeLocked(id, pending);
    }
    run(std::move(pending));
  }

  std::pair<uint64_t, uint64_t> create(uint32_t runtime) {
    std::lock_guard<std::mutex> lock(mutex_);
    uint64_t a = nextPort_++;
    uint64_t b = nextPort_++;
    // A runtime that was unregistered owns nothing: its channel starts closed.
    if (runtimes_.count(runtime) == 0) return {0, 0};
    for (auto [id, peer] : {std::pair{a, b}, std::pair{b, a}}) {
      Port& p = ports_[id];
      p.peer = peer;
      p.owner = runtime;
      p.generation = ++nextGeneration_;
    }
    return {a, b};
  }

  // The generation the JS object for `id` is tied to; 0 if `runtime` is not
  // the owner.
  uint64_t track(uint64_t id, uint32_t runtime) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = ports_.find(id);
    return it != ports_.end() && it->second.owner == runtime
        ? it->second.generation
        : 0;
  }

  enum class Ownership {
    // `runtime` owns `id` as the JS object tied to `generation`.
    Owned,
    // The row is gone: the entangled port closed (and this object has not been
    // told yet). The port can still be sent; it arrives closed.
    Gone,
    // Taken by someone else, or the object is a stale one.
    Other,
  };

  Ownership ownership(uint64_t id, uint32_t runtime, uint64_t generation) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = ports_.find(id);
    if (it == ports_.end()) return Ownership::Gone;
    return it->second.owner == runtime && it->second.generation == generation
        ? Ownership::Owned
        : Ownership::Other;
  }

  void start(uint64_t id, uint32_t runtime) {
    Pending pending;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      auto it = ports_.find(id);
      if (it == ports_.end() || it->second.owner != runtime) return;
      it->second.started = true;
      if (!it->second.queue.empty() || it->second.peerClosed) {
        scheduleDrain(runtime, id, pending);
      }
    }
    run(std::move(pending));
  }

  // The message carrying `id` has encoded: the port leaves its owner, and
  // belongs to the message until a runtime adopts it.
  void detach(uint64_t id, uint32_t runtime, uint64_t generation) {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = ports_.find(id);
    if (it == ports_.end() || it->second.owner != runtime ||
        it->second.generation != generation) {
      return;
    }
    it->second.owner = 0;
    it->second.started = false;
    it->second.queued = false;
  }

  // The message that carried `id` (taken at `generation`) is gone and nobody
  // took the port over: it is closed. A port that is owned again, or that has
  // since been sent on by a later transfer, is not this payload's to close.
  void dropped(uint64_t id, uint64_t generation) {
    Pending pending;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      auto it = ports_.find(id);
      if (it == ports_.end() || it->second.owner != 0 ||
          it->second.generation != generation) {
        return;
      }
      closeLocked(id, pending);
    }
    run(std::move(pending));
  }

  // The port arrived at `runtime`, in a message whose payload was made at
  // `generation`. False when it was closed on the way, or has been taken
  // already (a shared UIWorker decodes a message once per connection: the first
  // handle gets the port).
  bool adopt(uint64_t id, uint32_t runtime, uint64_t generation) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (runtimes_.count(runtime) == 0) return false;
    auto it = ports_.find(id);
    if (it == ports_.end() || it->second.owner != 0 ||
        it->second.generation != generation) {
      return false;
    }
    Port& p = it->second;
    p.owner = runtime;
    p.started = false;
    p.queued = false;
    p.generation = ++nextGeneration_;
    return true;
  }

  // Queue `message` for the port `to`. A message that has nowhere to go is
  // dropped, and with it the ports it carries.
  void post(uint64_t to, Message&& message) {
    Pending pending;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      auto target = ports_.find(to);
      if (target == ports_.end()) {
        pending.garbage.push_back(std::move(message));
      } else {
        std::vector<uint64_t> ports = portsOf(message);
        for (uint64_t id : ports) {
          auto row = ports_.find(id);
          // Already closed from the other end: it travels as a closed port.
          if (row != ports_.end()) row->second.queued = true;
        }
        Port& t = target->second;
        t.queue.push_back({std::move(message), std::move(ports)});
        if (t.owner != 0 && t.started) scheduleDrain(t.owner, to, pending);
      }
    }
    run(std::move(pending));
  }

  void close(uint64_t id, uint32_t runtime) {
    Pending pending;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      auto it = ports_.find(id);
      if (it == ports_.end() || it->second.owner != runtime) return;
      closeLocked(id, pending);
    }
    run(std::move(pending));
  }

  // The JS object for the port was garbage collected.
  void release(uint64_t id, uint32_t runtime, uint64_t generation) {
    Pending pending;
    {
      std::lock_guard<std::mutex> lock(mutex_);
      auto it = ports_.find(id);
      if (it == ports_.end() || it->second.owner != runtime ||
          it->second.generation != generation) {
        return;
      }
      // No notice to `runtime` itself: the object is gone, and its table entry
      // is dropped when the dead WeakRef is next looked at. (This runs from a
      // finalizer, possibly while the runtime is being torn down.)
      closeLocked(id, pending);
    }
    run(std::move(pending));
  }

  // On `runtime`'s thread: hand it the messages queued for `id`, one at a time
  // (a handler may transfer the port away, which ends the loop). At most a batch
  // per task, so a flood does not starve the rest of the runtime's work.
  void drain(Runtime& rt, uint64_t id, uint32_t runtime) {
    for (int delivered = 0;; delivered++) {
      Queued item;
      bool finished = false;
      bool more = false;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = ports_.find(id);
        if (it != ports_.end() && delivered == 0 &&
            it->second.drainFor == runtime) {
          it->second.drainFor = 0;
        }
        if (it == ports_.end() || it->second.owner != runtime ||
            !it->second.started) {
          return;
        }
        Port& p = it->second;
        if (p.queue.empty()) {
          if (p.peerClosed) {
            ports_.erase(it);
            finished = true;
          } else {
            return;
          }
        } else if (delivered >= kDrainBatch) {
          more = true;
        } else {
          item = std::move(p.queue.front());
          p.queue.pop_front();
          // In this thread's hands now: whatever it cannot take over closes
          // with the message (a payload's destructor).
          for (uint64_t carried : item.ports) {
            auto c = ports_.find(carried);
            if (c != ports_.end()) c->second.queued = false;
          }
        }
      }
      if (more) {
        Pending pending;
        {
          std::lock_guard<std::mutex> lock(mutex_);
          scheduleDrain(runtime, id, pending);
        }
        run(std::move(pending));
        return;
      }
      if (finished) {
        callGlobal(rt, "__rnwpClosed", id);
        return;
      }
      Value value = Value::undefined();
      std::vector<Value> transferred;
      bool decoded = true;
      try {
        value = decode(rt, item.message, &transferred);
      } catch (...) {
        decoded = false;
      }
      try {
        if (decoded) {
          rt.global()
              .getPropertyAsFunction(rt, "__rnwpDeliver")
              .call(
                  rt,
                  static_cast<double>(id),
                  std::move(value),
                  transferredArray(rt, transferred));
        } else {
          // A payload this runtime cannot rebuild: the port's `messageerror`,
          // and what was rebuilt of it is handed back to be closed.
          rt.global()
              .getPropertyAsFunction(rt, "__rnwpMessageError")
              .call(
                  rt,
                  static_cast<double>(id),
                  transferredArray(rt, transferred));
        }
      } catch (...) {
      }
      // `item` ends here, with whatever it carried that nothing took over.
    }
  }

  // The ids of the ports `message` carries.
  static std::vector<uint64_t> portsOf(const Message& message);

 private:
  static constexpr int kDrainBatch = 64;

  void run(Pending&& pending) {
    for (auto& entry : pending.tasks) {
      entry.first->invokeAsync(std::move(entry.second));
    }
    // Last, and with the lock released: each message that goes takes the ports
    // it still carried with it.
    pending.garbage.clear();
  }

  void notify(uint32_t runtime, uint64_t id, Pending& pending) {
    auto it = runtimes_.find(runtime);
    if (it == runtimes_.end()) return;
    pending.emplace_back(it->second, [id](Runtime& rt) {
      callGlobal(rt, "__rnwpClosed", id);
    });
  }

  void scheduleDrain(uint32_t runtime, uint64_t id, Pending& pending) {
    auto it = runtimes_.find(runtime);
    if (it == runtimes_.end()) return;
    auto row = ports_.find(id);
    if (row != ports_.end()) {
      if (row->second.drainFor == runtime) return;
      row->second.drainFor = runtime;
    }
    pending.emplace_back(it->second, [id, runtime](Runtime& rt) {
      Router::get().drain(rt, id, runtime);
    });
  }

  // Closes the ports carried by messages that nothing can ever deliver: a
  // carried port is deliverable only when whatever carries it is owned by a
  // runtime or on its way over a worker channel.
  void sweepCarried(Pending& pending) {
    std::unordered_set<uint64_t> reachable;
    std::vector<uint64_t> stack;
    for (auto& entry : ports_) {
      if (entry.second.owner != 0 || !entry.second.queued) {
        stack.push_back(entry.first);
      }
    }
    while (!stack.empty()) {
      uint64_t id = stack.back();
      stack.pop_back();
      auto it = ports_.find(id);
      if (it == ports_.end()) continue;
      for (const Queued& q : it->second.queue) {
        for (uint64_t carried : q.ports) {
          if (reachable.insert(carried).second) stack.push_back(carried);
        }
      }
    }
    std::vector<uint64_t> doomed;
    for (auto& entry : ports_) {
      if (entry.second.owner == 0 && entry.second.queued &&
          reachable.count(entry.first) == 0) {
        doomed.push_back(entry.first);
      }
    }
    for (uint64_t id : doomed) closeLocked(id, pending);
  }

  // Closes `id`. Its entangled port keeps what was already queued for it and
  // closes after delivering it; its owner is told, even when that is the runtime
  // that initiated the close (the object for `id` itself knows already). A
  // runtime that was unregistered cannot be told, which is what is wanted.
  void closeLocked(uint64_t id, Pending& pending) {
    auto it = ports_.find(id);
    if (it == ports_.end()) return;
    Port p = std::move(it->second);
    ports_.erase(it);
    // A message that was never delivered takes its ports down with it.
    for (Queued& q : p.queue) pending.garbage.push_back(std::move(q.message));
    auto peer = ports_.find(p.peer);
    if (peer == ports_.end()) return;
    peer->second.peerClosed = true;
    if (!peer->second.queue.empty()) {
      if (peer->second.owner != 0 && peer->second.started) {
        scheduleDrain(peer->second.owner, p.peer, pending);
      } else if (peer->second.owner == 0 && peer->second.queued) {
        // It rides in a queue; if that queue can never be delivered (ports
        // that carry each other) nothing will ever drain it.
        sweepCarried(pending);
      }
      return;
    }
    uint32_t owner = peer->second.owner;
    ports_.erase(peer);
    if (owner != 0) notify(owner, p.peer, pending);
  }

  // Nothing that runs JS, a finalizer or `invokeAsync` may happen while this is
  // held (a PortToken finalizer can run on any thread, mid-GC, and so can the
  // destructor of a message's payloads): such work is collected in a `Pending`
  // and run after the lock is released.
  std::mutex mutex_;
  std::unordered_map<uint32_t, std::shared_ptr<CallInvoker>> runtimes_;
  std::unordered_map<uint64_t, Port> ports_;
  uint32_t nextRuntime_ = 1;
  uint64_t nextPort_ = 1;
  uint64_t nextGeneration_ = 0;
};

// Ties a port to the JS object that represents it: when the object is
// collected the port is closed (unless the port has since moved on).
class PortToken : public NativeState {
 public:
  PortToken(uint64_t id, uint32_t runtime, uint64_t generation)
      : id_(id), runtime_(runtime), generation_(generation) {}
  ~PortToken() override { Router::get().release(id_, runtime_, generation_); }

  uint64_t id() const { return id_; }
  uint32_t runtime() const { return runtime_; }
  uint64_t generation() const { return generation_; }

 private:
  uint64_t id_;
  uint32_t runtime_;
  uint64_t generation_;
};

// ---- MessagePort as a transferable ----------------------------------------
//
// Ports use the same API a third-party library does (cpp/public/rn_transferable.h):
// the codec knows nothing about them. A port in a transfer list becomes a
// payload that owns it while the message is in flight; when the message is
// dropped, could not be decoded, or its receiver is gone, the payload's
// destructor closes the port.

constexpr const char* kPortProviderName = "react-native-workers.MessagePort";

struct PortPayload {
  uint64_t id;
  uint64_t peer;
  uint64_t generation;
  PortPayload(uint64_t i, uint64_t p, uint64_t g) : id(i), peer(p), generation(g) {}
  ~PortPayload() { Router::get().dropped(id, generation); }
};

// The token of a port object (the class in src/ports.ts), or null for anything
// else, including a port that was created already closed.
std::shared_ptr<PortToken> tokenOf(Runtime& rt, const Object& obj) {
  Value brand = obj.getProperty(rt, "__rnwpPort");
  if (!brand.isBool() || !brand.getBool() || !obj.hasNativeState(rt)) {
    return nullptr;
  }
  // Checked, not assumed: the state could be some other library's.
  return std::dynamic_pointer_cast<PortToken>(
      obj.getNativeState<NativeState>(rt));
}

bool isPortObject(Runtime& rt, const Object& obj) {
  Value brand = obj.getProperty(rt, "__rnwpPort");
  return brand.isBool() && brand.getBool();
}

bool portClosedInJs(Runtime& rt, const Object& obj) {
  Value closed = obj.getProperty(rt, "_closed");
  return closed.isBool() && closed.getBool();
}

bool portSentInJs(Runtime& rt, const Object& obj) {
  Value sent = obj.getProperty(rt, "_sent");
  return sent.isBool() && sent.getBool();
}

RNTransferablePayload portTransfer(Runtime& rt, const Object& obj) {
  if (!isPortObject(rt, obj) || portSentInJs(rt, obj)) return nullptr;
  Value peerValue = obj.getProperty(rt, "_peer");
  if (!peerValue.isNumber()) return nullptr;
  auto token = tokenOf(rt, obj);
  // A port that was closed can still be sent: it arrives closed. (Id 0 is no
  // row, so its payload has nothing to adopt and nothing to close.)
  if (!token || portClosedInJs(rt, obj)) {
    return std::make_shared<PortPayload>(
        0, static_cast<uint64_t>(peerValue.getNumber()), 0);
  }
  if (Router::get().ownership(token->id(), token->runtime(), token->generation()) ==
      Router::Ownership::Other) {
    return nullptr;
  }
  return std::make_shared<PortPayload>(
      token->id(),
      static_cast<uint64_t>(peerValue.getNumber()),
      token->generation());
}

void portCommit(Runtime& rt, const Object& obj) {
  auto token = tokenOf(rt, obj);
  // Closed before it was sent: nothing to detach, and it stays closed.
  if (!token || portClosedInJs(rt, obj)) return;
  Router::get().detach(token->id(), token->runtime(), token->generation());
  // The object stops being the port.
  obj.getPropertyAsFunction(rt, "_moved").callWithThis(rt, obj);
}

bool portIsDetached(Runtime& rt, const Object& obj) {
  if (!isPortObject(rt, obj)) return false;
  // Sent away already. A port that is merely closed is not detached.
  if (portSentInJs(rt, obj)) return true;
  auto token = tokenOf(rt, obj);
  if (!token || portClosedInJs(rt, obj)) return false;
  return Router::get().ownership(
             token->id(), token->runtime(), token->generation()) ==
      Router::Ownership::Other;
}

uint32_t selfRuntime(Runtime& rt) {
  return portRuntimeOf(rt);
}

Value portDeserialize(Runtime& rt, const RNTransferablePayload& payload) {
  auto* p = static_cast<PortPayload*>(payload.get());
  uint32_t runtime = selfRuntime(rt);
  // Before the port is taken: if there is no way to make its object, it stays
  // with the message and closes with it.
  Function revive = rt.global().getPropertyAsFunction(rt, "__rnwpRevive");
  bool alive = Router::get().adopt(p->id, runtime, p->generation);
  try {
    return revive.call(
        rt,
        static_cast<double>(p->id),
        static_cast<double>(p->peer),
        alive);
  } catch (...) {
    if (alive) Router::get().close(p->id, runtime);
    throw;
  }
}

const RNTransferable kPortProvider = {
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS,
    kPortProviderName,
    /*clone*/ nullptr,
    /*transfer*/ portTransfer,
    /*commit*/ portCommit,
    /*is_detached*/ portIsDetached,
    /*deserialize*/ portDeserialize,
};

std::vector<uint64_t> Router::portsOf(const Message& message) {
  std::vector<uint64_t> ids;
  for (const auto& entry : message.transferables) {
    if (entry.provider == &kPortProvider) {
      ids.push_back(static_cast<PortPayload*>(entry.payload.get())->id);
    }
  }
  return ids;
}

void define(
    Runtime& rt,
    const char* name,
    unsigned argc,
    std::function<Value(Runtime&, const Value*, size_t)> fn) {
  rt.global().setProperty(
      rt,
      name,
      Function::createFromHostFunction(
          rt,
          PropNameID::forAscii(rt, name),
          argc,
          [fn = std::move(fn)](
              Runtime& rt, const Value&, const Value* args, size_t count)
              -> Value { return fn(rt, args, count); }));
}

double number(const Value* args, size_t count, size_t index) {
  return index < count && args[index].isNumber() ? args[index].getNumber() : 0;
}

uint64_t toId(const Value* args, size_t count, size_t index) {
  double n = number(args, count, index);
  // Ids are positive integers; anything else is "none".
  return n >= 1 && n < 9007199254740992.0 ? static_cast<uint64_t>(n) : 0;
}

} // namespace

uint32_t registerPortRuntime(std::shared_ptr<CallInvoker> invoker) {
  return Router::get().registerRuntime(std::move(invoker));
}

void unregisterPortRuntime(uint32_t runtime) {
  if (runtime != 0) Router::get().unregisterRuntime(runtime);
}

uint32_t portRuntimeOf(Runtime& rt) {
  try {
    Value fn = rt.global().getProperty(rt, "__rnwpSelf");
    if (fn.isObject() && fn.asObject(rt).isFunction(rt)) {
      Value id = fn.asObject(rt).asFunction(rt).call(rt);
      if (id.isNumber()) return static_cast<uint32_t>(id.getNumber());
    }
  } catch (...) {
  }
  return 0;
}

void installPortBindings(Runtime& rt, uint32_t runtime) {
  if (portRuntimeOf(rt) != 0) return;
  Router& router = Router::get();

  define(rt, "__rnwpSelf", 0, [runtime](Runtime&, const Value*, size_t) {
    return Value(static_cast<double>(runtime));
  });

  define(rt, "__rnwpCreate", 0, [&router, runtime](Runtime& rt, const Value*, size_t) {
    auto [a, b] = router.create(runtime);
    Array out(rt, 2);
    out.setValueAtIndex(rt, 0, static_cast<double>(a));
    out.setValueAtIndex(rt, 1, static_cast<double>(b));
    return Value(rt, out);
  });

  define(rt, "__rnwpTrack", 2, [&router, runtime](Runtime& rt, const Value* args, size_t count) {
    if (count < 2 || !args[0].isObject()) return Value::undefined();
    auto id = toId(args, count, 1);
    uint64_t generation = router.track(id, runtime);
    if (generation != 0) {
      args[0].asObject(rt).setNativeState(
          rt, std::make_shared<PortToken>(id, runtime, generation));
    }
    return Value::undefined();
  });

  define(rt, "__rnwpStart", 1, [&router, runtime](Runtime&, const Value* args, size_t count) {
    router.start(toId(args, count, 0), runtime);
    return Value::undefined();
  });

  // (to, value, transferList): encodes like any postMessage, so what the data
  // holds and the transfer list names is the codec's business.
  define(rt, "__rnwpPost", 3, [&router](Runtime& rt, const Value* args, size_t count) {
    if (count < 3) return Value::undefined();
    Message message;
    try {
      message = encode(rt, args[1], args[2]);
    } catch (const DataCloneError& e) {
      throw makeDataCloneError(rt, e);
    }
    router.post(toId(args, count, 0), std::move(message));
    return Value::undefined();
  });

  define(rt, "__rnwpClose", 1, [&router, runtime](Runtime&, const Value* args, size_t count) {
    router.close(toId(args, count, 0), runtime);
    return Value::undefined();
  });

  // The ports provider is registered the way any library's is.
  RN_TRANSFERABLE_REGISTER(rt, &kPortProvider);
}

} // namespace facebook::react::workers
