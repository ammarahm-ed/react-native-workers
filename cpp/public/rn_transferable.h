// rn_transferable.h — the transferables ABI, version 1.
//
// A JSI library uses this to let its own native objects travel through
// `postMessage` (a worker channel, a MessagePort) in a runtime that has never
// heard of the library. It is a single header: COPY IT into your library. You do
// not link against react-native-workers and you take no dependency on it. Only
// <jsi/jsi.h> and the C++ standard library appear in it.
//
// THIS HEADER IS FROZEN once a library has vendored it. Fields are only ever
// appended to `RNTransferable`, never reordered or resized, and a library built
// against any 1.x header keeps working with a newer host. A change that cannot be
// made that way is a new major version, which an older host ignores.
//
// ---- How to provide a type -------------------------------------------------
//
//   static const RNTransferable kImage = {
//       sizeof(RNTransferable), RN_TRANSFERABLE_MAGIC,
//       RN_TRANSFERABLE_ABI_VERSION, RN_TRANSFERABLE_FLAG_IN_PROCESS,
//       "mylib.Image",
//       /*clone*/ cloneImage, /*transfer*/ nullptr, /*commit*/ nullptr,
//       /*is_detached*/ nullptr, /*deserialize*/ deserializeImage};
//
//   // in the function that installs your library into a jsi::Runtime:
//   RN_TRANSFERABLE_REGISTER(rt, &kImage);
//
// Do that in EVERY runtime you install into (the app's, and each worker's): the
// host reads `globalThis.__rnTransferables` of whichever runtime it is working
// in. The registry it builds is process-wide and keyed by `name`, so a type
// registered in one runtime can be received in any other, whether or not that one
// registered it.
//
// `kImage` must outlive every runtime (a static is right): the host keeps the
// pointer, and a payload in flight may be turned back into an object long after
// the runtime that made it is gone.
//
// ---- The hooks (each may be null) ------------------------------------------
//
// Every hook runs on the thread of the runtime it is given, except the payload's
// destructor, which may run on ANY thread (see below).
//
//   clone        Serializable. Called for each NATIVE object met while encoding
//                the message (a jsi::HostObject, or an object with NativeState),
//                wherever it sits in the data and whether or not it is in the
//                transfer list. Plain JS objects are never offered, so a message
//                full of them costs nothing. Return an empty payload when `obj`
//                is not one of yours. The source object stays usable.
//
//   transfer     Transferable. Called only for an object in the transfer list.
//                Return an empty payload when `obj` is not one of yours. It must
//                not change the source: the message may still fail to encode.
//
//   commit       Called once the WHOLE message has encoded, for each object that
//                `transfer` accepted: detach the source (it must not be usable
//                afterwards). It must not throw.
//
//   is_detached  Called for every object in the transfer list, by every
//                provider that has the hook. True only for a detached object of
//                YOUR type; false for anything else. A detached object in a
//                transfer list is a DataCloneError.
//
//   deserialize  Rebuild the object, in the runtime that is receiving it. May
//                throw: the message then arrives as a `messageerror`.
//
// A payload is `std::shared_ptr<void>`. It OWNS the native resource: when the
// last reference goes, its deleter frees it, and that can happen on any thread
// and at any time: when the message is delivered, when it is dropped, when the
// receiving runtime has ended, or when it could not be decoded. There is
// therefore no separate release hook. The same payload may be given to
// `deserialize` more than once (a message that reaches several JS handles of one
// shared worker), so `deserialize` must not steal the resource out of it.
//
// Throwing from `clone` or `transfer` fails the send with that error.
//
// ---- Scope -----------------------------------------------------------------
//
// Version 1 types are IN-PROCESS only (RN_TRANSFERABLE_FLAG_IN_PROCESS is
// required): a payload is a pointer to live native state, not bytes, and means
// nothing in another process or after a restart. Serializing to storage or to
// another process is out of scope.

#pragma once

#include <jsi/jsi.h>

#include <cstddef>
#include <cstdint>
#include <memory>

#define RN_TRANSFERABLE_MAGIC 0x52544e46u /* 'RTNF' */
#define RN_TRANSFERABLE_ABI_MAJOR 1u
#define RN_TRANSFERABLE_ABI_MINOR 0u
#define RN_TRANSFERABLE_ABI_VERSION \
  ((RN_TRANSFERABLE_ABI_MAJOR << 16) | RN_TRANSFERABLE_ABI_MINOR)

// Flags.
#define RN_TRANSFERABLE_FLAG_IN_PROCESS 0x1u

typedef std::shared_ptr<void> RNTransferablePayload;

struct RNTransferable {
  // sizeof() of the struct the library was built with. The host reads only the
  // fields that fit within it.
  uint32_t struct_size;
  // RN_TRANSFERABLE_MAGIC. An entry with any other value is ignored.
  uint32_t magic;
  // (major << 16) | minor. An entry with a major the host does not know is
  // ignored.
  uint32_t abi_version;
  // RN_TRANSFERABLE_FLAG_*.
  uint32_t flags;
  // Unique, stable, e.g. "mylib.Image". NUL-terminated, in static storage.
  const char* name;

  RNTransferablePayload (*clone)(
      facebook::jsi::Runtime& rt,
      const facebook::jsi::Object& obj);
  RNTransferablePayload (*transfer)(
      facebook::jsi::Runtime& rt,
      const facebook::jsi::Object& obj);
  void (*commit)(facebook::jsi::Runtime& rt, const facebook::jsi::Object& obj);
  bool (*is_detached)(
      facebook::jsi::Runtime& rt,
      const facebook::jsi::Object& obj);
  facebook::jsi::Value (*deserialize)(
      facebook::jsi::Runtime& rt,
      const RNTransferablePayload& payload);
};

// Whether a (possibly older) struct has `field`, going by its struct_size.
#define RN_TRANSFERABLE_HAS(t, field)                    \
  ((t)->struct_size >= offsetof(RNTransferable, field) + \
       sizeof((t)->field))

// Appends `provider` to `globalThis.__rnTransferables` of `rt`, creating the
// array if need be. Call once per runtime you install into.
inline void rnTransferableRegister(
    facebook::jsi::Runtime& rt,
    const RNTransferable* provider) {
  using namespace facebook::jsi;
  Object global = rt.global();
  Value existing = global.getProperty(rt, "__rnTransferables");
  if (!existing.isObject() || !existing.getObject(rt).isArray(rt)) {
    global.setProperty(rt, "__rnTransferables", Array(rt, 0));
    existing = global.getProperty(rt, "__rnTransferables");
  }
  Object list = existing.getObject(rt);
  list.getPropertyAsFunction(rt, "push")
      .callWithThis(
          rt,
          list,
          BigInt::fromUint64(rt, reinterpret_cast<uintptr_t>(provider)));
}

#define RN_TRANSFERABLE_REGISTER(rt, provider) \
  rnTransferableRegister((rt), (provider))
