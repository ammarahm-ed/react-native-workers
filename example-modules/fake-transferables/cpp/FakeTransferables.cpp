// A stand-in for a third-party JSI library, such as react-native-skia, that wants
// its native objects to travel through postMessage.
//
// It shares NOTHING with react-native-workers but the vendored rn_transferable.h
// (see the copy beside this file): it does not include the library's headers, does
// not link against it and is not told about it. Its types are found by whatever
// codec is running, through globalThis.__rnTransferables.
//
// Every object owns a Resource and the resources are counted, so a test can tell
// whether a message that was dropped, or that nobody could decode, freed what it
// carried.

#include "rn_transferable.h"

#include <ReactCommon/CxxTurboModuleUtils.h>
#include <ReactCommon/TurboModule.h>

#include <atomic>
#include <cstddef>
#include <memory>
#include <string>

namespace {

using namespace facebook;

std::atomic<int> gAlive{0};
std::atomic<int> gCreated{0};
std::atomic<int> gFreed{0};

// The native resource: what a payload owns, and what frees it.
struct Resource {
  explicit Resource(double v) : value(v) {
    ++gAlive;
    ++gCreated;
  }
  ~Resource() {
    --gAlive;
    ++gFreed;
  }
  double value;
};

// The JS-visible object: a HostObject holding (a share of) a Resource.
class Thing : public jsi::HostObject {
 public:
  enum Kind { Handle, Stamp, Unreceivable };
  Thing(Kind k, std::shared_ptr<Resource> r) : kind(k), res(std::move(r)) {}
  jsi::Value get(jsi::Runtime& rt, const jsi::PropNameID& name) override {
    if (name.utf8(rt) == "value" && res) return jsi::Value(res->value);
    return jsi::Value::undefined();
  }
  Kind kind;
  // Null once the object has been transferred away.
  std::shared_ptr<Resource> res;
};

std::shared_ptr<Thing> thingOf(
    jsi::Runtime& rt,
    const jsi::Object& obj,
    Thing::Kind kind) {
  if (!obj.isHostObject<Thing>(rt)) return nullptr;
  auto thing = obj.getHostObject<Thing>(rt);
  return thing && thing->kind == kind ? thing : nullptr;
}

jsi::Value wrap(jsi::Runtime& rt, Thing::Kind kind, std::shared_ptr<Resource> r) {
  return jsi::Object::createFromHostObject(
      rt, std::make_shared<Thing>(kind, std::move(r)));
}

// ---- fake.Handle: Transferable (moved, the source is detached) --------------

RNTransferablePayload handleTransfer(jsi::Runtime& rt, const jsi::Object& obj) {
  auto thing = thingOf(rt, obj, Thing::Handle);
  // Only shares: the source is untouched until `commit`.
  return thing && thing->res ? RNTransferablePayload(thing->res) : nullptr;
}
void handleCommit(jsi::Runtime& rt, const jsi::Object& obj) {
  if (auto thing = thingOf(rt, obj, Thing::Handle)) thing->res.reset();
}
bool handleIsDetached(jsi::Runtime& rt, const jsi::Object& obj) {
  auto thing = thingOf(rt, obj, Thing::Handle);
  return thing && !thing->res;
}
jsi::Value handleDeserialize(
    jsi::Runtime& rt,
    const RNTransferablePayload& payload) {
  return wrap(rt, Thing::Handle, std::static_pointer_cast<Resource>(payload));
}

// ---- fake.Stamp: Serializable (copied wherever it is, the source stays) -----

RNTransferablePayload stampClone(jsi::Runtime& rt, const jsi::Object& obj) {
  auto thing = thingOf(rt, obj, Thing::Stamp);
  if (!thing || !thing->res) return nullptr;
  return std::make_shared<Resource>(thing->res->value);
}
jsi::Value stampDeserialize(
    jsi::Runtime& rt,
    const RNTransferablePayload& payload) {
  return wrap(rt, Thing::Stamp, std::static_pointer_cast<Resource>(payload));
}

// ---- fake.Unreceivable: transfers, but cannot be rebuilt --------------------

RNTransferablePayload unreceivableTransfer(
    jsi::Runtime& rt,
    const jsi::Object& obj) {
  auto thing = thingOf(rt, obj, Thing::Unreceivable);
  return thing && thing->res ? RNTransferablePayload(thing->res) : nullptr;
}
void unreceivableCommit(jsi::Runtime& rt, const jsi::Object& obj) {
  if (auto thing = thingOf(rt, obj, Thing::Unreceivable)) thing->res.reset();
}
bool unreceivableIsDetached(jsi::Runtime& rt, const jsi::Object& obj) {
  auto thing = thingOf(rt, obj, Thing::Unreceivable);
  return thing && !thing->res;
}
jsi::Value unreceivableDeserialize(jsi::Runtime& rt, const RNTransferablePayload&) {
  throw jsi::JSError(rt, "fake.Unreceivable cannot be received");
}

// ---- providers the registry may or may not accept ---------------------------
//
// Each claims a native object (a HostObject, which is all a `clone` hook is
// offered) that carries `__fakeClaim: <its tag>`, so a test can see whether the
// codec asked it.

const char* const kClaimTags[] = {"valid", "badmagic", "badmajor", "noflag", "short"};

class Claimable : public jsi::HostObject {
 public:
  explicit Claimable(std::string t) : tag(std::move(t)) {}
  jsi::Value get(jsi::Runtime& rt, const jsi::PropNameID& name) override {
    if (name.utf8(rt) == "__fakeClaim") {
      return jsi::String::createFromUtf8(rt, tag);
    }
    return jsi::Value::undefined();
  }
  std::string tag;
};

template <int N>
RNTransferablePayload claim(jsi::Runtime& rt, const jsi::Object& obj) {
  if (!obj.isHostObject<Claimable>(rt)) return nullptr;
  if (obj.getHostObject<Claimable>(rt)->tag != kClaimTags[N]) return nullptr;
  return std::make_shared<std::string>(kClaimTags[N]);
}
template <int N>
jsi::Value claimDeserialize(
    jsi::Runtime& rt,
    const RNTransferablePayload& payload) {
  jsi::Object out(rt);
  out.setProperty(
      rt,
      "claimedBy",
      jsi::String::createFromUtf8(
          rt, *std::static_pointer_cast<std::string>(payload)));
  return out;
}

const RNTransferable kHandle = {
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS,
    "fake.Handle",
    nullptr,
    handleTransfer,
    handleCommit,
    handleIsDetached,
    handleDeserialize,
};
const RNTransferable kStamp = {
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS,
    "fake.Stamp",
    stampClone,
    nullptr,
    nullptr,
    nullptr,
    stampDeserialize,
};
const RNTransferable kUnreceivable = {
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS,
    "fake.Unreceivable",
    nullptr,
    unreceivableTransfer,
    unreceivableCommit,
    unreceivableIsDetached,
    unreceivableDeserialize,
};

template <int N>
constexpr RNTransferable claimer(
    const char* name,
    uint32_t structSize,
    uint32_t magic,
    uint32_t version,
    uint32_t flags) {
  return RNTransferable{
      structSize,
      magic,
      version,
      flags,
      name,
      claim<N>,
      nullptr,
      nullptr,
      nullptr,
      claimDeserialize<N>,
  };
}

const RNTransferable kClaimValid = claimer<0>(
    "fake.Claim.valid",
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS);
const RNTransferable kClaimBadMagic = claimer<1>(
    "fake.Claim.badmagic",
    sizeof(RNTransferable),
    0xdeadbeefu,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS);
const RNTransferable kClaimBadMajor = claimer<2>(
    "fake.Claim.badmajor",
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    (RN_TRANSFERABLE_ABI_MAJOR + 1) << 16,
    RN_TRANSFERABLE_FLAG_IN_PROCESS);
const RNTransferable kClaimNoFlag = claimer<3>(
    "fake.Claim.noflag",
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    0);
// Built by a library that only knew the fields up to the name: the hooks do not
// fit within its struct_size, so a reader must not look at them.
const RNTransferable kClaimShort = claimer<4>(
    "fake.Claim.short",
    offsetof(RNTransferable, name) + sizeof(const char*),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS);

// ---- the module a runtime reads all this through ----------------------------

// Registers once per runtime, however many times JS asks.
bool firstTime(jsi::Runtime& rt, const char* flag) {
  if (rt.global().getProperty(rt, flag).isBool()) return false;
  rt.global().setProperty(rt, flag, true);
  return true;
}

class FakeModule : public react::TurboModule {
 public:
  explicit FakeModule(std::shared_ptr<react::CallInvoker> jsInvoker)
      : TurboModule("RNFakeTransferables", std::move(jsInvoker)) {
    methodMap_["install"] = {0, install};
    methodMap_["installRejected"] = {0, installRejected};
    methodMap_["makeHandle"] = {1, makeHandle};
    methodMap_["makeStamp"] = {1, makeStamp};
    methodMap_["makeUnreceivable"] = {1, makeUnreceivable};
    methodMap_["read"] = {1, read};
    methodMap_["isDetached"] = {1, isDetached};
    methodMap_["counts"] = {0, counts};
    methodMap_["makeClaimable"] = {1, makeClaimable};
  }

 private:
  using Args = const jsi::Value*;

  static jsi::Value install(jsi::Runtime& rt, react::TurboModule&, Args, size_t) {
    if (firstTime(rt, "__fakeTransferablesInstalled")) {
      RN_TRANSFERABLE_REGISTER(rt, &kHandle);
      RN_TRANSFERABLE_REGISTER(rt, &kStamp);
      RN_TRANSFERABLE_REGISTER(rt, &kUnreceivable);
      RN_TRANSFERABLE_REGISTER(rt, &kClaimValid);
    }
    return jsi::Value::undefined();
  }

  static jsi::Value
  installRejected(jsi::Runtime& rt, react::TurboModule&, Args, size_t) {
    if (firstTime(rt, "__fakeRejectedInstalled")) {
      RN_TRANSFERABLE_REGISTER(rt, &kClaimBadMagic);
      RN_TRANSFERABLE_REGISTER(rt, &kClaimBadMajor);
      RN_TRANSFERABLE_REGISTER(rt, &kClaimNoFlag);
      RN_TRANSFERABLE_REGISTER(rt, &kClaimShort);
    }
    return jsi::Value::undefined();
  }

  static double number(Args args, size_t count) {
    return count > 0 && args[0].isNumber() ? args[0].getNumber() : 0;
  }

  static jsi::Value
  makeHandle(jsi::Runtime& rt, react::TurboModule&, Args args, size_t count) {
    return wrap(rt, Thing::Handle, std::make_shared<Resource>(number(args, count)));
  }
  static jsi::Value
  makeStamp(jsi::Runtime& rt, react::TurboModule&, Args args, size_t count) {
    return wrap(rt, Thing::Stamp, std::make_shared<Resource>(number(args, count)));
  }
  static jsi::Value makeUnreceivable(
      jsi::Runtime& rt,
      react::TurboModule&,
      Args args,
      size_t count) {
    return wrap(
        rt, Thing::Unreceivable, std::make_shared<Resource>(number(args, count)));
  }

  // The value inside, -1 once it was transferred away, -2 for anything else.
  static jsi::Value
  read(jsi::Runtime& rt, react::TurboModule&, Args args, size_t count) {
    if (count == 0 || !args[0].isObject() ||
        !args[0].getObject(rt).isHostObject<Thing>(rt)) {
      return jsi::Value(-2.0);
    }
    auto thing = args[0].getObject(rt).getHostObject<Thing>(rt);
    return jsi::Value(thing->res ? thing->res->value : -1.0);
  }
  static jsi::Value
  isDetached(jsi::Runtime& rt, react::TurboModule&, Args args, size_t count) {
    if (count == 0 || !args[0].isObject() ||
        !args[0].getObject(rt).isHostObject<Thing>(rt)) {
      return jsi::Value(false);
    }
    return jsi::Value(!args[0].getObject(rt).getHostObject<Thing>(rt)->res);
  }

  static jsi::Value makeClaimable(
      jsi::Runtime& rt,
      react::TurboModule&,
      Args args,
      size_t count) {
    std::string tag =
        count > 0 && args[0].isString() ? args[0].getString(rt).utf8(rt) : "";
    return jsi::Object::createFromHostObject(
        rt, std::make_shared<Claimable>(std::move(tag)));
  }

  static jsi::Value counts(jsi::Runtime& rt, react::TurboModule&, Args, size_t) {
    jsi::Object out(rt);
    out.setProperty(rt, "alive", static_cast<double>(gAlive.load()));
    out.setProperty(rt, "created", static_cast<double>(gCreated.load()));
    out.setProperty(rt, "freed", static_cast<double>(gFreed.load()));
    return out;
  }
};

} // namespace

// Called once at startup (see desktop/CMakeLists.txt). Workers find the module in
// ReactCommon's registry of C++ modules.
extern "C" void rn_fake_transferables_init() {
  facebook::react::registerCxxModuleToGlobalModuleMap(
      "RNFakeTransferables",
      [](std::shared_ptr<facebook::react::CallInvoker> jsInvoker)
          -> std::shared_ptr<facebook::react::TurboModule> {
        return std::make_shared<FakeModule>(std::move(jsInvoker));
      });
}
