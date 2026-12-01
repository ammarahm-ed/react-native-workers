---
sidebar_position: 12
title: Hacks & Compatibility Seams
slug: /compat-seams
---

# Hacks & compatibility seams

This library runs a second JavaScript runtime inside an app whose native layer was
written on the assumption that there is exactly one. Most of what follows exists
because of that single mismatch.

Each entry says **what** the library does, **why** it is necessary, **what it
costs** an app, and **what upstream change would remove it**. For React Native,
Hermes and Expo maintainers, the last line of each section is the request.

---

## Simulated `ArrayBuffer` transfer

**What it does.** `postMessage(value, [buffer])` moves the buffer's backing store
instead of copying it. The library then records the buffer as transferred in a side
table, refuses to clone or re-transfer it, and reports `buffer.detached === true`
through a getter composed with the engine's own. The optional
[`enableTransferGuard()`](/docs/guides/messaging#after-you-transfer) patches
`Uint8Array`, `DataView` and `%TypedArray%.prototype` so *new* reads and writes
throw.

**Why.** JSI has no detach API, and Hermes does not export `JSArrayBuffer::detach`:
it is not among the roughly 302 symbols in Hermes's dynamic symbol table. ES2024's
`ArrayBuffer.prototype.transfer` is not implemented in Hermes either. The buffer
cannot be neutered; the library can only refuse to reuse it.

**What it costs.** Use after transfer is a data race rather than a thrown error,
unless the guard is on. Even with the guard, indexed access through a view created
*before* the transfer cannot be intercepted: that needs a `Proxy` per view, which
would tax every element access.

**What would remove it.** Any one of: a JSI `detachArrayBuffer` hook; Hermes
exporting `JSArrayBuffer::detach`; or Hermes implementing
`ArrayBuffer.prototype.transfer`. With a real detach, the side table, the composed
getter and the guard are no longer needed.

## `createTransferableBuffer`

**What it does.** A global that returns an `ArrayBuffer` backed by a store the
library owns. Transferring one of those is zero-copy; transferring a plain
`new ArrayBuffer(n)` copies once.

**Why.** Hermes only hands back the backing store of an *external* buffer, one
created through `createArrayBuffer(MutableBuffer)`. For an engine-internal buffer it
returns `nullptr`, so the first hop has to copy.

**What it costs.** An extra allocation function in the hot path, and a performance
difference that depends on where the buffer was created rather than on how it is
used.

**What would remove it.** Hermes exposing the store of internal `ArrayBuffer`s, or
`jsi::Runtime::tryGetMutableBuffer` succeeding for them. (`tryGetMutableBuffer`
exists from RN 0.86; on 0.81–0.85 it is detected with a template probe, which is why
the codec is templated on the runtime type.)

## A per-worker device-event emitter (Android)

**What it does.** `WorkerReactContext.getJSModule()` returns a
`java.lang.reflect.Proxy` implementing whichever `RCTDeviceEventEmitter` interface
the caller asked for, matched **by simple name**, and marshals the event straight
into the worker's own `global.__rctDeviceEventEmitter`.

**Why.** Two reasons. First, `ReactContext.emitDeviceEvent` resolves the emitter
through `getJSModule`; left alone, that dispatches a worker module's events on the
*host* runtime and copies them back out to the worker: a JS-thread round trip plus a
structured-clone copy for every event, including every chunk of an HTTP response.
Second, RN moved the interface: 0.81–0.85 ask for
`DeviceEventManagerModule.RCTDeviceEventEmitter`, 0.86 asks for
`ReactContext.RCTDeviceEventEmitter`, and the two are distinct types. Implementing
either one statically fails `isInstance` on the versions that ask for the other, and
the events silently go elsewhere.

**What it costs.** A reflective proxy on the event path, and a name-matching rule
that would not notice a *renamed* interface until events stopped arriving.

**What would remove it.** A stable, public emitter interface that does not move
between packages, or `ReactContext` exposing an overridable hook for where device
events for a context go.

## A worker-local `ReactContext` (Android)

**What it does.** Every worker gets a `WorkerReactContext` that reports **that
worker's** `javaScriptContextHolder`, `jsCallInvokerHolder`, `runtimeExecutor`, JS
queue, native-modules queue and peer modules, and delegates everything else to the
host context.

**Why.** The common library idiom is
`install(context.javaScriptContextHolder.get(), context.jsCallInvokerHolder)`, which
assumes one runtime per app. Given the host context, a library installs its JSI
bindings onto the *host* global and then fails its own `isLoaded()` check inside the
worker. The queue and peer-module accessors are the same: answered by the host, a
worker module asserts against the host's NativeModules thread and reaches the host's
instance of its peer.

**What it costs.** A parallel context implementation that has to track what RN adds
to `ReactContext` (see the next entry).

**What would remove it.** First-class multi-runtime support in RN: a module
registry and queue configuration scoped per runtime rather than per app.

## Version-selected Kotlin source sets

**What it does.** `WorkerReactContext` is abstract; the concrete subclass lives in
either `src/rn87/java` or `src/rnLegacy/java`, and `build.gradle` picks one by
resolving the app's React Native version.

**Why.** RN 0.87 added an abstract `ReactContext.getRuntimeExecutor()`. A subclass
that overrides it fails to compile on 0.81–0.86; one that doesn't fails to compile on
0.87.

**What it costs.** Nothing at runtime. The build-time version probe defaults to the
legacy variant if it can't resolve a version.

**What would remove it.** New members on `ReactContext` arriving with a default
implementation rather than as `abstract`.

## Reflection into Expo's installer

**What it does.** On Android, `installJsiForWorkerRuntime()` tries SDK 57's
`MainRuntimeInstaller(runtime).install(ptr, executor)`, falls back to SDK 54–56's
`JSIContext().installJSIForBridgeless(...)`, and **does nothing** on an unknown
future API. On iOS, Expo's runtime class is allocated by name
(`NSClassFromString("EXRuntime")`) because `ExpoRuntime` is a `final` Swift class
with no ObjC header.

**Why.** Expo has moved its JSI surface twice since SDK 54, and none of these are
public API for installing into a runtime that isn't the app's main one.

**What it costs.** On an unknown SDK, `global.expo` is absent in the worker and the
build still succeeds: the missing installer is logged, not fatal. The alternative
would be failing to compile against a newer Expo.

**What would remove it.** A supported Expo API for building an `AppContext` bound to
a caller-provided runtime. The pieces exist internally but are not public.

:::note[Expo SDK 56+ on iOS uses the forwarding installer]
On SDK 56+, `AppContext._runtime` became private and was replaced by a public
`setRuntime(_:scheduler:dispatch:)`. Adopting it would give those SDKs a real
per-worker `AppContext`; until then, iOS SDK 56+ uses the forwarding installer,
where module JS objects live on the main runtime. Android builds a real per-worker
`AppContext` on every SDK.
:::

## Hand-building `RCTNetworking` and `RCTImageLoader` (iOS)

**What it does.** The worker's TurboModule delegate special-cases exactly these two
classes and constructs them with the same dependency-provider blocks
`RCTAppSetupUtils` uses, resolved from the *worker's* module registry.

**Why.** Both take their dependency lists through initializer injection and fall
back to `self.bridge`, and bridgeless has no bridge. The host app is unaffected
because `RCTAppSetupUtils` injects them for it. Built with `[moduleClass new]`, a
worker's instance has an empty handler list, and XHR and `fetch` fail with *"No
suitable URL request handler found"*.

**What it costs.** A copy of RN's list that has to be kept in step with it. A third
such module added by RN would be broken in a worker until it is added here.

**What would remove it.** RN exposing the setup path as public API (the
`RCTAppSetupDefaultModuleFromClass` logic is what is needed, but it isn't
reachable), or those modules resolving their dependencies from the module registry
themselves.

## Linker-retention anchors

**What it does.** Installers that would otherwise be reached only through a
`+load`/`__attribute__((constructor))` are called explicitly from a symbol that is
always referenced.

**Why.** A static archive drops object files nothing references, taking their
constructors with them. A fix that lives only in such a constructor can be linked
out, and a green build does not show it.

**What it costs.** Nothing.

**What would remove it.** Nothing upstream: this is how static linking works. It is
listed so the pattern is recognisable.

## Worker module denylist

**What it does.** Certain modules are never constructed inside a worker (the UI
manager and its neighbours), and `getFabricUIManager()` returns `null` there.

**Why.** A worker is headless by design, and those modules assume the main runtime
and the RN JS thread.

**What it costs.** A `getEnforcing()` for one of them fails inside a worker, rather
than returning an instance that misbehaves later.

**What would remove it.** Nothing: this is intentional.

## Test-harness only: the `fmt` patch

**What it does.** The compatibility matrix rewrites `FMT_CONSTEVAL` in the
*scaffolded test app's* fmt headers when building RN 0.81/0.82 on iOS.

**Why.** Those versions vendor an fmt whose format-string check is `consteval`,
which Xcode ≥ 26.2 rejects. Without the patch, the two oldest supported versions
cannot be built on a current toolchain, and the matrix could not cover them on iOS.

**What it costs.** Nothing: it never runs in an app, only in `.matrix/` scaffolds.
It does **not** make RN 0.81/0.82 buildable for apps: on those versions Xcode ≤ 26.1
is still required.

**What would remove it.** RN 0.81/0.82 backporting a newer fmt, or those versions
leaving the supported range.

---

## Things that look like hacks but aren't

- **`RN$Bridgeless = true` in a worker.** Workers are bridgeless, like the host. The
  flag makes `TurboModuleBinding::install` provide the `nativeModuleProxy` that
  serves both TurboModules and legacy modules.
- **The worker's own native-modules queue.** This mirrors what RN does on the host,
  where module methods run on the NativeModules queue rather than the JS thread.
- **`RCTModuleRegistry` pointed at the worker's `TurboModuleManager`.** That is the
  sanctioned API (`setTurboModuleRegistry`), used as intended.
