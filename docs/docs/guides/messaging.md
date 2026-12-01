---
sidebar_position: 2
title: Messaging & structured clone
---

# Messaging & structured clone

Workers communicate with `postMessage`. This page explains what can cross the
boundary, how copying works, and when to reach for something faster.

## The basics

```js
// host
worker.postMessage({ hello: 'world', nums: [1, 2, 3] });
worker.onmessage = (e) => console.log(e.data);

// worker
self.onmessage = (e) => {
  console.log(e.data.hello); // 'world'
  self.postMessage('got it');
};
```

Each message is delivered as a `MessageEvent` whose `.data` is a **copy** of what
you sent, decoded into the receiving runtime.

## What can be sent (structured clone)

Values are serialized with a structured-clone algorithm, so you can send:

- primitives — `number`, `string`, `boolean`, `null`, `undefined`;
- plain objects and arrays, **including cycles and shared references**
  (`a.self = a` works; two properties pointing at the same object stay shared);
- `Date`;
- typed arrays (`Uint8Array`, `Float64Array`, …) and `ArrayBuffer`;
- `Map`, `Set`, `RegExp`, `Error` (name, message, stack), and `BigInt`.

```js
const a = { name: 'node' };
a.self = a;                       // cycle — fine
worker.postMessage({ a, again: a }); // shared ref preserved on the other side
worker.postMessage(new Map([['k', new Set([1, 2])]])); // fine
```

You **cannot** send functions, class instances (they arrive as plain data), or
things that hold native handles. Sending an unsupported value throws a
`DataCloneError`.

## Binary data & transfer

Binary payloads (`ArrayBuffer` / typed arrays) are the common heavy case — image
bytes, database blobs. They are copied at most once and decoded zero-copy on the
receiving side, so throughput is high (measured ~5 GB/s on Android).

Pass a **transfer list** as the second argument to hand a buffer off instead of
copying it:

```js
const bytes = new Uint8Array(8 * 1024 * 1024);
worker.postMessage(bytes, [bytes.buffer]);
// `bytes.buffer` now belongs to the receiver — see the caveat below
```

### Getting a zero-copy buffer

Whether the handoff copies depends on where the buffer came from, and this is a
Hermes constraint rather than a choice:

| Buffer | On transfer |
| --- | --- |
| `createTransferableBuffer(n)` | **Zero-copy**, every hop, both directions |
| `new ArrayBuffer(n)` | Copied once on the first hop, then zero-copy |

`createTransferableBuffer(n)` is a global in every runtime (host and worker) and
returns an ordinary `ArrayBuffer` — the only difference is that its backing store
is one Hermes allows the library to move. Hermes only surrenders the store of an *external*
buffer, so a plain `new ArrayBuffer` has to be copied once before it becomes
transferable.

```js
const buf = createTransferableBuffer(8 * 1024 * 1024);
new Uint8Array(buf).set(pixels);
worker.postMessage(buf, [buf]);   // no copy at all
```

### After you transfer

:::warning[Transfer is enforced by this library, not by the engine]
Hermes has no `ArrayBuffer` detach, so a transferred buffer is not *neutered* the
way it would be in a browser. What is always enforced:

- the message path refuses to clone or re-transfer a buffer you already gave away;
- `buffer.detached` reports `true`.

What is **not** enforced by default: reading or writing the bytes still works on
the sending side, and racing the receiver that way is a data race.

Call `enableTransferGuard()` once, early, to make stale access throw instead:

```js
import { enableTransferGuard } from '@ammarahmed/react-native-workers';
enableTransferGuard();
```

It is opt-in because it patches global constructors (`Uint8Array`, `DataView`,
`%TypedArray%.prototype`), which has real costs — `value.constructor === Uint8Array`
stops matching, every view construction pays a `Reflect.construct`, and it can
collide with other libraries that patch the same globals. Indexed access on a view
you already created is still not interceptable even with the guard on.

See [Hacks & compatibility seams](/docs/compat-seams#simulated-arraybuffer-transfer)
for why this is shaped the way it is and what would remove it.
:::

## Transferables from other libraries

`MessagePort` is one of the types any native library can let travel through
`postMessage`, over a worker channel or a port. A library vendors one header and
registers its types; the codec then moves them wherever they sit in the data, and
frees their native resources if a message is dropped. See
[Transferables for native libraries](./transferables).

## `MessageChannel` and `MessagePort`

`MessageChannel` and `MessagePort` work as they do on the web, in the app and in
every worker, so a channel is a private line between two places that you can pass
around:

```js
const { port1, port2 } = new MessageChannel();

// Give one end to a worker; keep the other.
worker.postMessage({ job: 'resize', reply: port2 }, [port2]);

port1.onmessage = (event) => console.log('done', event.data);
```

```js
// In the worker
self.onmessage = ({ data }) => {
  data.reply.postMessage({ width: 100 }); // reaches port1 in the app
};
```

- A port must be in the **transfer list** to be sent, and the one you sent can no
  longer be used by the sender. It can sit anywhere in the data (plain objects,
  arrays, `Map`s, `Set`s, class instances) and arrives in `event.ports` too, in
  the order of the transfer list, even if the data does not mention it. A port
  that is in the data but not in the transfer list fails the send.
- `postMessage` on a port takes the same data and transfer list as on a worker.
- Messages are queued until `port.start()` or `port.onmessage = …` is used.
  `addEventListener('message')` alone does not start a port, as on the web.
- A port can be sent on again, to another worker or back, and keeps its
  messages. A port can also be sent through another port, so two workers can set
  up as many channels between them as they like.
- Messages on a port go **straight to the runtime that has the other end**, on
  that runtime's own thread. Two workers talking over a channel never touch the
  app's JS thread: it can be busy or blocked and they carry on.
- Ports work in **nested workers** too (a worker created inside a worker): send a
  port to a child or receive one from it exactly as the app does.

### Closing and cleanup

- `port.close()` closes both ends. What was already sent is still delivered to the
  other end, which then gets a `close` event.
- A port is closed for you when its worker is terminated or ends, and when a
  message carrying it can't be delivered (a port sent to a worker that has gone
  is closed at once, and so is its other end).
- A port you are listening on (`onmessage`, or `start()`) stays alive until it is
  closed, even when nothing else refers to it (a browser would collect an
  unreachable pair; here a listening port is kept so its handler can still be
  called): call `close()` when you are done. A port you aren't listening on is
  closed by garbage collection once nothing refers to it.

- A message that carries a port, delivered to a shared `UIWorker` with several
  handles, gives the port to the first handle only; the others see it closed.

## Using Comlink

[Comlink](https://github.com/GoogleChromeLabs/comlink) works as it does in the
browser, with no adapter. Call `Comlink.wrap` on the `Worker` and
`Comlink.expose` in the worker file:

```js
// app
import * as Comlink from 'comlink';
import { Worker } from '@ammarahmed/react-native-workers';

const api = Comlink.wrap(new Worker('./workers/api'));
console.log(await api.add(1, 2));
```

```js
// workers/api.js
import * as Comlink from 'comlink';

Comlink.expose({ add: (a, b) => a + b });
```

Calls, property get and set, errors (with their name and message), returned
promises and transferred buffers all work, and so does everything that needs a
`MessageChannel`: `Comlink.proxy(callback)`, `new api.SomeClass()`, objects
returned with `Comlink.proxy()`, `Comlink.createEndpoint` and passing a
`MessagePort` as an argument.

Comlink objects holding a proxy are cleaned up by `FinalizationRegistry` in a
browser. A runtime without it needs an explicit `api[Comlink.releaseProxy]()`
when you are done with a remote object or callback.

In TypeScript, `new MessageChannel()` needs the `DOM` lib (or your own
declaration) if your `tsconfig` has neither; Comlink itself does not.

## Message ordering & buffering

- Messages are delivered **in order** (FIFO).
- Messages sent before the receiver attaches a handler are **buffered** and
  delivered once `onmessage` (or `addEventListener('message')`) is set — you won't
  miss the first message.

## When copying is too much

`postMessage` copies the payload every time. If you're sending the **same** or
**incrementally-changing** data repeatedly, copying is wasteful. Use shared data
instead:

| Situation | Use |
| --- | --- |
| Structured state read/updated by both sides | [`SharedStore`](../shared-data/shared-store) |
| One hot number/flag updated every frame | [`SharedValue`](../shared-data/shared-value) |
| A large numeric array crunched in a loop | [`SharedBuffer`](../shared-data/shared-buffer) |
| A request that returns a result | [JSModule bridge](../rpc/jsmodule-bridge) / [`defineModule`](../rpc/define-module) |

For example, a worker that repeatedly reads a large config object should read it
from a `SharedStore` once, not receive it in every message.

## Error handling

An uncaught error in a worker does **not** crash it — it's reported to the host and
the worker keeps running:

```js
worker.onerror = (e) => {
  console.warn(e.message, 'at', e.filename + ':' + e.lineno);
};
```

Inside the worker, prefer normal `try/catch` and reply with an error shape when you
want the host to react:

```js
self.onmessage = (e) => {
  try {
    self.postMessage({ ok: true, value: doWork(e.data) });
  } catch (err) {
    self.postMessage({ ok: false, error: String(err.message) });
  }
};
```
