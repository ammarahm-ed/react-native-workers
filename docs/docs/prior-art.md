---
sidebar_position: 11
title: Prior Art & Comparison
slug: /prior-art
---

# Prior Art & Comparison

Several projects run JavaScript off React Native's JS thread. This page compares
them with `react-native-workers`: the model each one uses, what each is best
suited to, and where a Web Worker–shaped library fits.

The comparison is based on the source of each library
(`react-native-worklets` 0.11.3, `react-native-worklets-core` 1.6.3,
`@react-native-runtimes/core` 0.1.0-alpha.0, plus the historical
`react-native-threads` and `react-native-multithreading`), not only their READMEs.
These projects move fast; a stale or wrong row can be reported as an issue.

:::note
This page was revised after a detailed
[review by Tomasz Żelawski](https://x.com/tjzeldev/status/2081673853831430226) of
Software Mansion, covering worklet runtime timers, Bundle Mode imports, moving
worklet runtimes between threads, and native-module isolation in workers.
:::

## The landscape at a glance

Three mental models exist today for multithreaded JavaScript in React Native:

1. **Worklets** — small functions, marked with a `'worklet'` directive, that a
   Babel plugin extracts (code string + captured closure) and re-evaluates
   inside another runtime. Pioneered by Software Mansion for Reanimated;
   reimplemented by Margelo as `react-native-worklets-core` for VisionCamera
   and friends.
2. **Full app runtimes** — the *entire app bundle* loaded again into a second
   React Native instance, which can even render its own UI surfaces. This is
   `react-native-runtimes`.
3. **Workers** — a separate file, compiled into its own small bundle, running in
   its own engine on its own thread, speaking `postMessage`. This is the Web
   Worker model, and it's what `react-native-workers` implements.

These are different points on a spectrum of *how much environment travels with
the code*: a worklet carries only its closure, a worker carries its own module
graph, and a runtime carries the whole app.

## Comparison table

| | **react-native-workers** | **react-native-worklets** (Software Mansion) | **react-native-worklets-core** (Margelo) | **react-native-runtimes** (Margelo) |
|---|---|---|---|---|
| Unit of concurrency | A worker: separate file, own Metro bundle graph, own Hermes runtime + thread | A worklet: `'worklet'`-directive function, stringified by Babel, eval'd in another runtime | Same worklet model (`'worklet'` directive + Babel plugin) | A named runtime: the *whole app bundle* loaded into a second RN instance on its own thread |
| API shape | Web Worker standard: `new Worker()`, `postMessage`, `onmessage`, `self`, `terminate` | Custom: `scheduleOnUI`, `createWorkletRuntime`, `scheduleOnRuntime`, `scheduleOnRN` | Custom: `Worklets.createContext`, `context.runAsync`, `runOnJS` | Custom: `<OnRuntime>`, `ThreadedRuntime.prewarm`, `runtimeFunction`, headless tasks |
| Babel plugin | One line, only rewrites `new Worker('./path')` to a bundle reference | Required; transforms every worklet function, closure capture rules apply | Required; same, plus auto-workletization config | Required Metro transformer + Babel plugin; generates entry files, rewrites `OnRuntime` children and directive-marked functions |
| npm imports in the other thread | ✅ Normal ES imports, resolved at bundle time | ⚠️ Not in the default (eval) mode; **Bundle Mode** enables it and now ships its own Metro wrapper (`react-native-worklets/bundleMode`) instead of hand-patched Metro — still opt-in | ❌ Only closure-captured values + injected globals | ✅ Same bundle, whole module graph present |
| Timers inside | `setTimeout`/`setInterval`/`setImmediate`/`queueMicrotask` + microtask loop | Same — an event loop and timers are there from the start, and a runtime can be created *without* them when the host provides its own cadence | `setImmediate` only (no `setTimeout`/`setInterval`) | Full RN environment |
| `fetch`/network inside | Opt-in web globals (`fetch`, `URL`, `AbortController`, `WebSocket`) per worker or for all workers, with requests completing on the worker's own thread | Bundle Mode ships a `fetch` written from scratch that runs truly off the JS thread (behind a feature flag) | ❌ | ✅ |
| Native modules inside | ✅ C++ TurboModules by default; platform (Java/ObjC) modules opt-in per worker, with events and method bodies staying on the worker — [see the isolation rules](#native-module-isolation) | ❌ (not the goal) | ❌ (host objects can be injected per-context via `addDecorator`) | ✅ It's a real RN instance: iOS resolves through the app's RN delegate; on Android you hand it a package provider once (`setMainReactPackagesProvider` for the app's full set, `setExtraReactPackagesProvider` for extras) |
| Expo modules inside | ✅ `requireNativeModule(...)` works in a worker on both platforms (functions, events, live properties) | ❌ | ❌ | ⚠️ Not documented; would follow from the runtime's package set |
| Data passing | Structured clone (binary codec): cycles, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, `ArrayBuffer`, TypedArrays, `MessagePort`, and native objects of libraries that register as transferable; `DataCloneError` on functions | `createSerializable`: very broad (Map, Set, RegExp, Error, functions-as-remotes, TypedArrays); cycles throw; captured objects frozen in dev | JSI wrappers; primitives copied, arrays/objects as C++ proxies | JSON only: `Date`/`Map`/`Set` → `{}`, cycles throw |
| Zero-copy binary handoff | ✅ Transfer list moves the backing store (`createTransferableBuffer` for a no-copy-ever buffer) — but Hermes has no real detach, so [the neutering is simulated](/docs/compat-seams#simulated-arraybuffer-transfer) | Postponed — transferable `ArrayBuffer`s ran into threading/GC issues in Hermes | ❌ | ❌ (JSON boundary) |
| Shared state | `SharedStore` (subscribable tree), `SharedValue` (sync cell), `SharedBuffer` (raw shared memory + lock), `reactive()` proxy | `Synchronizable` (locking cell), `Shareable` (host/guest object) — shared *values* live up in Reanimated | `SharedValue` (thread-safe, proxy-wrapped objects) | `@react-native-runtimes/state`: shared Zustand-style store, sync reads, JSON at the boundary |
| Typed RPC between threads | ✅ `defineModule` / JSModule bridge: one typed contract, promises, events both ways, `$ready` | ❌ (schedule functions; return via Promise variants) | ❌ (Promise return values) | ⚠️ `runtimeFunction` + `call().on()` (JSON args/returns) |
| Runtime on the platform main thread | ✅ `UIWorker` — a full worker runtime on the UI thread, shared and persistent by default | ✅ The UI runtime — the model everything else is built around | ❌ Contexts are background threads; the "default" context is the React-JS one | ❌ (the point is the *opposite*: move a runtime **off** the main thread) |
| Move an existing runtime onto another thread | ✅ `Thread` (experimental), from JS: the *same* runtime executes a callback on the main thread or a named background thread — no serialization, closures and object identity intact | ✅ via the C++ API — Reanimated has juggled the UI worklet runtime between threads for years; not exposed as a JS-level API | ❌ | ❌ |
| Can render UI on another thread | ❌ (headless by design) | ❌ (drives the UI thread's animation runtime, not React rendering) | ❌ | ✅ Fabric surfaces mounted on secondary runtimes — its headline feature |
| Sync cross-thread calls | Sync shared reads (`SharedValue.value`, `SharedStore`), async calls | ✅ `runOnUISync`, `runOnRuntimeSync`, unique among these | ❌ (async only; sync shared-value reads) | Sync shared-store reads; async calls |
| Debugging | Each worker is its own DevTools target; console forwarded to host with a `[Worker:name]` tag | Worklet stack symbolication; shared DevTools story | Console forwarded via `runOnJS` | Multiple JS targets in DevTools; stack traces don't cross runtimes |
| Per-thread cost | Hermes runtime + ~150 KB shimmed bundle; bundle and prelude are Hermes bytecode in release, so there's no parse step (configurable heap cap) | Bare worklet runtime — the lightest option here | Bare worklet runtime | Full RN boot: Hermes + whole-bundle parse + module init (mitigated by prewarm) |
| RN requirements | 0.81.4+, New Architecture, Hermes (compat matrix builds 0.81–0.86 + `latest`/`next` on every run) | 0.83–0.86 for the current 0.11.x line (0.8.x covers 0.81–0.85), New Architecture | Old & New Architecture (JSI installer) | 0.76+, New Architecture, Hermes, Nitro Modules |
| Maturity | Alpha, but feature-complete for its scope: dev **and** release file workers, inline workers, Expo, and native modules all work on both platforms | Stable core (powers Reanimated 4); Bundle Mode opt-in | Stable; positioned as infrastructure for other libraries | Early alpha (0.1.0-alpha.0) |

Two earlier projects:

- **`react-native-threads`** (2017–2020) proved the separate-file, Web
  Worker–shaped model people actually wanted — `new Thread('./worker.js')`,
  `postMessage`, `self.onmessage`. But it predated JSI, so each "thread" was a
  full RN process communicating in **strings only** over the bridge. Unmaintained
  since 2020.
- **`react-native-multithreading`** (2021–2022) was Marc Rousavy's
  proof-of-concept `spawnThread(fn)` built on Reanimated 2 worklets — the first
  taste of inline functions on a real parallel JSI runtime. Its README says
  plainly: *"This is a proof of concept. Do not use this library in
  production."*

`react-native-workers` keeps the `react-native-threads` API shape on top of JSI,
Hermes and the New Architecture: real threads in one process, structured clone
instead of strings, and native modules inside the worker.

## Native-module isolation

Two rules are enforced for native modules in a worker:

1. A worker runtime never blocks the host runtime or the RN JS thread.
2. A worker's native modules stay on that worker: its own event system, its own
   module instances, nothing dispatched through the main runtime.

On **Android**, a worker serves its own device-event emitter, so a module's events
are marshalled straight into that worker's `global.__rctDeviceEventEmitter` without
touching the host runtime. Module method bodies run on a per-worker native queue,
as RN does on the host, instead of inline on the worker's JS thread. Peer-module
lookups resolve through the worker's own registry rather than returning the host's
instances.

On **iOS**, the worker's `RCTCallableJSModules` routes device events into that
worker's emitter, and its module registry resolves peers within the worker.
`RCTNetworking` and `RCTImageLoader` are built with the worker's own dependencies,
so XHR, `fetch` and image loading work inside a worker.

Both rules are covered by tests. One pins the host JS thread in a busy loop and
requires a worker's HTTP request to complete anyway; another watches the host's
device-event stream during a worker's request and requires that **none** of that
request's events are dispatched on the host runtime.

What isolation does not change:

- **Thread-safety is the module's responsibility.** A worker gets its own instance
  where the module's design allows, but a module holding process-wide mutable state
  without a lock is still unsafe on two threads. Platform modules are therefore
  opt-in per worker (`{ nativeModules: true }`).
- **Some modules are denied outright**: the UI manager and its neighbours are never
  constructed inside a worker.
- **It is version-sensitive.** The seams that keep it working across RN and Expo
  versions are listed in [Hacks & compatibility seams](/docs/compat-seams).

## Worklet runtimes, accurately

- **Worklet runtimes are not bare.** They have an event loop and timers from the
  start, and can be created *without* them when the host supplies its own cadence
  (as `react-native-audio-api` does). `worklets-core` is the minimal one: no
  `setTimeout`, no imports.
- **Bundle Mode imports any library**, and its `fetch` is written from scratch so
  that it runs off the JS thread.
- **Worklet runtimes already move between threads** through the C++ API; Reanimated
  has done it with the UI runtime for years. `Thread` here is a JS-level API for the
  same idea.
- **A worklet on a dedicated runtime is close to a Web Worker**, minus the
  `postMessage`/`onmessage` surface.

The two approaches can complement each other: Worklets providing low-level runtime
abstractions, Workers providing the standard high-level API. The section on
[building other models on top](#building-other-models-on-top) describes how.

## When another library fits better

- **Animations and gestures: Reanimated / `react-native-worklets`.** Software
  Mansion's synchronous UI-runtime pipeline (`runOnUISync`, frame-accurate
  `requestAnimationFrame`, shared values wired into the renderer) is purpose-built
  for driving UI at 60–120 fps. A message-passing worker is not designed for that.
- **Frame processors and C++ library integration: `react-native-worklets-core`.**
  Its C++-first design (create a context, hand a `jsi::Function` to any native
  thread, invoke it per frame) suits VisionCamera-style hot paths where the native
  side owns the cadence.
- **Moving an entire heavy screen off the main runtime: `react-native-runtimes`.**
  Rendering Fabric surfaces from a secondary runtime is its headline capability, and
  nothing else on this page does it. A secondary runtime is a full RN instance, so it
  also resolves native modules without extra work: through the app's delegate on
  iOS, and a package provider on Android.

## Where react-native-workers fits

### The Web Worker API

```js
const worker = new Worker('./workers/heavy-task');
worker.postMessage(data);
worker.onmessage = (e) => setResult(e.data);
```

There is no directive and no closure-capture model. The worker surface follows the
Web spec: `self`, `addEventListener`, `MessageEvent`, `ErrorEvent`,
`structuredClone`, `MessageChannel` and `MessagePort`, buffered delivery before a
handler attaches, and errors propagating to `onerror`. Code written for a web worker,
and libraries built on that API such as Comlink, run unmodified.

The worklet libraries define their own vocabulary (`scheduleOnUI`,
`createRunAsync`, `__closure`), and their Babel plugins impose rules: worklets can't
call un-workletized functions, captured objects are frozen in dev, cyclic captures
throw, and the set of usable globals is fixed. This library's Babel plugin does one
mechanical thing: it turns `new Worker('./path')` into a reference to a separately
bundled file.

### A full JavaScript environment

Each worker is its own Metro bundle graph, so a worker is written like any module:
`import` your own utilities, npm packages or a database client. Inside are timers,
microtasks, promises, `console`, opt-in web globals (`fetch`, `URL`,
`AbortController`, `WebSocket`), and opt-in TurboModules, with events delivered on
the worker's own thread. In Expo apps, `requireNativeModule(...)` works inside a
worker on both iOS and Android, with functions, events and live properties going
through Expo's own native paths.

A worklet runtime has an event loop and timers, and Bundle Mode allows importing any
library into one. The difference is the default: Bundle Mode is opt-in on top of a
model whose unit is a stringified function plus its closure, while a worker starts
from a full environment.

`react-native-runtimes` also provides a full environment: the whole app bundle. The
trade is cost and coupling. Every runtime pays a complete React Native boot (Hermes
instance, full bundle parse, module init, hence its prewarming API), and everything
crossing the boundary goes through `JSON.stringify`, so `Date` and `Map` become `{}`.
A worker here boots a ~150 KB shimmed bundle into a capped-heap Hermes runtime, as
Hermes bytecode in release builds, and messages are structured-cloned by a binary
codec that preserves cycles, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`,
`ArrayBuffer` and TypedArrays.

### Several ways to communicate

- `postMessage`: structured clone, the spec default;
- `MessageChannel` / `MessagePort`: direct channels between any two runtimes,
  including worker to worker without the app's JS thread;
- `defineModule`: one typed TypeScript contract that both sides implement, with
  promise-returning methods, events in both directions, readiness handshakes, and
  `WorkerTerminatedError` rejection on teardown;
- `SharedStore`: a subscribable state tree visible to every thread;
- `SharedValue`: a synchronous single cell (lock-free for numbers);
- `SharedBuffer`: raw shared memory with an explicit named lock, for zero-copy bulk
  numeric data.

`runtimeFunction` in `react-native-runtimes` covers calls (through JSON), and the
worklet libraries cover scheduling; `defineModule` combines methods, bidirectional
events and lifecycle in one typed contract.

### A runtime can visit another thread

The other models tie a runtime to its thread: to run code elsewhere, they move the
code (worklets), the message (workers) or the whole app (runtimes), and whatever the
code closed over is left behind, copied or re-created.

[`Thread`](./guides/threads) lets a worker's **own runtime** execute on a different
OS thread (the main thread, or a named background thread) with nothing serialized:

```js
enableMultiThreadingExperimental();

const codec = Thread.create('codec');

await codec.run(() => {
  const pixels = decodeFrame(bytes);   // on the 'codec' thread
  Thread.main.run(() => applyToNativeView(pixels));  // on the main thread
});
```

The callback is a plain closure: the same variables, the same `Map`, the same object
identity; only the executing thread changes. A per-worker lock keeps one thread
inside the runtime at a time, so this provides **thread affinity**, not parallelism.
It is for work that must happen on a particular thread (a native API that requires
the main thread, a library that wants its own) while sharing the worker's state.

It is experimental and off until `enableMultiThreadingExperimental()` is called; see
its rules (atomic callback bodies, no synchronous waits, long callbacks block) before
using it.

### Debugging

Every worker registers as its own DevTools target, and its console output is also
forwarded to the host, tagged `[Worker:name]`. Separate bundles with ordinary source
maps avoid the symbolication work that eval'd worklet strings need.

## Building other models on top

The worker substrate is *lower-level* than the worklet and runtime models, so their
APIs can largely be expressed on top of it; the reverse is not true.

**A worklets-style API** needs a Babel transform, an evaluation target and shared
cells, and all three exist here. Workers accept inline source
(`new Worker({ inline })`), `UIWorker` provides a persistent runtime *on the platform
main thread* (the same placement as the worklets UI runtime, on iOS and Android), and
`SharedValue` provides synchronous cross-thread cells with subscriptions. A plugin
that stringifies a `'worklet'` function and its captured closure, as the existing
worklet plugins do, could target a `UIWorker` or background worker and reproduce
`scheduleOnUI` / `scheduleOnRuntime` semantics in userland, with no native code.
`Thread` is a second route: instead of shipping a worklet *to* the UI thread, a
worker can take its runtime there for the duration of a callback. What cannot be
reproduced without new native work is the synchronous call machinery
(`runOnUISync`) and Reanimated's renderer integration.

**A runtimes-style business layer** maps directly. Without Fabric surface hosting,
`react-native-runtimes`'s surface (`prewarmBusinessRuntime`, headless tasks,
`runtimeFunction`, the shared store) corresponds to long-lived named workers,
`postMessage`, `defineModule` and `SharedStore`, with structured clone instead of
JSON at every boundary. A C++ facade (`NativeWorkers`) creates and drives workers
from any native thread, for a higher-level framework or a VisionCamera-style native
integration to build on.

Worklets and app runtimes are both *opinionated framings* of multithreading,
optimized for animations and for threaded UI respectively. A spec-shaped worker with
real bundles, structured clone, shared memory and typed RPC is the substrate under
both: useful directly for moving work off the JS thread, and a foundation for
something more opinionated.

## Limitations

- This is an **alpha**. A compat matrix rebuilds the library against every supported
  RN and Expo version, but it has not had wide production use.
- **Transfer is simulated, not enforced by the engine.** The transfer list moves the
  backing store, but Hermes has no `ArrayBuffer` detach, so a transferred buffer is
  only neutered by the library's bookkeeping: the message path refuses to reuse it
  and `.detached` reports `true`, while raw reads still succeed unless
  `enableTransferGuard()` is on. `SharedArrayBuffer` does not exist in Hermes;
  `SharedBuffer` is the shared-memory path. Details in
  [Hacks & compatibility seams](/docs/compat-seams).
- **Native-module isolation depends on private RN internals**: a reflective
  event-emitter proxy, a worker-local `ReactContext`, hand-built `RCTNetworking` and
  `RCTImageLoader`. A future RN version can move one of them; the compat matrix
  detects it.
- **Expo modules on iOS SDK 56+ use the forwarding installer**, so those module
  objects live on the main runtime. Android builds a real per-worker `AppContext` on
  every SDK.
- **Thread-safety of a native module is its own responsibility**: a worker gets its
  own instance where the module allows, but nothing here makes a module written for
  one runtime safe on two.
- No synchronous cross-thread *calls*: synchronous access is through the shared
  primitives, and calls are async.
- `Thread` is experimental and opt-in, and gives thread affinity rather than
  parallelism.
- Requires React Native 0.81.4+ with the New Architecture and Hermes.
- Web support is a compatibility fallback (it delegates to the browser's `Worker`),
  not a first-class target.

## Background

Software Mansion's worklet runtime made multi-threaded JavaScript in React Native
practical and remains the reference for animation work. Margelo generalized worklets
into reusable infrastructure (`react-native-worklets-core`) and is exploring whole-app
runtimes (`react-native-runtimes`). Joltup's `react-native-threads` showed early
demand for the Web Worker shape. `react-native-workers` covers that remaining point:
a standard, spec-shaped worker with a full JavaScript environment and shared-data
primitives.
