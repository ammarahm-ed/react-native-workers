import * as Comlink from 'comlink';
import { Worker } from '@ammarahmed/react-native-workers';
import type { Api } from './workers/comlinkapi';

type Result = { name: string; pass: boolean; detail: unknown };

const within = <T>(promise: Promise<T>, ms = 5000) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error('timed out')), ms)
    ),
  ]);

const nextMessage = <T = any>(target: any, ms = 5000) =>
  within(
    new Promise<T>((resolve) => {
      target.onmessage = (event: { data: T }) => resolve(event.data);
    }),
    ms
  );

/**
 * Waits until the worker is running. A worker made from a file may still be
 * loading its bundle (on mobile it always is at first), and a message sent before
 * that is queued: the checks that look at what postMessage itself does need the
 * real thing.
 */
const ready = async (worker: any) => {
  worker.postMessage('ready');
  await nextMessage(worker);
};

/**
 * Comlink (the unmodified package) running over this library's Worker, plus the
 * MessageChannel / MessagePort traffic underneath it.
 */
export async function runComlinkTests(): Promise<Result[]> {
  const out: Result[] = [];
  const check = async (
    name: string,
    run: () => Promise<unknown>,
    expected: unknown
  ) => {
    try {
      const got = await within(run());
      out.push({
        name,
        pass: JSON.stringify(got) === JSON.stringify(expected),
        detail: JSON.stringify(got),
      });
    } catch (error) {
      out.push({ name, pass: false, detail: 'threw ' + String(error) });
    }
  };

  const worker = new Worker('./workers/comlinkapi', { nativeModules: true });
  const remote = Comlink.wrap<Api>(worker as any);

  await check('comlink: a call', () => remote.add(1, 2), 3);
  await check('comlink: an async result', () => remote.later(20), 'done');
  await check(
    'comlink: a nested property',
    async () => remote.nested.deep.value,
    42
  );
  await check('comlink: a nested call', () => remote.nested.deep.fn(4), 8);
  await check(
    'comlink: set then get',
    async () => {
      (remote as any).prop = 'changed';
      return remote.prop;
    },
    'changed'
  );
  await check(
    'comlink: a thrown error keeps its name and message',
    async () => {
      try {
        await remote.boom();
      } catch (error: any) {
        return [error.name, error.message];
      }
    },
    ['TypeError', 'kaboom']
  );
  await check(
    'comlink: a rejection keeps its name and message',
    async () => {
      try {
        await remote.rejects();
      } catch (error: any) {
        return [error.name, error.message];
      }
    },
    ['RangeError', 'nope']
  );
  await check(
    'comlink: a buffer transferred in',
    () => {
      const buffer = new Uint8Array([1, 2, 3]).buffer;
      return remote.sum(Comlink.transfer(buffer, [buffer]));
    },
    6
  );
  await check(
    'comlink: a buffer transferred out',
    async () => new Uint8Array(await remote.makeBuf()).length,
    3
  );
  await check(
    'comlink: dates, maps and sets',
    async () => {
      const r = await remote.data();
      return [r.d instanceof Date, r.m instanceof Map, r.s instanceof Set];
    },
    [true, true, true]
  );
  await check(
    'comlink: a callback passed with proxy()',
    () => remote.callMe(Comlink.proxy((x: number) => x * 2)),
    41
  );
  await check(
    'comlink: a constructed remote object',
    async () => {
      const counter = await new remote.Counter(1);
      await counter.inc();
      return counter.inc();
    },
    3
  );
  await check(
    'comlink: a proxy returned by the worker',
    async () => {
      const counter = await remote.makeCounter();
      return counter.inc();
    },
    6
  );
  await check(
    'comlink: createEndpoint gives a second connection',
    async () => {
      const endpoint = await (remote as any)[Comlink.createEndpoint]();
      const second = Comlink.wrap<Api>(endpoint);
      const sum = await second.add(20, 22);
      second[Comlink.releaseProxy]();
      return sum;
    },
    42
  );
  await check(
    'comlink: the worker calls an object the app exposed on a port',
    async () => {
      const { port1, port2 } = new MessageChannel();
      Comlink.expose({ double: (x: number) => x * 2 }, port1);
      return remote.callHost(Comlink.transfer(port2, [port2]));
    },
    42
  );
  await check(
    'comlink: releaseProxy ends the connection',
    async () => {
      const copy = Comlink.wrap<Api>(worker as any);
      await copy.add(1, 1);
      copy[Comlink.releaseProxy]();
      try {
        await copy.add(1, 1);
        return 'still usable';
      } catch {
        return 'released';
      }
    },
    'released'
  );
  worker.terminate();

  // The ports underneath.
  const portWorker = new Worker('./workers/ports');
  await check(
    'ports: a port sent to a worker echoes both ways',
    async () => {
      const { port1, port2 } = new MessageChannel();
      portWorker.postMessage('echo', [port2]);
      const reply = nextMessage(port1);
      port1.postMessage({ n: 1 });
      return reply;
    },
    { echo: { n: 1 } }
  );
  await check(
    'ports: the worker speaks first on a port it was sent',
    async () => {
      const { port1, port2 } = new MessageChannel();
      const answer = nextMessage(portWorker);
      portWorker.postMessage('ask', [port2]);
      const ping = await nextMessage(port1);
      port1.postMessage('pong:' + ping);
      return answer;
    },
    { answer: 'pong:ping' }
  );
  await check(
    'ports: a port comes back from the worker as the same channel',
    async () => {
      const { port1, port2 } = new MessageChannel();
      const back = within(
        new Promise<any>((resolve) => {
          (portWorker as any).onmessage = (event: any) => resolve(event);
        })
      );
      portWorker.postMessage('give back', [port2]);
      const event = await back;
      const returned = event.ports[0];
      const echoed = nextMessage(returned);
      port1.postMessage('welcome back');
      return [event.data, await echoed];
    },
    ['here it is', 'welcome back']
  );
  portWorker.terminate();

  // Two workers talk directly; the app only handed each its end.
  const first = new Worker('./workers/ports');
  const second = new Worker('./workers/ports');
  await check(
    'ports: two workers talk over a channel the app created',
    async () => {
      const { port1, port2 } = new MessageChannel();
      second.postMessage('echo', [port2]);
      const answer = nextMessage(first);
      first.postMessage('ask', [port1]);
      return answer;
    },
    { answer: { echo: 'ping' } }
  );

  // ...with no help from the app's JS thread: it is blocked while they rally.
  await check(
    'ports: workers talk while the app JS thread is blocked',
    async () => {
      const { port1, port2 } = new MessageChannel();
      second.postMessage('echo', [port2]);
      const report = nextMessage(first);
      first.postMessage({ command: 'rally', n: 200 }, [port1]);
      const until = Date.now() + 1000;
      while (Date.now() < until) {
        // blocked
      }
      const { rally, finishedAt } = await report;
      return [rally, finishedAt < until];
    },
    [200, true]
  );
  first.terminate();
  second.terminate();

  // A worker that creates workers: ports reach them and come from them.
  const parent = new Worker('./workers/ports', { nativeModules: true });
  await check(
    'ports: a port from the app reaches a worker created by a worker',
    async () => {
      const { port1, port2 } = new MessageChannel();
      parent.postMessage('nested', [port2]);
      const reply = nextMessage(port1);
      port1.postMessage('hi');
      return reply;
    },
    { child: 'hi' }
  );
  parent.terminate();
  const parent2 = new Worker('./workers/ports', { nativeModules: true });
  await check(
    'ports: a worker and the worker it created share a channel',
    async () => {
      const reply = nextMessage(parent2);
      parent2.postMessage('nested channel');
      return reply;
    },
    { fromChild: { child: 'hello child' } }
  );
  parent2.terminate();

  // Cleanup.
  const closing = new Worker('./workers/ports');
  const closeEvent = (port: any) =>
    within(
      new Promise<string>((resolve) =>
        port.addEventListener('close', () => resolve('closed'))
      )
    );
  await check(
    'ports: closing a port closes its other end in the worker, after what was sent',
    async () => {
      const { port1, port2 } = new MessageChannel();
      const report = nextMessage(closing);
      closing.postMessage('collect', [port2]);
      port1.postMessage(1);
      port1.postMessage(2);
      port1.close();
      return report;
    },
    { closed: true, got: [1, 2] }
  );
  await check(
    'ports: a port closed in a worker closes the app end',
    async () => {
      const { port1, port2 } = new MessageChannel();
      const closed = closeEvent(port1);
      const said = nextMessage(closing);
      closing.postMessage('close', [port2]);
      await said;
      return closed;
    },
    'closed'
  );
  await check(
    'ports: a port is garbage collected, its other end is closed',
    async () => {
      const report = nextMessage(closing);
      (() => {
        // Nothing keeps port2 in the app: it is not started and nothing refers to it.
        const { port1, port2 } = new MessageChannel();
        void port2;
        closing.postMessage('watch', [port1]);
      })();
      for (let i = 0; i < 40; i++) {
        (globalThis as any).__rnworkersCollectGarbage();
        const settled = await Promise.race([
          report.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 100)),
        ]);
        if (settled) return report;
      }
      return report;
    },
    'peer closed'
  );
  closing.terminate();
  await check(
    'ports: terminating a worker closes the ports it held',
    async () => {
      const doomed = new Worker('./workers/ports');
      const { port1, port2 } = new MessageChannel();
      const closed = closeEvent(port1);
      doomed.postMessage('watch', [port2]);
      // Let the port arrive, then end the worker.
      await new Promise((resolve) => setTimeout(resolve, 300));
      doomed.terminate();
      return closed;
    },
    'closed'
  );
  await check(
    'ports: a port sent to a terminated worker is closed',
    async () => {
      const gone = new Worker('./workers/ports');
      gone.terminate();
      const { port1, port2 } = new MessageChannel();
      const closed = closeEvent(port1);
      gone.postMessage('watch', [port2]);
      return closed;
    },
    'closed'
  );

  await check(
    'ports: a send that cannot be cloned leaves the port with the sender',
    async () => {
      const w = new Worker('./workers/ports');
      await ready(w);
      const { port1, port2 } = new MessageChannel();
      let threw = false;
      try {
        w.postMessage({ command: 'echo', fn() {}, p: port2 }, [port2]);
      } catch {
        threw = true;
      }
      const reply = nextMessage(port1);
      port2.postMessage('mine');
      const got = await reply;
      w.terminate();
      return { threw, got };
    },
    { threw: true, got: 'mine' }
  );
  await check(
    'ports: a port reached by two paths arrives at both',
    async () => {
      const w = new Worker('./workers/ports');
      const { port1, port2 } = new MessageChannel();
      const reply = nextMessage(port1);
      const shared = { p: port2 };
      w.postMessage({ command: 'shared', a: shared, b: shared }, [port2]);
      const got = await reply;
      w.terminate();
      return got;
    },
    'both'
  );
  await check(
    'ports: a flood larger than one batch arrives complete and in order',
    async () => {
      const w = new Worker('./workers/ports');
      const { port1, port2 } = new MessageChannel();
      const report = nextMessage<any>(w);
      w.postMessage('collect', [port2]);
      for (let i = 0; i < 500; i++) port1.postMessage(i);
      port1.close();
      const { got } = await report;
      w.terminate();
      return got.length === 500 && got.every((n: number, i: number) => n === i);
    },
    true
  );

  await check(
    'ports: a message dropped before it is delivered closes the ports it carried',
    async () => {
      const w = new Worker('./workers/ports');
      const { port1, port2 } = new MessageChannel();
      const closed = closeEvent(port1);
      w.postMessage('give back', [port2]);
      // The worker's answer, with the port, queues while the app is busy; the
      // worker is terminated before the answer is delivered, so it never is.
      const until = Date.now() + 400;
      while (Date.now() < until) {
        // busy
      }
      w.terminate();
      return closed;
    },
    'closed'
  );
  await check(
    'ports: a port whose other end already closed is sent to a worker, and arrives closed',
    async () => {
      const w = new Worker('./workers/ports');
      await ready(w);
      const { port1, port2 } = new MessageChannel();
      const report = nextMessage(w);
      port1.close();
      w.postMessage('watch', [port2]);
      const got = await report;
      w.terminate();
      return got;
    },
    'peer closed'
  );
  await check(
    'ports: a port whose other end already closed can be sent over a port',
    async () => {
      const carrier = new MessageChannel();
      const { port1, port2 } = new MessageChannel();
      const arrived = new Promise<any>((resolve) => {
        carrier.port2.onmessage = (event: any) => resolve(event.ports[0]);
      });
      port1.close();
      carrier.port1.postMessage('here', [port2]);
      const received = await arrived;
      const closed = closeEvent(received);
      await closed;
      carrier.port1.close();
      return true;
    },
    true
  );
  await check(
    'ports: ports that carry each other are closed when nothing can deliver them',
    async () => {
      const a = new MessageChannel();
      const b = new MessageChannel();
      const closed = closeEvent(b.port2);
      b.port2.postMessage(0, [a.port1]);
      a.port2.postMessage(0, [b.port1]);
      a.port2.close();
      return closed;
    },
    'closed'
  );
  await check(
    'ports: a pair of listening ports nobody refers to is garbage collected',
    async () => {
      // Keep the ports inside `make`. An async function's frame is saved across
      // each await, so a port reachable from a temporary of this function (a
      // destructured result, an iterator) can stay alive until it returns; a
      // version that did `const [a, b] = listeningPair()` never collected.
      const refs: Record<string, any[]> = {};
      const make = (name: string, listen1: boolean, listen2: boolean) => {
        const { port1, port2 } = new MessageChannel();
        if (listen1) port1.onmessage = () => {};
        if (listen2) port2.onmessage = () => {};
        refs[name] = [
          new (globalThis as any).WeakRef(port1),
          new (globalThis as any).WeakRef(port2),
        ];
      };
      make('none', false, false);
      make('one', true, false);
      make('both', true, true);
      // (Looking at a WeakRef keeps its target alive until the job ends, so it is
      // looked at once, after the collections.)
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (let i = 0; i < 10; i++) {
        (globalThis as any).__rnworkersCollectGarbage();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const out: Record<string, string> = {};
      for (const key of Object.keys(refs)) {
        out[key] = refs[key]!.map((r) => (r.deref() ? 'alive' : 'gone')).join(
          '/'
        );
      }
      return out;
    },
    { none: 'gone/gone', one: 'gone/gone', both: 'gone/gone' }
  );
  await check(
    'ports: a listening port stays alive while the port that can send to it does',
    async () => {
      let sender: any;
      let got!: Promise<unknown>;
      (() => {
        // Only the sending end is kept: the listening end must live on.
        const channel = new MessageChannel();
        got = new Promise((resolve) => {
          channel.port2.onmessage = (event: any) => resolve(event.data);
        });
        sender = channel.port1;
      })();
      await new Promise((resolve) => setTimeout(resolve, 50));
      for (let i = 0; i < 10; i++) {
        (globalThis as any).__rnworkersCollectGarbage();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      sender.postMessage('still here');
      const result = await got;
      sender.close();
      return result;
    },
    'still here'
  );
  await check(
    'ports: data that looks like the library envelope arrives as it was sent',
    async () => {
      const w = new Worker('./workers/ports');
      const report = nextMessage<any>(w);
      w.postMessage({ __rnwp: 1, data: 'user data' });
      const got = await report;
      w.terminate();
      return got;
    },
    { raw: { __rnwp: 1, data: 'user data' } }
  );
  await check(
    'ports: a port that was closed can be sent, and arrives closed',
    async () => {
      const { port1, port2 } = new MessageChannel();
      port2.close();
      const arrived = new Promise<any>((resolve) => {
        const carrier = new MessageChannel();
        carrier.port2.onmessage = (event: any) => {
          carrier.port1.close();
          resolve(event.ports[0]);
        };
        carrier.port1.postMessage('here', [port2]);
      });
      const received = await arrived;
      const closed = new Promise((resolve) =>
        received.addEventListener('close', () => resolve('closed'))
      );
      port1.close();
      return closed;
    },
    'closed'
  );
  await check(
    'ports: a port that was already sent throws at once, whatever the worker state',
    async () => {
      const carrier = new MessageChannel();
      const { port2 } = new MessageChannel();
      carrier.port1.postMessage('x', [port2]);
      let name = '';
      try {
        carrier.port1.postMessage('x', [port2]);
      } catch (error: any) {
        name = error.name;
      }
      carrier.port1.close();
      carrier.port2.close();
      return name;
    },
    'DataCloneError'
  );
  await check(
    'ports: ports inside a Map, a Set and a class instance arrive',
    async () => {
      const w = new Worker('./workers/ports');
      const c1 = new MessageChannel();
      const c2 = new MessageChannel();
      const c3 = new MessageChannel();
      class Holder {
        constructor(public port: unknown) {}
      }
      const replies = Promise.all([
        nextMessage(c1.port1),
        nextMessage(c2.port1),
        nextMessage(c3.port1),
      ]);
      w.postMessage(
        {
          command: 'containers',
          m: new Map([['p', c1.port2]]),
          s: new Set([c2.port2]),
          h: new Holder(c3.port2),
        },
        [c1.port2, c2.port2, c3.port2]
      );
      const got = await replies;
      w.terminate();
      return got;
    },
    ['map', 'set', 'holder']
  );
  await check(
    'ports: a port that is not in the transfer list fails the send',
    async () => {
      const w = new Worker('./workers/ports');
      await ready(w);
      const { port1, port2 } = new MessageChannel();
      let threw = false;
      try {
        w.postMessage({ p: port2 });
      } catch {
        threw = true;
      }
      // Nothing moved: the port still works.
      const reply = nextMessage(port1);
      port2.postMessage('mine');
      const got = await reply;
      w.terminate();
      return { threw, got };
    },
    { threw: true, got: 'mine' }
  );
  await check(
    'ports: a port that is only in the transfer list is still delivered, in event.ports',
    async () => {
      const w = new Worker('./workers/ports');
      const { port1, port2 } = new MessageChannel();
      const reply = nextMessage(port1);
      w.postMessage('echo', [port2]);
      port1.postMessage('hello');
      const got: any = await reply;
      w.terminate();
      return got;
    },
    { echo: 'hello' }
  );
  await check(
    'ports: a handler that throws does not take back the port it was given',
    async () => {
      const w = new Worker('./workers/ports');
      const { port1, port2 } = new MessageChannel();
      const reply = nextMessage(port1);
      let kept: any = null;
      w.onmessage = (event: any) => {
        kept = event.ports[0];
        throw new Error('handler failed on purpose');
      };
      w.postMessage('give back', [port2]);
      // The handler ran, threw, and still has a working port.
      const started = Date.now();
      while (!kept && Date.now() - started < 5000) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      kept.postMessage('still open');
      const got = await reply;
      w.terminate();
      return got;
    },
    'still open'
  );
  await check(
    'ports: a worker message the app cannot rebuild closes the ports it carried',
    async () => {
      const w = new Worker('./workers/ports');
      const { port1, port2 } = new MessageChannel();
      const closed = closeEvent(port1);
      w.postMessage('undecodable', [port2]);
      const got = await closed;
      w.terminate();
      return got;
    },
    'closed'
  );
  await check(
    'ports: a message the receiver cannot rebuild fires messageerror on the port',
    async () => {
      const { port1, port2 } = new MessageChannel();
      const fired = new Promise<string>((resolve) => {
        port1.onmessageerror = () => resolve('messageerror');
        port1.onmessage = () => resolve('message');
      });
      class Unknown extends Uint8Array {}
      try {
        port2.postMessage(new Unknown(2));
      } catch {
        return 'threw at send';
      }
      const got = await fired;
      port1.close();
      return got;
    },
    'messageerror'
  );

  return out;
}
