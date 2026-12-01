import * as Comlink from 'comlink';
import { Worker } from '@ammarahmed/react-native-workers';
import type { Api } from './workers/comlinkapi';

type Result = { name: string; pass: boolean; detail: string };

const within = <T>(promise: Promise<T>, ms = 15000) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error('timed out')), ms)
    ),
  ]);

/**
 * Comlink (the unmodified package) running over this library's Worker.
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

  const worker = new Worker('./workers/comlinkapi');
  const remote: any = Comlink.wrap<Api>(worker as any);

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
      return 'did not throw';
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
      return 'did not throw';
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
      const copy: any = Comlink.wrap<Api>(worker as any);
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

  return out;
}
