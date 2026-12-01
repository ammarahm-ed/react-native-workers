#include "Worker.h"

#include "../bindings/WorkerExpoModules.h"
#include "../bindings/WorkerGlobalScope.h"
#include "../bindings/WorkerPorts.h"
#include "../bindings/WorkerThreads.h"
#include "../bindings/WorkerTurboModules.h"
#include "../runtime/HermesWorkerHost.h"
#include "../runtime/MainThreadScheduler.h"
#include "../runtime/UiWorkerHost.h"
#include "SharedBuffer.h"
#include "SharedStore.h"
#include "SharedValue.h"

#include <cstdio>
#include <utility>

#if defined(__ANDROID__)
#include <android/log.h>
#endif

namespace facebook::react::workers {

using namespace facebook::jsi;

namespace {
void platformLog(
    uint32_t id,
    const std::string& level,
    const std::string& text) {
#if defined(__ANDROID__)
  int prio = ANDROID_LOG_INFO;
  if (level == "warn") prio = ANDROID_LOG_WARN;
  else if (level == "error") prio = ANDROID_LOG_ERROR;
  else if (level == "debug") prio = ANDROID_LOG_DEBUG;
  __android_log_print(prio, "RNWorker", "[%u] %s", id, text.c_str());
#else
  fprintf(stderr, "[RNWorker %u] %s: %s\n", id, level.c_str(), text.c_str());
#endif
}
} // namespace

Worker::Worker(
    uint32_t id,
    std::string name,
    uint32_t maxHeapMb,
    HostDelivery* delivery,
    bool ui,
    bool nativeModules,
    bool inspectable)
    : id_(id),
      name_(std::move(name)),
      maxHeapMb_(maxHeapMb),
      delivery_(delivery),
      ui_(ui),
      nativeModules_(nativeModules),
      inspectable_(inspectable) {}

Worker::~Worker() {
  unregisterPortRuntime(portRuntime_);
}

WorkerHooks Worker::makeHooks(const std::string& sourceUrl) {
  WorkerHooks h;
  h.sourceUrl = sourceUrl;
  uint32_t id = id_;
  HostDelivery* d = delivery_;
  WorkerRuntimeHost* host = host_.get();

  h.onPostMessage = [d, id](Message message) {
    d->deliverMessage(id, std::move(message));
  };
  h.onClose = [d, id, host] {
    host->requestShutdown(/*immediate=*/false);
    d->workerClosed(id);
  };
  h.onLog = [d, id](const std::string& level, const std::string& text) {
    // Both destinations on purpose: the platform log keeps working when no JS
    // host is attached (native-API workers, early startup), and the host gets a
    // tagged copy so worker output shows up where app logs already are.
    platformLog(id, level, text);
    d->deliverLog(id, level, text);
  };
  h.onReportError = [d, id](WorkerError e) {
    d->deliverError(id, std::move(e));
  };
  h.onSetTimer = [host](
                     std::shared_ptr<Function> cb, double ms, bool repeat) {
    return host->addTimer(std::move(cb), ms, repeat);
  };
  h.onClearTimer = [host](uint32_t tid) { host->clearTimer(tid); };
  h.onEnableDeviceEvents = [d, id] { d->enableDeviceEvents(id); };
  return h;
}

void Worker::start(std::string code, std::string sourceUrl) {
  if (ui_) {
    auto scheduler = getMainThreadScheduler();
    if (!scheduler) {
      WorkerError err;
      err.message =
          "UIWorker is not available: no main-thread scheduler is registered "
          "on this platform.";
      delivery_->deliverError(id_, std::move(err));
      return;
    }
    host_ =
        std::make_unique<UiWorkerHost>(name_, maxHeapMb_, scheduler, inspectable_);
  } else {
    host_ = std::make_unique<HermesWorkerHost>(name_, maxHeapMb_);
  }
  std::string url = sourceUrl;
  // Capture everything the worker thread needs BY VALUE now, on the host thread.
  // The install lambda must NOT touch `this` (the Worker) or `host_` (the
  // unique_ptr): the Worker can be reaped while its thread is still starting up,
  // and unique_ptr destruction nulls the pointer *before* the host destructor
  // joins the thread — so a worker-thread read of host_ could see null and crash.
  // The host outlives its own thread (its destructor joins), so a raw host
  // pointer and its CallInvoker stay valid throughout, and the host owns the
  // per-worker TurboModule manager lifetime via retain().
  WorkerRuntimeHost* host = host_.get();
  auto workerInvoker = host_->callInvoker();
  // Registered here, on the host thread, so a port can be sent to this worker
  // (and closed if it never starts) before its thread is up.
  portRuntime_ = registerPortRuntime(workerInvoker);
  uint32_t portRuntime = portRuntime_;
  WorkerHooks hooks = makeHooks(url);
  bool nativeModules = nativeModules_;
  host_->start(
      std::move(code),
      url,
      [host, workerInvoker, hooks = std::move(hooks), nativeModules,
       portRuntime](Runtime& rt) {
        installWorkerGlobalScope(rt, hooks);
        installPortBindings(rt, portRuntime);
        // Native modules (incl. nested Worker creation) available in the worker.
        // The heavy platform (Java/ObjC) manager is only built when opted in; its
        // cleanup runs on the worker thread before the runtime is destroyed.
        auto tmCleanup =
            installWorkerTurboModules(rt, workerInvoker, nativeModules);
        // When a worker opts into native modules AND the app is an Expo app,
        // install the Expo Modules API (`global.expo` + `requireNativeModule`) into
        // this worker runtime. No-op on non-Expo apps.
        //
        // BOTH platforms build a real per-worker Expo AppContext, so Expo's own
        // code installs `global.expo` against the WORKER runtime and nothing has
        // to cross runtimes:
        //  * iOS (ios/WorkerExpoModules.mm): an `ExpoRuntime` wrapping this
        //    worker's runtime is handed to a Swift factory, and assigning it to
        //    AppContext._runtime runs Expo's own prepareRuntime(). Falls back to
        //    the legacy forwarding host object on an SDK without `EXRuntime`.
        //  * Android (cpp/bindings/WorkerExpoModulesAndroid.cpp): Expo's JNI
        //    install takes a raw runtime pointer + CallInvoker directly.
        // The installer returns a teardown thunk — releasing the per-worker
        // AppContext — run on the worker thread in setPreDestroy below.
        std::function<void()> expoCleanup;
        if (nativeModules) {
          expoCleanup = installExpoModulesInWorker(rt, workerInvoker);
        }
        // SharedStore: schedule this worker's watcher callbacks on its own loop.
        // Post through the worker's CallInvoker, NOT the raw host: a SharedStore
        // subscription lives in the process-global store and can outlive this
        // worker (terminate does not unsubscribe it), so a later set()/delete()
        // from any runtime will call this poster after the host is gone. The
        // CallInvoker goes inert when the host is destroyed (drops the task
        // safely), whereas a raw `host->post` would dereference freed memory.
        auto storeCleanup =
            installSharedStore(rt, [workerInvoker](std::function<void(Runtime&)> fn) {
              workerInvoker->invokeAsync(std::move(fn));
            });
        // SharedValue: same safe-poster contract as SharedStore.
        auto valueCleanup =
            installSharedValue(rt, [workerInvoker](std::function<void(Runtime&)> fn) {
              workerInvoker->invokeAsync(std::move(fn));
            });
        // SharedBuffer: raw shared memory + named locks (no callbacks/cleanup).
        installSharedBuffer(rt);
        // Experimental `Thread` API: run THIS runtime on another thread. Gated
        // behind enableMultiThreadingExperimental() in JS. Promise settlement
        // goes back through the worker's own CallInvoker (same inert-on-teardown
        // contract as SharedStore/SharedValue above), which is what keeps an
        // `await` from resuming user code on a foreign thread.
        auto threadsCleanup = installWorkerThreads(
            rt,
            host->runtimeLock(),
            [workerInvoker](std::function<void(Runtime&)> fn) {
              workerInvoker->invokeAsync(std::move(fn));
            });
        // Run the teardowns on the worker thread with the runtime still alive,
        // right before it is destroyed: drop this worker's store/value
        // subscriptions (so no stale callback lingers), then invalidate the
        // platform TurboModule manager.
        host->setPreDestroy([portRuntime, storeCleanup = std::move(storeCleanup),
                             valueCleanup = std::move(valueCleanup),
                             tmCleanup = std::move(tmCleanup),
                             threadsCleanup = std::move(threadsCleanup),
                             expoCleanup = std::move(expoCleanup)](Runtime& rt) {
          // Threads first: stop foreign threads from entering this runtime
          // before anything else is torn down under them.
          if (threadsCleanup) threadsCleanup();
          // Close the ports this runtime still owns and tell their peers.
          unregisterPortRuntime(portRuntime);
          if (storeCleanup) storeCleanup(rt);
          if (valueCleanup) valueCleanup(rt);
          // Release the per-worker Expo AppContext (Android) before the TurboModule
          // manager and the runtime go away — it runs Kotlin onDestroy + unbinds the
          // worker runtime's JSIContext, which must happen on this worker thread.
          if (expoCleanup) expoCleanup();
          if (tmCleanup) tmCleanup(rt);
        });
      });
}

void Worker::deliverToWorker(Message message) {
  if (!host_) return;
  auto shared = std::make_shared<Message>(std::move(message));
  host_->post([shared](Runtime& rt) {
    // What was rebuilt from the transfer list (a MessageEvent's `ports` among it),
    // handed to the dispatcher, or, if the message fails, back to be disposed of.
    std::vector<Value> transferred;
    Value v = Value::undefined();
    try {
      v = decode(rt, *shared, &transferred);
    } catch (...) {
      try {
        rt.global()
            .getPropertyAsFunction(rt, "__rnworkersDispatchMessageError")
            .call(rt, transferredArray(rt, transferred));
      } catch (...) {
      }
      return;
    }
    // Only a failure to rebuild the message is a messageerror: what the handlers
    // do is theirs, and the ports they were given are not taken back.
    try {
      rt.global()
          .getPropertyAsFunction(rt, "__rnworkersDispatchMessage")
          .call(rt, std::move(v), transferredArray(rt, transferred));
    } catch (...) {
    }
  });
}

void Worker::deliverDeviceEvent(std::shared_ptr<Message> eventArgs) {
  if (!host_ || !eventArgs) return;
  host_->post([eventArgs](Runtime& rt) {
    try {
      Value v = decode(rt, *eventArgs);
      Value fn = rt.global().getProperty(rt, "__rnworkersDispatchDeviceEvent");
      if (fn.isObject() && fn.asObject(rt).isFunction(rt)) {
        fn.asObject(rt).asFunction(rt).call(rt, std::move(v));
      }
    } catch (...) {
    }
  });
}

void Worker::deliverJsonToWorker(std::string json) {
  if (!host_) return;
  auto shared = std::make_shared<std::string>(std::move(json));
  host_->post([shared](Runtime& rt) {
    try {
      Value parsed = rt.global()
                         .getPropertyAsObject(rt, "JSON")
                         .getPropertyAsFunction(rt, "parse")
                         .call(rt, String::createFromUtf8(rt, *shared));
      rt.global()
          .getPropertyAsFunction(rt, "__rnworkersDispatchMessage")
          .call(rt, std::move(parsed));
    } catch (...) {
    }
  });
}

void Worker::terminate() {
  // Before the thread winds down, so a port sent to this worker from now on is
  // closed at once instead of waiting for it to finish.
  unregisterPortRuntime(portRuntime_);
  if (host_) host_->requestShutdown(/*immediate=*/true);
}

} // namespace facebook::react::workers
