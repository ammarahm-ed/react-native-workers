---
slug: v1-1-0-alpha-0
title: '1.1.0-alpha.0: MessageChannel, Comlink, faster worker starts, and desktop'
authors: [ammar]
tags: [release, alpha, desktop, messaging, performance]
---

`1.1.0-alpha.0` is out. It covers everything since the last post on
[alpha.3](/blog/alpha-3):

- **`fetch`** and the other web globals in a worker, opt-in;
- **`MessageChannel`** and **`MessagePort`**;
- **Comlink**, with no adapter;
- an API that lets **native libraries send their own objects** through
  `postMessage`;
- a worker prelude **compiled to bytecode at build time**: about 75 ms less per
  worker on a low-end Android phone;
- workers on **desktop**, through react-native-gpui.

{/* truncate */}

## `fetch` in a worker

A worker doesn't run React Native's `InitializeCore`, so `fetch`, `URL`,
`AbortController`, `WebSocket` and the rest were `undefined` there. They can now be
installed in one worker or in all of them:

```js
// in one worker
import '@ammarahmed/react-native-workers/web-globals';
```

```js
// metro.config.js: in every worker
module.exports = withWorkers(config, { webGlobals: true });
```

They're off by default because they add about 180 KB of bytecode to each worker.

## `MessageChannel` and `MessagePort`

They work as they do on the web, in the app and in every worker, nested workers
included.

```js
const { port1, port2 } = new MessageChannel();
worker.postMessage({ reply: port2 }, [port2]);
port1.onmessage = (event) => console.log(event.data);
```

A port's messages go **straight to the runtime that holds the other end**, on that
runtime's own thread. With one end in worker A and the other in worker B, the two
workers talk directly; the app's JS thread is not on the path, so it can be busy or
blocked without delaying them.

```mermaid
flowchart LR
  App["App JS thread<br/>(busy, or blocked)"]
  A["Worker A"]
  B["Worker B"]
  R(("native<br/>port router"))
  App -. "creates the channel,<br/>hands out port1 and port2" .-> A
  App -.-> B
  A <== "port1 ⇄ port2" ==> R
  R <==> B
```

A port can be passed on again, to another worker, back to the app, or through
another port. `close()` closes both ends. A port is also closed when its
worker ends, or when a message carrying it can't be delivered. See
[Messaging](/docs/guides/messaging#messagechannel-and-messageport).

## Comlink

With ports in place, [Comlink](https://github.com/GoogleChromeLabs/comlink) works
unmodified:

```js
// app
const api = Comlink.wrap(new Worker('./workers/api'));
await api.add(1, 2); // 3
```

```js
// workers/api.js
Comlink.expose({ add: (a, b) => a + b });
```

Callbacks with `Comlink.proxy`, remote classes, `transfer()`, `createEndpoint` and
exposing an object over a `MessagePort` all work. The example apps run a Comlink
suite on iOS, Android and desktop.

## Native objects in `postMessage`

On the web, `postMessage` can move an `ImageBitmap` or an `OffscreenCanvas`. React
Native doesn't have those types. Native libraries have their own objects instead,
usually a JSI HostObject wrapping native memory, and until now none of them could
cross from one runtime to another.

Now a library can make its own types travel. It copies **one header**,
[`rn_transferable.h`](https://github.com/ammarahm-ed/react-native-workers/blob/main/cpp/public/rn_transferable.h),
into its own code and registers its types. It doesn't depend on this package or
link against it, and it works the same whether or not the app uses workers.

- A **serializable** type is copied, like `postMessage(image)` on the web.
- A **transferable** type is moved, and the sender's copy is detached, like
  `postMessage(canvas, [canvas])`.
- The native resource belongs to the message. If the message is dropped, can't be
  decoded, or its target has ended, the resource is freed.

`MessagePort` is the first type built on it. See
[Transferables for native libraries](/docs/guides/transferables).

One behaviour changed because of this. **A HostObject that no library claims is now
a `DataCloneError`.** It used to arrive as a plain object of its properties, which
which is never useful for a native module reference or an image handle. There
are two exceptions:

- `SharedStore`'s lazy nodes still clone as the data they show.
- A `SharedValue` handle is refused, with a message to send its name instead.

## Workers start faster

Before its own code, every worker runs a prelude. It's about 50 KB of JS that
builds `self`, `postMessage`, timers and `MessagePort`. Until now it was compiled
from source in every worker, on every start.

Release worker bundles were already Hermes bytecode; the prelude now is too. Hermes
bytecode only runs on the exact Hermes version that compiled it, and the library
supports React Native 0.81 to 0.86 plus desktop, so a precompiled file can't ship in
the package. Instead, **the app's own build compiles it, with the app's own
`hermesc`**:

```mermaid
flowchart LR
  P["prelude JS<br/>(in the package)"] --> H["the app's hermesc<br/>(during the native build)"]
  H --> B["bytecode header<br/>(in the build folder)"]
  B --> W["each worker evaluates<br/>the bytecode"]
  P -. "Debug build, no hermesc,<br/>or bytecode refused" .-> S["each worker compiles<br/>the source, as before"]
```

On iOS this is a CocoaPods script phase. On Android and desktop it's a CMake step.
Prelude time per worker, in release builds:

| Device | From source | From bytecode |
|---|---|---|
| Android phone (Infinix X6516, armeabi-v7a) | 75.6 ms | 1.0 ms |
| iPhone XS Max | 11.7 ms | 0.19 ms |
| Mac (desktop build) | 4.1 ms | 0.07 ms |

On the low-end Android phone, that removes 75 ms from the start of every worker.

Debug builds keep the source, so the prelude stays readable in the debugger. **The
build never fails on this step**: if there's no `node`, no `hermesc`, or the
compile fails, the worker runs the source. The same applies when Hermes refuses
the bytecode at run time, for example a version mismatch: the first refusal logs one
warning, and every worker in the process runs the source from then on.

To measure it in an app, set `RNWORKERS_TIMING=1` (on Android,
`adb shell setprop debug.rnworkers.timing 1`). Set `RNWORKERS_BYTECODE=0` to compare
against source.

## Desktop

The same API also runs in desktop apps built with
[react-native-gpui](https://github.com/streetwriters/react-native-gpui), with a
Hermes runtime per worker and worker bundles compiled into the app's release
build. See [Desktop](/docs/desktop).

## Smaller fixes

- Android Gradle Plugin 9 and Gradle 9 builds work. The Kotlin fix is from
  [Gabriel Donadel](https://github.com/gabrieldonadel), and the worker asset
  registration fix is from [Leonardo Cavalcante](https://github.com/CavalcanteLeo).
- Android uses the root project's NDK version when there is one.
- The worker journal is written to `node_modules/.cache` instead of the project
  root.
- A worker whose prelude fails to start now logs why, instead of failing silently.

## Upgrading

```bash
npm install @ammarahmed/react-native-workers@latest
cd ios && pod install
```

`pod install` is required on iOS: the podspec adds a build phase. Code that sent a
HostObject through `postMessage` and read its properties on the other side should
send the plain data instead.
