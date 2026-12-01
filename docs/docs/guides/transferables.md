---
sidebar_position: 9
title: Transferables for native libraries
---

# Transferables for native libraries

On the web, `postMessage` can move more than buffers: an `ImageBitmap`, an
`OffscreenCanvas`, a stream. React Native has none of those types, and a native
library such as a canvas or image library has its own objects (usually JSI
HostObjects around native memory) that cannot be cloned between runtimes.

This API lets **any JSI library let its own objects travel through
`postMessage`**: over a worker channel, over a [`MessagePort`](./messaging#messagechannel-and-messageport)
and into nested workers. `MessagePort` itself is built on it, as the first user.

- The library **vendors one header** and takes no dependency on this package. It
  does not link against it, and it works whether or not the app uses workers.
- Libraries are found at runtime. The codec reads each runtime's
  `globalThis.__rnTransferables`.
- The native resource is owned by a **payload**, so a message that is dropped,
  cannot be decoded or whose target has ended frees it for you.

The header is
[`cpp/public/rn_transferable.h`](https://github.com/ammarahm-ed/react-native-workers/blob/main/cpp/public/rn_transferable.h).
It is **frozen** once a library has copied it: fields are only ever appended.

:::note In-process only
Version 1 types live in one process. A payload is a pointer to live native state,
not bytes, so it means nothing in another process or after a restart.
Serializing for storage or IPC is out of scope.
:::

## Serializable or transferable

|                | Serializable                                             | Transferable                                          |
| -------------- | -------------------------------------------------------- | ----------------------------------------------------- |
| Hooks          | `clone`, `deserialize`                                   | `transfer`, `commit`, `is_detached`, `deserialize`    |
| In the data    | copied **wherever it appears**, transfer list or not     | must be **in the transfer list**                      |
| The source     | stays usable                                             | is detached once the message has been encoded         |
| Good for       | immutable, ref-counted things (an image, a path)         | things with one owner (a surface, a port, a stream)   |

This matches the web: `postMessage(image)` copies a serializable value, while
`postMessage(canvas, [canvas])` moves a transferable one. A type may provide
both sets of hooks. Any hook may be null.

## Writing a provider

```cpp
#include "rn_transferable.h"   // your vendored copy

struct Surface { /* the native state */ };

// What travels. Its destructor frees the Surface, on whatever thread lets go
// of the message last.
using Payload = std::shared_ptr<Surface>;

// Called for each object in the transfer list. Return an EMPTY payload when
// `obj` is not yours. Do not change `obj`: the message may still fail to encode.
RNTransferablePayload surfaceTransfer(jsi::Runtime& rt, const jsi::Object& obj) {
  auto* host = hostObjectOf(rt, obj);          // your own type check
  return host && host->surface ? RNTransferablePayload(host->surface) : nullptr;
}

// Called once the WHOLE message has encoded: detach the source. Must not throw.
void surfaceCommit(jsi::Runtime& rt, const jsi::Object& obj) {
  if (auto* host = hostObjectOf(rt, obj)) host->surface.reset();
}

// True only for a detached object of YOUR type. Anything else: false.
bool surfaceIsDetached(jsi::Runtime& rt, const jsi::Object& obj) {
  auto* host = hostObjectOf(rt, obj);
  return host && !host->surface;
}

// In the receiving runtime. May throw: the message then fires `messageerror`.
jsi::Value surfaceDeserialize(jsi::Runtime& rt, const RNTransferablePayload& p) {
  return makeSurfaceObject(rt, std::static_pointer_cast<Surface>(p));
}

// Static storage: the host keeps the pointer, and a payload can outlive the
// runtime that made it.
static const RNTransferable kSurface = {
    sizeof(RNTransferable),
    RN_TRANSFERABLE_MAGIC,
    RN_TRANSFERABLE_ABI_VERSION,
    RN_TRANSFERABLE_FLAG_IN_PROCESS,
    "mylib.Surface",            // unique and stable
    /* clone */ nullptr,
    surfaceTransfer,
    surfaceCommit,
    surfaceIsDetached,
    surfaceDeserialize,
};
```

Then register it in **every runtime your library installs into**, the app's and
each worker's:

```cpp
void installMyLib(jsi::Runtime& rt) {
  // ... your own globals ...
  RN_TRANSFERABLE_REGISTER(rt, &kSurface);   // appends BigInt(&kSurface)
}
```

That is all the host needs. The registry it builds is **process-wide and keyed by
`name`**, so a type registered in one runtime can be received in another, whether
or not that one registered it. In a worker, install your library the way you
install any other native module there (see [Native modules](./native-modules)).

### The hooks

| Hook          | Runs                                                   | Contract                                                                                         |
| ------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `clone`       | for each **native** object met while encoding          | Return a payload for your type, empty for anything else. The source stays usable.                |
| `transfer`    | for each object in the transfer list                   | Return a payload for your type, empty for anything else. **Must not change the source.**         |
| `commit`      | after the whole message has encoded, for each accepted | Detach the source. Must not throw.                                                               |
| `is_detached` | for each object in the transfer list, every provider   | True only for a detached object of **your** type. A detached object is a `DataCloneError`.       |
| `deserialize` | in the receiving runtime                               | Build the object. May throw. May be called **more than once** for one payload (see below).       |

`clone` is offered only **native objects**: a `jsi::HostObject`, or an object with
`NativeState`. Plain JS objects are never passed to it, so a message full of them
costs a provider nothing. Every real native type is one of the two.

Throwing from `clone` or `transfer` fails the send with that error.

### Payloads

A payload is a `std::shared_ptr<void>` that **owns the native resource**. Its
deleter frees it, and the last reference can go on any thread: when the message
is delivered, dropped, left unread in a worker that ended, or could not be
decoded. There is no separate release hook to forget.

Because a message that reaches several JS handles of one
[shared `UIWorker`](./ui-worker) is decoded once per handle, `deserialize` may see
the same payload more than once. Copy or share from it; do not steal the resource
out of it. A transferable that must be received once should hand it to the first
call and return an unusable (detached) object to the others. Otherwise, on a
shared `UIWorker`, every handle gets its own object over the same resource: two
objects in one runtime and thread, which cannot race but is not quite a move.
`MessagePort` does the first, so only the first handle gets the port.

A serializable value kept in a `SharedStore` or `SharedValue` keeps its payload as
long as the stored value, and is deserialized on every read, for the same reason.

## What the codec does

- The transfer list is **validated before anything is encoded**: every
  non-`ArrayBuffer` entry must be taken by a provider, may not be detached and
  may not appear twice. Otherwise `postMessage` throws a `DataCloneError`.
- Objects are found **wherever they sit** in the data: plain objects, arrays,
  `Map`s, `Set`s, class instances, shared and cyclic containers. One object at
  several paths arrives as one object.
- `commit` runs **only after the whole message has encoded**. A send that fails
  (a function in the data, a bad transfer list) leaves every source untouched.
- Transferred objects are rebuilt **first, in transfer-list order**, whether or
  not the data refers to them. A `MessagePort` appears in `event.ports` that way.
- A `HostObject` that no provider claims is a `DataCloneError`, not an object
  of its properties. **This is a change:** a HostObject such as a native module
  reference or an image handle used to arrive as a plain object and now fails the
  send, as platform objects do on the web, whatever properties it lists. Two types
  of this library are named exceptions. The lazy nodes `SharedStore` returns clone
  as the plain data they present. A `SharedValue` handle is refused, with a
  message to send its name and reopen it with `new SharedValue(name)`.

## ABI rules

```cpp
struct RNTransferable {
  uint32_t struct_size;   // sizeof() of the struct you were built with
  uint32_t magic;         // RN_TRANSFERABLE_MAGIC
  uint32_t abi_version;   // (major << 16) | minor
  uint32_t flags;         // RN_TRANSFERABLE_FLAG_IN_PROCESS is required in v1
  const char* name;
  /* clone, transfer, commit, is_detached, deserialize */
};
```

- The host reads **only the fields that fit within `struct_size`**, so a library
  built against an older header keeps working with a newer host.
- An entry is **ignored** when its magic is wrong, its major version is unknown,
  the in-process flag is missing, it has no name or no `deserialize`.
- When two providers use one name, the first to register keeps it. Prefix your
  names with your library's.
- Only `jsi` types and the C++ standard library appear in the header. Build with
  the same C++ standard library as React Native, as you already do for `jsi`.

## Testing a provider

The repository's desktop example has a stand-in third-party library,
[`example-modules/fake-transferables`](https://github.com/ammarahm-ed/react-native-workers/tree/main/example-modules/fake-transferables),
that vendors the header and nothing else. Its e2e checks show the behaviour to
expect from your own: a native object moves worker to worker and the source is
detached, a dropped message and a worker that ended each free the payload, an
undecodable message fires `messageerror` and frees the payload, a serializable
type is copied while the source stays usable, and providers that are not valid
version 1 are ignored.

## Limits

- Hooks run on the JS thread of the runtime they are given. Anything bound to a
  thread or a GPU context (a surface, a GL context) is yours to make safe: move
  the owning object, not a raw handle that something else still draws with.
- iOS and Android use the same C++, but the API has so far only been built and
  tested on desktop.
