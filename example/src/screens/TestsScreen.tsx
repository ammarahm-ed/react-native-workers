import { useEffect, useState } from 'react';
import {
  Text,
  View,
  StyleSheet,
  ScrollView,
  DeviceEventEmitter,
  Platform,
} from 'react-native';
import {
  Worker,
  UIWorker,
  SharedStore,
  SharedBuffer,
  enableTransferGuard,
} from '@ammarahmed/react-native-workers';
import { runConformance } from '../conformance';
import { runBridgeTests } from '../bridgeTests';
import { runPrimitivesTests } from '../primitivesTests';
import { runComlinkTests } from '../comlinkTests';
import { runPortsTests } from '../portsTests';
import { runTransferablesTests } from '../transferablesTests';
import { markReady } from '../devReady';
import { resolveTestOrigin } from '../testOrigin';

type Result = { name: string; pass: boolean; detail: string };

// Which optional third-party libraries are linked in this build.
// The two MMKV libraries depend on incompatible MMKVCore versions, so on iOS
// only one of them can be linked at a time (see ios/Podfile).
const IS_ANDROID = Platform.OS === 'android';
const HAS_GZIP = IS_ANDROID;
const HAS_MMKV_STORAGE = IS_ANDROID;
const HAS_MMKV_NITRO = true;

// One-shot inline worker helper for the extra native/nested demos.
function once(code: string, message: any, timeoutMs = 2000): Promise<any> {
  return new Promise((resolve) => {
    const w = new Worker({ inline: code });
    const timer = setTimeout(() => {
      w.terminate();
      resolve({ __timeout: true });
    }, timeoutMs);
    w.onmessage = (e: any) => {
      clearTimeout(timer);
      w.terminate();
      resolve(e.data);
    };
    w.onerror = (e: any) => {
      clearTimeout(timer);
      w.terminate();
      resolve({ __error: e.message });
    };
    w.postMessage(message);
  });
}

const NATIVE_CODE = `
  self.onmessage = (e) => {
    try {
      var mod = globalThis.__rnworkersGetModule('ReactNativeWorkers');
      self.postMessage({ reachable: !!mod && typeof mod.createWorker === 'function' });
    } catch (err) {
      self.postMessage({ error: String(err && err.message || err) });
    }
  };
`;

const NESTED_CODE = `
  self.onmessage = (e) => {
    try {
      var child = new Worker({ inline: "self.onmessage = (ev) => self.postMessage(ev.data * 2);" });
      child.onmessage = (ce) => self.postMessage({ nested: ce.data });
      child.onerror = (ce) => self.postMessage({ error: ce.message });
      child.postMessage(21);
    } catch (err) {
      self.postMessage({ error: String(err && err.message || err) });
    }
  };
`;

export default function TestsScreen() {
  const [results, setResults] = useState<Result[]>([]);
  const [running, setRunning] = useState(true);

  useEffect(() => {
    (async () => {
      const all: Result[] = [];
      try {
        // Legacy (old-arch) native module inside a worker, churned: start a
        // worker, do a little work, terminate — repeatedly. This is the shape
        // that used to abort natively during teardown (BlobCollector JNI ref).
        // Android-only: react-native-gzip's podspec still requires RCT-Folly and
        // so cannot link against RN 0.85 on iOS.
        if (HAS_GZIP) {
          const runOne = (id: string) =>
            new Promise<any>((resolve) => {
              const w = new Worker('../workers/gzip', { nativeModules: true });
              const t = setTimeout(() => {
                w.terminate();
                resolve({ __timeout: true });
              }, 8000);
              w.onmessage = (e: any) => {
                if (e.data && (e.data.ok !== undefined || e.data.__error)) {
                  clearTimeout(t);
                  w.terminate();
                  resolve(e.data);
                }
              };
              w.onerror = (e: any) => {
                clearTimeout(t);
                w.terminate();
                resolve({ __error: e.message });
              };
              w.postMessage('react-native-workers ' + id);
            });

          let ok = 0;
          let bad = 0;
          let last: any = null;
          const N = 20;
          for (let i = 0; i < N; i++) {
            last = await runOne(`${i}`);
            last?.ok ? ok++ : bad++;
          }
          all.push({
            name: 'gzip-legacy-module-churn',
            pass: bad === 0,
            detail:
              `${ok}/${N} ok` + (bad ? ` last=${JSON.stringify(last)}` : ''),
          });
        }

        // Phase 3: native module (TurboModule) callable inside a worker.
        const nat = await once(NATIVE_CODE, 'go');
        all.push({
          name: 'phase3-native-module',
          pass: nat?.reachable === true,
          detail: JSON.stringify(nat),
        });

        // Nested worker: a worker spawns a child worker and relays its reply.
        const nested = await once(NESTED_CODE, 'go');
        all.push({
          name: 'nested-worker',
          pass: nested?.nested === 42,
          detail: JSON.stringify(nested),
        });

        // Phase 2: bundled worker loaded from a relative path (babel-rewritten,
        // fetched from Metro in dev).
        const bundled = await new Promise<any>((resolve) => {
          try {
            const w = new Worker('../workers/double');
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 4000);
            w.onmessage = (e: any) => {
              if (e.data && e.data.doubled !== undefined) {
                clearTimeout(timer);
                w.terminate();
                resolve(e.data);
              }
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage(21);
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'phase2-bundled-worker (dev)',
          pass: bundled?.doubled === 42,
          detail: JSON.stringify(bundled),
        });

        // Third-party TurboModule (react-native-blob-util) used through its
        // normal JS wrapper inside a FILE worker: write + read a file off the UI
        // thread, then round-trip the result back to the host.
        const blobResult = await new Promise<any>((resolve) => {
          try {
            const w = new Worker('../workers/blobutil', {
              nativeModules: true,
            });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 8000);
            w.onmessage = (e: any) => {
              if (e.data && (e.data.ok !== undefined || e.data.__error)) {
                clearTimeout(timer);
                w.terminate();
                resolve(e.data);
              }
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({
                __error: e.message,
                at: `${e.filename}:${e.lineno}:${e.colno}`,
                stack: String(e.stack ?? e.error?.stack ?? '')
                  .split('\n')
                  .slice(0, 25)
                  .join(' | '),
              });
            };
            w.postMessage('go');
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'blob-util TurboModule (file worker)',
          // Passes when the worker wrote and read back a file through the
          // library's fs API (a real TurboModule) off the UI thread.
          pass:
            blobResult?.ok === true &&
            blobResult?.readBack === 'hello from a worker thread',
          detail: JSON.stringify(blobResult),
        });

        // RN's Blob inside a worker, backed by the worker BlobModule shim and a
        // JNI-ref-free `__blobCollectorProvider`.
        const blobApi = await new Promise<any>((resolve) => {
          const w = new Worker('../workers/blob', { nativeModules: true });
          const timer = setTimeout(() => {
            w.terminate();
            resolve({ __timeout: true });
          }, 8000);
          w.onmessage = (e: any) => {
            if (e.data && (e.data.ok !== undefined || e.data.__error)) {
              clearTimeout(timer);
              w.terminate();
              resolve(e.data);
            }
          };
          w.onerror = (e: any) => {
            clearTimeout(timer);
            w.terminate();
            resolve({ __error: e.message });
          };
          w.postMessage('go');
        });
        all.push({
          name: 'Blob API (worker shim)',
          pass: blobApi?.ok === true,
          detail: JSON.stringify(blobApi),
        });

        // Pure-JSI library (react-native-mmkv-storage): its native module
        // installs C++ bindings straight onto a jsi::Runtime.
        if (HAS_MMKV_STORAGE) {
          const mmkv = await new Promise<any>((resolve) => {
            const w = new Worker('../workers/mmkv', { nativeModules: true });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 8000);
            w.onmessage = (e: any) => {
              if (e.data && (e.data.ok !== undefined || e.data.__error)) {
                clearTimeout(timer);
                w.terminate();
                resolve(e.data);
              }
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage('go');
          });
          all.push({
            name: 'mmkv-storage (pure JSI lib)',
            pass: mmkv?.ok === true,
            detail: JSON.stringify(mmkv),
          });
        }

        // react-native-mmkv (Nitro modules) — a different JSI integration again.
        if (HAS_MMKV_NITRO) {
          const mmkv2 = await new Promise<any>((resolve) => {
            const w = new Worker('../workers/mmkv2', { nativeModules: true });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 8000);
            w.onmessage = (e: any) => {
              if (e.data && (e.data.ok !== undefined || e.data.__error)) {
                clearTimeout(timer);
                w.terminate();
                resolve(e.data);
              }
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage('go');
          });
          all.push({
            name: 'react-native-mmkv (Nitro)',
            pass: mmkv2?.ok === true,
            detail: JSON.stringify(mmkv2),
          });
        }

        // SharedStore: host writes -> worker reads; worker writes -> host watcher.
        const storeResult = await new Promise<any>((resolve) => {
          try {
            const store = new SharedStore('demo');
            store.set('fromHost', { hello: 'host' });
            let watched: any = null;
            const off = store.subscribe('fromWorker', (_k, v) => {
              watched = v;
            });
            const code = `
            var s = new SharedStore('demo');
            self.onmessage = function () {
              var got = s.get('fromHost');
              s.set('fromWorker', { hello: 'worker', echo: got });
              self.postMessage({ readFromHost: got });
            };
          `;
            const w = new Worker({ inline: code });
            const timer = setTimeout(() => {
              off();
              w.terminate();
              resolve({ __timeout: true, watched });
            }, 2500);
            w.onmessage = (e: any) => {
              // Let the host-side watcher callback flush first.
              setTimeout(() => {
                clearTimeout(timer);
                off();
                w.terminate();
                resolve({ read: e.data.readFromHost, watched });
              }, 150);
            };
            w.postMessage('go');
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'shared-store (cross-worker)',
          pass:
            storeResult?.read?.hello === 'host' &&
            storeResult?.watched?.hello === 'worker',
          detail: JSON.stringify(storeResult),
        });

        // SharedStore granular: lazy get proxy + getIn + setIn (object & array) +
        // subscribeIn delta, all host-side.
        const granular = await new Promise<any>((resolve) => {
          try {
            const store = new SharedStore('granular');
            store.set('doc', {
              user: { name: 'Ada', age: 30 },
              tags: ['a', 'b'],
            });
            const doc = store.get('doc'); // lazy snapshot proxy
            const name0 = doc.user.name; // decodes only this leaf
            store.setIn('doc', ['user', 'age'], 31); // granular object update
            store.setIn('doc', ['tags', 1], 'B'); // granular array-element update
            const age = store.getIn('doc', ['user', 'age']);
            const nameUnchanged = store.getIn('doc', ['user', 'name']);
            const tag = store.getIn('doc', ['tags', 1]);
            let delta: any = null;
            const off = store.subscribeIn('doc', ['user'], (relPath, value) => {
              delta = { relPath, value };
            });
            store.setIn('doc', ['user', 'name'], 'Ada L');
            setTimeout(() => {
              off();
              resolve({ name0, age, nameUnchanged, tag, delta });
            }, 120);
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'shared-store granular (getIn/setIn/subscribeIn)',
          pass:
            granular?.name0 === 'Ada' &&
            granular?.age === 31 &&
            granular?.nameUnchanged === 'Ada' &&
            granular?.tag === 'B' &&
            granular?.delta?.relPath?.[0] === 'name' &&
            granular?.delta?.value === 'Ada L',
          detail: JSON.stringify(granular),
        });

        // SharedStore merge / deleteIn / deep array-of-objects.
        const gran2 = await (async () => {
          try {
            const store = new SharedStore('gran2');
            store.set('m', { a: 1, nested: { x: 1, y: 2 } });
            store.merge('m', { b: 2, nested: { y: 20, z: 30 } });
            const mergeOk =
              store.getIn('m', ['a']) === 1 &&
              store.getIn('m', ['b']) === 2 &&
              store.getIn('m', ['nested', 'x']) === 1 &&
              store.getIn('m', ['nested', 'y']) === 20 &&
              store.getIn('m', ['nested', 'z']) === 30;
            store.set('d', { keep: 1, drop: 2, arr: [10, 20, 30] });
            const dDrop = store.deleteIn('d', ['drop']);
            const dArr = store.deleteIn('d', ['arr', 1]); // splices
            const dNope = store.deleteIn('d', ['nope']);
            const delOk =
              dDrop === true &&
              dArr === true &&
              dNope === false &&
              store.getIn('d', ['drop']) === undefined &&
              store.getIn('d', ['keep']) === 1 &&
              store.getIn('d', ['arr']).length === 2 &&
              store.getIn('d', ['arr', 1]) === 30;
            store.set('doc', {
              items: [
                { id: 1, done: false },
                { id: 2, done: false },
              ],
            });
            store.setIn('doc', ['items', 1, 'done'], true);
            const deepOk =
              store.getIn('doc', ['items', 1, 'done']) === true &&
              store.getIn('doc', ['items', 0, 'done']) === false &&
              store.getIn('doc', ['items', 1, 'id']) === 2;
            return { mergeOk, delOk, deepOk };
          } catch (err) {
            return { __threw: String((err as any)?.message ?? err) };
          }
        })();
        all.push({
          name: 'shared-store merge/deleteIn/deep-array',
          pass: !!(gran2?.mergeOk && gran2?.delOk && gran2?.deepOk),
          detail: JSON.stringify(gran2),
        });

        // SharedStore proxy enumeration, leaf-type preservation, notify firing.
        const gran3 = await new Promise<any>((resolve) => {
          try {
            const store = new SharedStore('gran3');
            store.set('e', { a: 1, b: 2, c: 3 });
            const p = store.get('e');
            const keys = Object.keys(p).sort().join(',');
            const spread = { ...p };
            const enumOk = keys === 'a,b,c' && spread.a === 1 && spread.c === 3;
            store.set('t', {
              when: new Date(1000),
              bytes: new Uint8Array([1, 2, 3]),
            });
            const when = store.getIn('t', ['when']);
            const bytes = store.getIn('t', ['bytes']);
            const leafOk =
              when instanceof Date &&
              when.getTime() === 1000 &&
              bytes instanceof Uint8Array &&
              bytes.length === 3 &&
              bytes[2] === 3;
            store.set('s2', { v: 0 });
            let fired = 0;
            let lastV: any = null;
            const off = store.subscribe('s2', (_k, val) => {
              fired++;
              lastV = val;
            });
            let watchFired = 0;
            const offW = store.watch(() => {
              watchFired++;
            });
            store.setIn('s2', ['v'], 5);
            store.set('other', 1);
            setTimeout(() => {
              off();
              offW();
              resolve({
                enumOk,
                leafOk,
                fired,
                lastV: lastV && lastV.v,
                watchFired,
              });
            }, 140);
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'shared-store proxy/leaf-types/notify',
          pass: !!(
            gran3?.enumOk &&
            gran3?.leafOk &&
            gran3?.fired >= 1 &&
            gran3?.lastV === 5 &&
            gran3?.watchFired >= 1
          ),
          detail: JSON.stringify(gran3),
        });

        // SharedStore granular across runtimes: a worker watches a sub-path; the
        // host makes a granular change; the worker receives just the delta.
        const granularWorker = await new Promise<any>((resolve) => {
          try {
            const store = new SharedStore('granular-w');
            store.set('state', { counter: 0, meta: { label: 'init' } });
            const code = `
            var s = new SharedStore('granular-w');
            s.subscribeIn('state', ['meta'], function (relPath, value) {
              self.postMessage({ relPath: relPath, value: value });
            });
            self.postMessage({ ready: true });
          `;
            const w = new Worker({ inline: code });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 3000);
            w.onmessage = (e: any) => {
              if (e.data && e.data.ready) {
                setTimeout(
                  () => store.setIn('state', ['meta', 'label'], 'updated'),
                  50
                );
              } else if (e.data && e.data.relPath) {
                clearTimeout(timer);
                w.terminate();
                resolve(e.data);
              }
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'shared-store subscribeIn delta (host→worker)',
          pass:
            granularWorker?.relPath?.[0] === 'label' &&
            granularWorker?.value === 'updated',
          detail: JSON.stringify(granularWorker),
        });

        // UIWorker: runtime runs on the UI/main thread (iOS + Android).
        const uiResult = await new Promise<any>((resolve) => {
          try {
            const w = new UIWorker({
              inline: `self.onmessage = function (e) { self.postMessage({ uiEcho: e.data }); };`,
            });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 2500);
            w.onmessage = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve(e.data);
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage(42);
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'ui-worker (main thread)',
          // Runs on the UI thread on both iOS and Android now.
          pass: uiResult?.uiEcho === 42,
          detail: JSON.stringify(uiResult),
        });

        // Platform (ObjC/Java) native module inside a worker (SourceCode).
        const platMod = await new Promise<any>((resolve) => {
          try {
            const code = `
            self.onmessage = function () {
              var mod = globalThis.__rnworkersGetModule('SourceCode');
              var url = null;
              try {
                url = mod && (mod.getConstants ? mod.getConstants().scriptURL : mod.scriptURL);
              } catch (e) {}
              self.postMessage({ hasModule: !!mod, scriptURL: url });
            };
          `;
            // Opt into the platform (Java/ObjC) native-module bridge.
            const w = new Worker({ inline: code }, { nativeModules: true });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 2500);
            w.onmessage = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve(e.data);
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage('go');
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'platform-module (worker)',
          // iOS resolves ObjC modules via the global registry; Android resolves
          // Java TurboModules via the app-registered package delegate. Both should
          // now see 'SourceCode' inside the worker.
          pass: platMod?.hasModule === true,
          detail: JSON.stringify(platMod),
        });

        // Teardown: repeatedly create + terminate nativeModules workers. Exercises
        // the pre-runtime-destroy invalidate of the per-worker platform manager;
        // a crash/hang here fails the whole suite.
        const teardown = await new Promise<any>((resolve) => {
          let done = 0;
          const total = 5;
          const guard = setTimeout(
            () => resolve({ done, __timeout: true }),
            6000
          );
          const spin = () => {
            if (done >= total) {
              clearTimeout(guard);
              resolve({ done });
              return;
            }
            const w = new Worker(
              {
                inline: `self.onmessage = function () {
                var m = globalThis.__rnworkersGetModule('SourceCode');
                self.postMessage({ ok: !!m });
              };`,
              },
              { nativeModules: true }
            );
            const t = setTimeout(() => {
              w.terminate();
              done++;
              spin();
            }, 1500);
            w.onmessage = () => {
              clearTimeout(t);
              w.terminate();
              done++;
              spin();
            };
            w.onerror = () => {
              clearTimeout(t);
              w.terminate();
              done++;
              spin();
            };
            w.postMessage('go');
          };
          spin();
        });
        all.push({
          name: 'native-module teardown (create/terminate x5)',
          pass: teardown?.done === 5,
          detail: JSON.stringify(teardown),
        });

        // Teardown UNDER LOAD — the case the test above cannot reach.
        //
        // Above, each worker is terminated after its reply, so its native queue is
        // idle and its runtime quiet. The dangerous shape is the opposite: many
        // workers torn down while module bodies are mid-flight on their queue
        // threads, with continuations about to hop back onto a runtime that is
        // being destroyed. That is what ~WorkerNativeQueue's self-destruct path and
        // the invalidate-then-drop-queue ordering exist for, and neither had ever
        // been exercised.
        //
        // Failure here is a native crash or a hang, not an assertion — so the
        // check that matters is that the suite gets to the next line at all, and
        // that a fresh worker still works afterwards.
        const stress = await new Promise<any>((resolve) => {
          const total = 24;
          const workers: any[] = [];
          let ready = 0;
          let errored = 0;
          let settled = false;
          const finish = (extra: any) => {
            if (settled) return;
            settled = true;
            // Terminate everything AT ONCE, while every one of them is busy.
            workers.forEach((w) => {
              try {
                w.terminate();
              } catch {
                // A worker that already died must not stop the others.
              }
            });
            resolve({ ready, errored, ...extra });
          };
          const guard = setTimeout(() => finish({ __timeout: true }), 20000);
          for (let i = 0; i < total; i++) {
            try {
              const w = new Worker('../workers/teardownstress', {
                nativeModules: true,
              });
              workers.push(w);
              w.onmessage = (e: any) => {
                if (e.data?.ready === true) ready += 1;
                else errored += 1;
                if (ready + errored >= total) {
                  clearTimeout(guard);
                  finish({});
                }
              };
              w.onerror = () => {
                errored += 1;
                if (ready + errored >= total) {
                  clearTimeout(guard);
                  finish({});
                }
              };
              w.postMessage('go');
            } catch {
              // Spawning 24 at once can legitimately fail; count it and continue
              // rather than abandoning the workers already running.
              errored += 1;
            }
          }
        });
        // A worker created after the storm proves the host runtime and the native
        // machinery both survived it — a crash would never reach here, but a
        // wedged queue or a leaked global ref shows up as this failing.
        const afterStress = await once(
          `self.onmessage = function () { self.postMessage({ alive: 1 + 1 }); };`,
          'go',
          8000
        );
        all.push({
          name: 'teardown under load (24 busy workers terminated at once)',
          pass:
            stress?.ready === 24 &&
            !stress?.__timeout &&
            afterStress?.alive === 2,
          detail: JSON.stringify({ ...stress, afterStress }),
        });

        // NativeEventEmitter: a host device event is forwarded into the worker.
        // (Java/ObjC modules emit device events on the host runtime; the library
        // forwards them to opted-in workers. Emitting from JS exercises the same
        // shared RCTDeviceEventEmitter the native modules use.)
        const deviceEvt = await new Promise<any>((resolve) => {
          try {
            const code = `
            var em = new NativeEventEmitter();
            em.addListener('rnworkers-test-event', function (p) {
              self.postMessage({ deviceEvent: p });
            });
            self.postMessage({ ready: true });
          `;
            const w = new Worker({ inline: code });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 3000);
            w.onmessage = (e: any) => {
              if (e.data && e.data.ready) {
                // Interest is registered before this 'ready' arrives; emit now.
                setTimeout(
                  () =>
                    DeviceEventEmitter.emit('rnworkers-test-event', {
                      hello: 'device',
                    }),
                  50
                );
              } else if (e.data && e.data.deviceEvent !== undefined) {
                clearTimeout(timer);
                w.terminate();
                resolve(e.data.deviceEvent);
              }
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'device-event (host→worker)',
          pass: deviceEvt?.hello === 'device',
          detail: JSON.stringify(deviceEvt),
        });

        // Isolation rule: a worker's native-module work must not depend on the
        // host JS thread. We warm the worker up, then start an XHR in it, pin the
        // host JS thread in a busy loop, and check (on the shared clock) that the
        // response landed WHILE the host was blocked. XHR completion is a device
        // event — exactly the path that used to round-trip through the host runtime.
        const netIsolationOrigin = await resolveTestOrigin();
        const netIsolation = await new Promise<any>((resolve) => {
          try {
            if (!netIsolationOrigin) {
              // NOT a pass: this is the test that proves the host JS thread is
              // uninvolved, and silently skipping it in release/dev-client builds
              // made a green suite mean nothing.
              resolve({
                __unrunnable:
                  'no HTTP origin: this bundle has no dev server, and the in-app test server did not start',
              });
              return;
            }
            const w = new Worker('../workers/netisolation', {
              nativeModules: true,
            });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 10000);
            let blockStart = 0;
            let blockEnd = 0;
            w.onmessage = (e: any) => {
              // Worker is up and its module graph is evaluated: only now does the
              // measurement mean anything, so start the request and pin the thread.
              if (e.data?.phase === 'ready') {
                w.postMessage({ url: `${netIsolationOrigin}/status` });
                blockStart = Date.now();
                // Long enough that a slow Metro reply cannot make a WORKING
                // implementation fail by finishing after the pin ends.
                const until = blockStart + 3000;
                while (Date.now() < until) {
                  // pin this thread — nothing on the host runtime can run
                }
                blockEnd = Date.now();
                return;
              }
              clearTimeout(timer);
              w.terminate();
              resolve({ ...e.data, blockStart, blockEnd });
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage({ ping: true });
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'worker network completes while host JS thread is blocked',
          pass:
            netIsolation?.ok === true &&
            // Bounded on BOTH sides: finishing before the pin started would prove
            // nothing about the host thread being busy.
            netIsolation.completedAt >= netIsolation.blockStart &&
            netIsolation.completedAt < netIsolation.blockEnd,
          detail: JSON.stringify(netIsolation),
        });

        // Isolation rule: a native module's method body must not run on the
        // worker's JS thread. The worker measures the synchronous slice of a heavy
        // native call — the window its event loop is unavailable — and it must be a
        // small fraction of the work.
        {
          const nativeQueue = await new Promise<any>((resolve) => {
            try {
              const w = new Worker('../workers/nativequeue', {
                nativeModules: true,
              });
              const timer = setTimeout(() => {
                w.terminate();
                resolve({ __timeout: true });
              }, 20000);
              w.onmessage = (e: any) => {
                clearTimeout(timer);
                w.terminate();
                resolve(e.data);
              };
              w.onerror = (e: any) => {
                clearTimeout(timer);
                w.terminate();
                resolve({ __error: e.message });
              };
              w.postMessage('go');
            } catch (err) {
              resolve({ __threw: String((err as any)?.message ?? err) });
            }
          });
          all.push({
            name: 'native module body runs off the worker JS thread',
            pass:
              nativeQueue?.ok === true &&
              // The read was real work, and the JS thread sat out nearly all of
              // it. Ratio-based: Date.now() has 1ms resolution and this runs
              // right after an 8 MiB string build, so an absolute floor of a few
              // ms fails on a cold emulator for reasons unrelated to the feature.
              nativeQueue.totalMs > 15 &&
              nativeQueue.syncMs * 5 < nativeQueue.totalMs &&
              nativeQueue.syncMs <= 25,
            detail: JSON.stringify(nativeQueue),
          });
        }

        // SharedBuffer through postMessage must travel BY REFERENCE: the
        // receiver gets the same native allocation, not a copy. Proven in both
        // directions — the worker reads a byte written before sending, and its
        // own write lands in the buffer the host still holds.
        const sharedPost = await new Promise<any>((resolve) => {
          try {
            const name = `rnworkers-post-${Date.now()}`;
            const buf = new SharedBuffer(name, 4096);
            const hostView = new Uint8Array(buf.arrayBuffer);
            hostView[0] = 42;

            const w = new Worker('../workers/sharedbufferpost');
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 6000);
            w.onmessage = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ ...e.data, hostSeesWorkerByte: hostView[1] });
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage({ buffer: buf });
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'SharedBuffer posts by reference (no copy)',
          pass:
            sharedPost?.ok === true &&
            sharedPost.sawHostByte === 42 &&
            sharedPost.hostSeesWorkerByte === 99 &&
            sharedPost.isSharedBuffer === true &&
            sharedPost.byteLength === 4096,
          detail: JSON.stringify(sharedPost),
        });
        // Named buffers are process-global; leaving each suite run's behind would
        // pin its pages for the life of the app.
        SharedBuffer.delete(sharedPost?.name ?? '');

        // Transferable ArrayBuffers, round trip. Measures each hop rather than
        // assuming: Hermes only shares the store of an `external()` buffer, so a
        // plain `new ArrayBuffer` copies on the way out, while a buffer from
        // createTransferableBuffer (and anything received via transfer) does not.
        const transferProbe = await new Promise<any>((resolve) => {
          try {
            const mk = (globalThis as any).createTransferableBuffer;
            const plain = new ArrayBuffer(4096);
            const external = mk ? mk(4096) : new ArrayBuffer(4096);

            const runHop = (ab: ArrayBuffer, label: string) =>
              new Promise<any>((done) => {
                const hostView = new Uint8Array(ab);
                hostView[0] = 7;
                const w = new Worker('../workers/transfer');
                const timer = setTimeout(() => {
                  w.terminate();
                  done({ label, __timeout: true });
                }, 6000);
                w.onmessage = (e: any) => {
                  clearTimeout(timer);
                  w.terminate();
                  const returned = e.data?.buffer;
                  done({
                    label,
                    sawHostByte: e.data?.sawHostByte,
                    byteLength: e.data?.byteLength,
                    // Did the worker's write land in the memory we still hold?
                    outboundZeroCopy: new Uint8Array(ab)[1] === 88,
                    // The buffer that came home must carry the worker's write.
                    // Written by the worker AFTER it posted the buffer home, so
                    // a copy taken at post time cannot contain it.
                    returnedByte: returned ? new Uint8Array(returned)[3] : -1,
                    // Simulated detachment: our marker on the sent buffer.
                    senderDetached: (ab as any).detached === true,
                  });
                };
                w.onerror = (e: any) => {
                  clearTimeout(timer);
                  w.terminate();
                  done({ label, __error: e.message });
                };
                w.postMessage({ buffer: ab }, [ab]);
              });

            (async () => {
              const plainHop = await runHop(plain, 'plain');
              const externalHop = await runHop(external, 'external');
              // Re-sending a transferred buffer must throw (spec DataCloneError).
              // structuredClone runs the same encoder synchronously; posting to a
              // fresh worker would only queue the message and encode later.
              let reuseThrew = false;
              try {
                (globalThis as any).structuredClone({ buffer: plain });
              } catch {
                reuseThrew = true;
              }
              resolve({
                plainHop,
                externalHop,
                reuseThrew,
                hasAllocator: !!mk,
              });
            })();
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'transferable ArrayBuffer (zero-copy + round trip + detach)',
          pass:
            // delivery correct on both hops
            transferProbe?.plainHop?.sawHostByte === 7 &&
            transferProbe?.externalHop?.sawHostByte === 7 &&
            transferProbe?.externalHop?.byteLength === 4096 &&
            // the buffer comes home carrying the worker's write
            transferProbe?.externalHop?.returnedByte === 77 &&
            transferProbe?.plainHop?.returnedByte === 77 &&
            // an external buffer transfers with no copy; a plain one cannot
            transferProbe?.externalHop?.outboundZeroCopy === true &&
            // simulated detachment is observable on both
            transferProbe?.externalHop?.senderDetached === true &&
            transferProbe?.plainHop?.senderDetached === true &&
            // a detached buffer can no longer be cloned (spec DataCloneError)
            transferProbe?.reuseThrew === true &&
            // the allocator exists (otherwise "external" was a plain buffer and
            // the zero-copy assertion above proved nothing)
            transferProbe?.hasAllocator === true &&
            // and a plain ArrayBuffer must NOT be zero-copy on this engine, so a
            // regression that made everything copy cannot pass unnoticed
            transferProbe?.plainHop?.outboundZeroCopy === false,
          detail: JSON.stringify(transferProbe),
        });

        // Structured clone coverage for the collection/error types that used to
        // be dropped: Map, Set, Error, RegExp, BigInt — including cycles through
        // a Map, which needs the container registered before its entries.
        const richTypes = await new Promise<any>((resolve) => {
          try {
            const code = `
              self.onmessage = function (e) {
                var d = e.data;
                var selfRef = d.cyclicMap.get('self') === d.cyclicMap;
                self.postMessage({
                  mapIsMap: d.map instanceof Map,
                  mapGet: d.map.get('k'),
                  mapNested: d.map.get('obj') && d.map.get('obj').n,
                  setIsSet: d.set instanceof Set,
                  setHas: d.set.has(2),
                  setSize: d.set.size,
                  errIsError: d.err instanceof Error,
                  errName: d.err.name,
                  errMessage: d.err.message,
                  errHasStack: typeof d.err.stack === 'string' && d.err.stack.length > 0,
                  typeErrIsTypeError: d.typeErr instanceof TypeError,
                  reIsRegExp: d.re instanceof RegExp,
                  reSource: d.re.source,
                  reFlags: d.re.flags,
                  reMatches: d.re.test('ABC'),
                  bigIsBigInt: typeof d.big === 'bigint',
                  bigValue: String(d.big),
                  cyclicSelfRef: selfRef,
                });
              };
            `;
            const w = new Worker({ inline: code });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 4000);
            w.onmessage = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve(e.data);
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };

            const map = new Map<any, any>([
              ['k', 'v'],
              ['obj', { n: 5 }],
            ]);
            const cyclicMap = new Map<any, any>();
            cyclicMap.set('self', cyclicMap);
            w.postMessage({
              map,
              cyclicMap,
              set: new Set([1, 2, 3]),
              err: new Error('boom'),
              typeErr: new TypeError('bad type'),
              re: /a(b)c/gi,
              big: BigInt('9007199254740993'), // > Number.MAX_SAFE_INTEGER
            });
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'structured clone: Map/Set/Error/RegExp/BigInt (+ cycles)',
          pass:
            richTypes?.mapIsMap === true &&
            richTypes.mapGet === 'v' &&
            richTypes.mapNested === 5 &&
            richTypes.setIsSet === true &&
            richTypes.setHas === true &&
            richTypes.setSize === 3 &&
            richTypes.errIsError === true &&
            richTypes.errName === 'Error' &&
            richTypes.errMessage === 'boom' &&
            richTypes.errHasStack === true &&
            richTypes.typeErrIsTypeError === true &&
            richTypes.reIsRegExp === true &&
            richTypes.reSource === 'a(b)c' &&
            richTypes.reFlags === 'gi' &&
            richTypes.reMatches === true &&
            richTypes.bigIsBigInt === true &&
            richTypes.bigValue === '9007199254740993' &&
            richTypes.cyclicSelfRef === true,
          detail: JSON.stringify(richTypes),
        });

        // Isolation rule 2, asserted directly: a worker module's events land on
        // THAT worker and nowhere else. The existing device-event test covers the
        // opposite (opt-in host -> worker) direction and would pass unchanged if
        // worker-local dispatch were reverted, so it proves nothing about this.
        //
        // A worker's XHR emits RN networking device events. If those were still
        // raised on the host runtime, the host listener below would see them.
        const eventIsolationOrigin = await resolveTestOrigin();
        const eventIsolation = await new Promise<any>((resolve) => {
          try {
            if (!eventIsolationOrigin) {
              resolve({
                __unrunnable:
                  'no HTTP origin: this bundle has no dev server, and the in-app test server did not start',
              });
              return;
            }
            const url = `${eventIsolationOrigin}/status`;
            // Counting every networking event on the host is not an isolation
            // measurement: in dev the host runtime has its own traffic (Metro,
            // HMR, the log stream), so a bare count is ambient noise and failed
            // with hostSaw=3 for requests the worker never made.
            //
            // Attribute instead. `didReceiveNetworkResponse` carries
            // (requestId, status, headers, responseURL), so the worker's request
            // is identifiable by URL, and its follow-up data/completion events by
            // the id that response introduced. Anything else on the host is
            // somebody else's request and is reported separately.
            const leakedIds = new Set<any>();
            let hostSaw = 0;
            let hostAmbient = 0;
            const subs = [
              DeviceEventEmitter.addListener(
                'didReceiveNetworkResponse',
                (requestId: any, _status: any, _headers: any, resURL: any) => {
                  if (resURL === url) {
                    leakedIds.add(requestId);
                    hostSaw += 1;
                  } else {
                    hostAmbient += 1;
                  }
                }
              ),
              ...[
                'didReceiveNetworkData',
                'didCompleteNetworkResponse',
                'didReceiveNetworkIncrementalData',
              ].map((n) =>
                DeviceEventEmitter.addListener(n, (requestId: any) => {
                  if (leakedIds.has(requestId)) hostSaw += 1;
                  else hostAmbient += 1;
                })
              ),
            ];

            const w = new Worker('../workers/netisolation', {
              nativeModules: true,
            });
            const finish = (data: any) => {
              subs.forEach((sub) => sub.remove());
              w.terminate();
              resolve({ ...data, hostSaw, hostAmbient });
            };
            const timer = setTimeout(() => finish({ __timeout: true }), 10000);
            w.onmessage = (e: any) => {
              if (e.data?.phase === 'ready') {
                w.postMessage({ url });
                return;
              }
              clearTimeout(timer);
              // Let any stray host-side event land before counting.
              setTimeout(() => finish(e.data), 250);
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              finish({ __error: e.message });
            };
            w.postMessage({ ping: true });
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'worker module events never reach the host (isolation rule 2)',
          pass:
            eventIsolation?.ok === true &&
            // the worker really did the network round trip...
            eventIsolation.status === 200 &&
            // ...and not one of ITS events was dispatched on the host runtime
            // (`hostAmbient` is the host's own dev-server traffic — reported for
            // context, never asserted on)
            eventIsolation.hostSaw === 0,
          detail: JSON.stringify(eventIsolation),
        });

        // RCTImageLoader in a worker — the sibling of the RCTNetworking bug, and
        // the case that proves a worker module can reach its PEERS.
        //
        // On iOS both modules are normally built by the host with injected
        // dependency providers; built plainly in a worker the image loader had no
        // loaders and no decoders. Repairing that exposed the deeper one: it asks
        // `moduleRegistry` for its peer `Networking` module, and a worker answered
        // nil, so it still reported "no suitable image URL loader". That registry
        // is the same mechanism third-party modules use to find each other.
        //
        // See ../workers/imageloader for why the fixture is a file:// GIF.
        const imageLoader = await new Promise<any>((resolve) => {
          try {
            const w = new Worker('../workers/imageloader', {
              nativeModules: true,
            });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 10000);
            w.onmessage = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve(e.data);
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage('go');
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'ImageLoader decodes inside a worker (loaders + decoders + peer)',
          pass: imageLoader?.width === 1 && imageLoader?.height === 1,
          detail: JSON.stringify(imageLoader),
        });

        // performance.now() exists in a worker and behaves. It had no test:
        // coverage was incidental via XHR, which can skip entirely.
        const perf = await once(
          `self.onmessage = function () {
             var t0 = performance.now();
             var spin = Date.now() + 30;
             while (Date.now() < spin) {}
             var t1 = performance.now();
             self.postMessage({
               hasPerformance: typeof performance === 'object',
               nowIsNumber: typeof t0 === 'number',
               advanced: t1 - t0,
               originIsNumber: typeof performance.timeOrigin === 'number',
             });
           };`,
          'go'
        );
        all.push({
          name: 'performance.now() in a worker',
          pass:
            perf?.hasPerformance === true &&
            perf.nowIsNumber === true &&
            perf.originIsNumber === true &&
            // it moved forward across ~30ms of spinning, and not absurdly
            perf.advanced >= 20 &&
            perf.advanced < 5000,
          detail: JSON.stringify(perf),
        });

        // Use-after-transfer must fail loudly rather than race the new owner.
        // Also pins the KNOWN hole: a view made before the transfer keeps
        // working, because JSI cannot detach it.
        const afterTransfer = await new Promise<any>((resolve) => {
          try {
            // Off by default (it patches globals), so the test opts in — and
            // checks that opting in is what turns it on.
            const beforeOptIn = (() => {
              try {
                const probe = new ArrayBuffer(8);
                Object.defineProperty(probe, '__rnworkersTransferred', {
                  value: true,
                });
                new Uint8Array(probe); // eslint-disable-line no-new
                return 'allowed';
              } catch {
                return 'blocked';
              }
            })();
            const enabled = enableTransferGuard();
            const mk = (globalThis as any).createTransferableBuffer;
            const ab: ArrayBuffer = mk ? mk(1024) : new ArrayBuffer(1024);
            const viewMadeBefore = new Uint8Array(ab);
            viewMadeBefore[0] = 5;

            const w = new Worker({
              inline: 'self.onmessage = function () { self.postMessage(1); };',
            });
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true });
            }, 4000);
            w.onmessage = () => {
              clearTimeout(timer);
              w.terminate();
              const out: any = { beforeOptIn, enabled };

              out.detached = (ab as any).detached === true;
              out.byteLengthZero = ab.byteLength === 0;

              try {
                // eslint-disable-next-line no-new
                new Uint8Array(ab);
                out.newViewThrew = false;
              } catch {
                out.newViewThrew = true;
              }
              try {
                // eslint-disable-next-line no-new
                new DataView(ab);
                out.dataViewThrew = false;
              } catch {
                out.dataViewThrew = true;
              }
              try {
                ab.slice(0, 8);
                out.sliceThrew = false;
              } catch {
                out.sliceThrew = true;
              }
              try {
                (globalThis as any).structuredClone({ ab });
                out.cloneThrew = false;
              } catch {
                out.cloneThrew = true;
              }
              // A pre-existing view: METHOD access is now refused...
              try {
                viewMadeBefore.fill(0);
                out.staleMethodThrew = false;
              } catch {
                out.staleMethodThrew = true;
              }
              // ...but indexed access cannot be intercepted without making every
              // view a Proxy. Asserted so this limit cannot change silently.
              out.staleViewStillReads = viewMadeBefore[0] === 5;
              // Untouched buffers must be unaffected by the guard.
              const other = new ArrayBuffer(8);
              out.normalBufferOk = new Uint8Array(other).length === 8;
              resolve(out);
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({ __error: e.message });
            };
            w.postMessage({ ab }, [ab]);
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'transferred ArrayBuffer refuses new access on the sender',
          pass:
            // the guard is opt-in: nothing was patched until we asked
            afterTransfer?.beforeOptIn === 'allowed' &&
            afterTransfer.enabled === true &&
            afterTransfer.detached === true &&
            afterTransfer.byteLengthZero === true &&
            afterTransfer.newViewThrew === true &&
            afterTransfer.dataViewThrew === true &&
            afterTransfer.sliceThrew === true &&
            afterTransfer.cloneThrew === true &&
            afterTransfer.staleMethodThrew === true &&
            // known limitation, not a pass-by-accident
            afterTransfer.staleViewStillReads === true &&
            afterTransfer.normalBufferOk === true,
          detail: JSON.stringify(afterTransfer),
        });

        // JSModule bridge suite (typed two-way RPC, events, SharedStore params).
        const bridge = await runBridgeTests();
        all.push(...bridge);

        // Shared-data primitives + defineModule (SharedValue, SharedBuffer, batch,
        // reactive, defineModule round-trip).
        const primitives = await runPrimitivesTests();
        all.push(...primitives);

        // MessageChannel / MessagePort, and the transferables API used by a
        // fake native library (example-modules/fake-transferables).
        all.push(...(await runComlinkTests()));
        all.push(...(await runPortsTests()));
        all.push(...(await runTransferablesTests()));

        // Full behavior/conformance suite.
        const conf = await runConformance();
        all.push(...conf);

        // EXPERIMENTAL `Thread` API stress suite: runs this worker's runtime on
        // other threads under heavy contention. Generous timeout — the hammer
        // case alone is 8 threads x 150 calls.
        const threads = await new Promise<any>((resolve) => {
          try {
            const w = new Worker('../workers/threads');
            let lastStep = '(none)';
            const timer = setTimeout(() => {
              w.terminate();
              resolve({ __timeout: true, lastStep });
            }, 30000);
            w.onmessage = (e: any) => {
              if (e.data && e.data.__step) {
                lastStep = e.data.__step;
                return;
              }
              clearTimeout(timer);
              w.terminate();
              resolve(e.data);
            };
            w.onerror = (e: any) => {
              clearTimeout(timer);
              w.terminate();
              resolve({
                __error: e.message,
                at: `${e.filename}:${e.lineno}:${e.colno}`,
              });
            };
            w.postMessage('go');
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        if (threads?.results?.length) {
          all.push(
            ...threads.results.map((r: any) => ({
              name: `threads: ${r.n}`,
              pass: !!r.p,
              detail: r.d ?? '',
            }))
          );
        }
        if (threads?.__error || threads?.__timeout || threads?.__threw) {
          all.push({
            name: 'threads: suite completed',
            pass: false,
            detail: JSON.stringify(threads),
          });
        }

        // Terminate under load: hammer a worker's runtime from several threads
        // and kill it mid-flight. Teardown must unpublish the runtime and let
        // parked foreign threads unwind — never crash the process.
        const threadTeardown = await new Promise<any>((resolve) => {
          try {
            const w = new Worker({
              inline: `
                self.onmessage = () => {
                  enableMultiThreadingExperimental();
                  var ts = [0,1,2,3].map(function (i) { return Thread.create('kill-' + i); });
                  var n = 0;
                  for (var r = 0; r < 500; r++) {
                    ts.forEach(function (t) {
                      t.run(function () { n++; return n; }).catch(function () {});
                    });
                  }
                  self.postMessage({ queued: true });
                };
              `,
            });
            w.onmessage = () => {
              // Kill while hundreds of cross-thread calls are still in flight.
              setTimeout(() => {
                w.terminate();
                setTimeout(() => resolve({ ok: true }), 400);
              }, 20);
            };
            w.onerror = (e: any) => resolve({ __error: e.message });
            w.postMessage('go');
          } catch (err) {
            resolve({ __threw: String((err as any)?.message ?? err) });
          }
        });
        all.push({
          name: 'threads: terminate under load',
          pass: threadTeardown?.ok === true,
          detail: JSON.stringify(threadTeardown),
        });
      } catch (err) {
        all.push({
          name: 'harness-error',
          pass: false,
          detail: String((err as any)?.stack ?? (err as any)?.message ?? err),
        });
      }

      setResults(all);
      setRunning(false);
      markReady('tests', 'data');
      // Emit a machine-readable summary for CI / logcat verification.
      const passedCount = all.filter((r) => r.pass).length;
      const summary =
        `[RNWORKERS-RESULTS] ${passedCount}/${all.length} ` +
        JSON.stringify(
          all.map((r) => ({
            n: r.name,
            p: r.pass,
            d: r.pass ? undefined : r.detail,
          }))
        );
      // Through nativeLoggingHook like markReady(): in bridgeless dev builds
      // console.log goes to the DevTools channel and never reaches the platform
      // log, which is where CI and `simctl launch --console-pty` read from.
      const hook = (globalThis as any).nativeLoggingHook;
      if (typeof hook === 'function') hook(summary, 3);
      console.log(summary);
    })();
  }, []);

  const passed = results.filter((r) => r.pass).length;

  return (
    <View style={styles.container}>
      <Text style={styles.summary}>
        {running ? 'running…' : `${passed}/${results.length} passed`}
      </Text>
      <ScrollView style={styles.log}>
        {/* Failures first, so a long run shows what needs attention on the first screen. */}
        {[...results]
          .sort((a, b) => Number(a.pass) - Number(b.pass))
          .map((r, i) => (
            <View key={i} style={styles.row}>
              <Text style={[styles.badge, r.pass ? styles.pass : styles.fail]}>
                {r.pass ? 'PASS' : 'FAIL'}
              </Text>
              <View style={styles.rowText}>
                <Text style={styles.name}>{r.name}</Text>
                {!r.pass && <Text style={styles.detail}>{r.detail}</Text>}
              </View>
            </View>
          ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: 16 },
  summary: { fontSize: 15, marginBottom: 10, color: '#555' },
  log: { flex: 1 },
  row: { flexDirection: 'row', marginBottom: 6, alignItems: 'flex-start' },
  badge: {
    fontSize: 11,
    fontWeight: '700',
    color: 'white',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    marginRight: 8,
    overflow: 'hidden',
  },
  pass: { backgroundColor: '#2e7d32' },
  fail: { backgroundColor: '#c62828' },
  rowText: { flex: 1 },
  name: { fontSize: 14, fontWeight: '500' },
  detail: { fontSize: 12, color: '#c62828', fontFamily: 'Courier' },
});
