import { DeviceEventEmitter } from 'react-native';
import { Worker } from '@ammarahmed/react-native-workers';

type Result = { name: string; pass: boolean; detail: unknown };

const once = <T>(worker: Worker, timeout = 5000) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no reply')), timeout);
    worker.onmessage = (event: { data: T }) => {
      clearTimeout(timer);
      resolve(event.data);
    };
  });

/** What the desktop port adds: bundled workers and the app's native modules. */
export async function runDesktopTests(): Promise<Result[]> {
  const out: Result[] = [];
  const push = (name: string, pass: boolean, detail: unknown) =>
    out.push({ name, pass, detail: JSON.stringify(detail) });

  try {
    // A worker from its own file: a Metro URL in development, a bundle in the
    // app's resources in a release.
    const bundled = new Worker('./workers/echo');
    const reply = once<{
      echo: { n: number };
      timers: string;
      fetch: string;
      URL: string;
      AbortController: string;
    }>(bundled);
    bundled.postMessage({ n: 7 });
    const answer = await reply;
    push(
      'a worker from its own file answers',
      answer.echo.n === 7 &&
        answer.timers === 'function' &&
        // This worker imports nothing: the app's Metro config turns the web globals on.
        answer.fetch === 'function' &&
        answer.URL === 'function' &&
        answer.AbortController === 'function',
      answer
    );
    bundled.terminate();
  } catch (error) {
    push('a worker from its own file answers', false, String(error));
  }

  try {
    // The app's native modules, in a worker that asks for them: they are
    // present, and a call into each reaches native code and answers.
    const worker = new Worker(
      {
        inline: `self.onmessage = () => {
          const proxy = globalThis.nativeModuleProxy;
          const out = {};
          const call = (key, name, fn) => {
            try {
              const mod = proxy[name];
              out[key] = mod ? fn(mod) : 'missing';
            } catch (e) { out[key] = 'error: ' + e; }
          };
          call('platform', 'PlatformConstants', (m) => typeof m.getConstants().reactNativeVersion);
          call('deviceInfo', 'DeviceInfo', (m) => typeof m.getConstants().Dimensions);
          call('appearance', 'Appearance', (m) => m.getColorScheme());
          call('appState', 'AppState', (m) => typeof m.getConstants().initialAppState);
          call('networking', 'Networking', (m) => typeof m.sendRequest);
          call('workers', 'ReactNativeWorkers', (m) => typeof m.createWorker);
          let denied = 'not denied';
          try { denied = proxy.UIManager ? 'served' : 'denied'; } catch (e) { denied = 'denied'; }
          out.uiManager = denied;
          self.postMessage(out);
        };`,
      },
      { nativeModules: true }
    );
    const reply = once<Record<string, string>>(worker);
    worker.postMessage(1);
    const answer = await reply;
    push(
      'a worker calls the app native modules',
      answer.platform === 'object' &&
        answer.deviceInfo === 'object' &&
        (answer.appearance === 'light' || answer.appearance === 'dark') &&
        answer.appState === 'string' &&
        answer.networking === 'function' &&
        answer.workers === 'function' &&
        answer.uiManager === 'denied',
      answer
    );
    worker.terminate();
  } catch (error) {
    push('a worker calls the app native modules', false, String(error));
  }

  try {
    // Without the option the platform modules stay out of reach.
    const worker = new Worker({
      inline: `self.onmessage = () => {
        let appearance = 'none';
        try { appearance = globalThis.nativeModuleProxy.Appearance ? 'served' : 'none'; } catch (e) {}
        self.postMessage({ appearance });
      };`,
    });
    const reply = once<{ appearance: string }>(worker);
    worker.postMessage(1);
    const answer = await reply;
    push(
      'a worker without nativeModules gets no platform modules',
      answer.appearance === 'none',
      answer
    );
    worker.terminate();
  } catch (error) {
    push(
      'a worker without nativeModules gets no platform modules',
      false,
      String(error)
    );
  }

  try {
    // The network from a worker: XMLHttpRequest through the networking module,
    // and the web globals a worker is expected to have.
    const worker = new Worker('./workers/net', { nativeModules: true });
    const reply = once<{
      globals: Record<string, string>;
      xhr?: { status: number };
      xhrError?: string;
      fetch?: { status: number };
      fetchError?: string;
    }>(worker, 20000);
    worker.postMessage({ url: 'https://example.com/' });
    const answer = await reply;
    push(
      'a worker makes a request with XMLHttpRequest and fetch',
      answer.xhr?.status === 200 && answer.fetch?.status === 200,
      answer
    );
    worker.terminate();
  } catch (error) {
    push(
      'a worker makes a request with XMLHttpRequest and fetch',
      false,
      String(error)
    );
  }

  try {
    // A worker's fetch does not touch the app's JS thread: pin the thread while
    // the request is in flight and the response must still land during the pin.
    const worker = new Worker('./workers/netisolation', {
      nativeModules: true,
    });
    const result = await new Promise<Record<string, number | boolean | string>>(
      (resolve) => {
        const timer = setTimeout(() => resolve({ timeout: true }), 15000);
        let blockStart = 0;
        let blockEnd = 0;
        worker.onmessage = (event: { data: Record<string, unknown> }) => {
          if (event.data.phase === 'ready') {
            worker.postMessage({ url: 'https://example.com/' });
            blockStart = Date.now();
            // Long enough that a slow reply cannot make a working
            // implementation finish after the pin ends.
            const until = blockStart + 4000;
            while (Date.now() < until) {
              // pin this thread: nothing on the app's runtime can run
            }
            blockEnd = Date.now();
            return;
          }
          clearTimeout(timer);
          resolve({ ...(event.data as object), blockStart, blockEnd } as never);
        };
        worker.postMessage({ ping: true });
      }
    );
    const done = Number(result.completedAt);
    push(
      'worker fetch completes while the app JS thread is blocked',
      result.ok === true &&
        done >= Number(result.blockStart) &&
        done < Number(result.blockEnd),
      result
    );
    worker.terminate();
  } catch (error) {
    push(
      'worker fetch completes while the app JS thread is blocked',
      false,
      String(error)
    );
  }

  try {
    // Networking events are isolated: a worker's request raises its events in
    // that worker's runtime only, and the app's request raises none in the worker.
    let appSeen = 0;
    const subscriptions = [
      'didReceiveNetworkResponse',
      'didReceiveNetworkData',
      'didReceiveNetworkIncrementalData',
      'didCompleteNetworkResponse',
    ].map((name) =>
      DeviceEventEmitter.addListener(name, () => {
        appSeen += 1;
      })
    );
    const worker = new Worker('./workers/eventwatch', { nativeModules: true });
    const ask = (message: object) => {
      const reply = once<{ seen: number }>(worker, 15000);
      worker.postMessage(message);
      return reply;
    };
    const url = 'https://example.com/';
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
    try {
      await ask({ cmd: 'reset' });

      // The app's own request: counted by the app, never by the worker.
      appSeen = 0;
      await (await fetch(url)).text();
      await settle();
      const appRequest = {
        app: appSeen,
        worker: (await ask({ cmd: 'counts' })).seen,
      };

      // The worker's request: counted by the worker, never by the app.
      appSeen = 0;
      await ask({ cmd: 'reset' });
      const workerSeen = (await ask({ cmd: 'fetch', url })).seen;
      await settle();
      const workerRequest = { app: appSeen, worker: workerSeen };

      push(
        'networking events stay in the runtime that made the request',
        appRequest.app > 0 &&
          appRequest.worker === 0 &&
          workerRequest.worker > 0 &&
          workerRequest.app === 0,
        { appRequest, workerRequest }
      );
    } finally {
      subscriptions.forEach((subscription) => subscription.remove());
      worker.terminate();
    }
  } catch (error) {
    push(
      'networking events stay in the runtime that made the request',
      false,
      String(error)
    );
  }

  try {
    // WebSocket in a worker: a connection that cannot be made is reported as an
    // error and a close by the worker's own WebSocket module.
    const worker = new Worker('./workers/websocket', { nativeModules: true });
    const reply = once<{ type: string; seen: string[] }>(worker, 15000);
    worker.postMessage({ url: 'ws://127.0.0.1:1/' });
    const answer = await reply;
    push(
      'a worker reports a failed WebSocket connection',
      answer.type === 'function' &&
        answer.seen.includes('error') &&
        answer.seen.includes('close') &&
        !answer.seen.includes('open'),
      answer
    );
    worker.terminate();
  } catch (error) {
    push(
      'a worker reports a failed WebSocket connection',
      false,
      String(error)
    );
  }

  try {
    // Several workers at once, each on its own thread, each answering for itself.
    const workers = Array.from(
      { length: 8 },
      () =>
        new Worker({
          inline: `self.onmessage = (e) => {
            let sum = 0;
            for (let i = 0; i < 200000; i++) sum += i % e.data;
            self.postMessage({ id: e.data, sum });
          };`,
        })
    );
    const replies = workers.map((worker, index) => {
      const reply = once<{ id: number; sum: number }>(worker, 10000);
      worker.postMessage(index + 2);
      return reply;
    });
    const answers = await Promise.all(replies);
    const ids = answers.map((answer) => answer.id).sort((a, b) => a - b);
    push(
      'eight workers answer at once',
      ids.join(',') === '2,3,4,5,6,7,8,9',
      ids
    );
    workers.forEach((worker) => worker.terminate());
  } catch (error) {
    push('eight workers answer at once', false, String(error));
  }

  return out;
}
