import * as Comlink from 'comlink';

class Counter {
  n: number;
  constructor(start: number) {
    this.n = start;
  }
  inc() {
    return ++this.n;
  }
}

const api = {
  add: (a: number, b: number) => a + b,
  later: (ms: number) =>
    new Promise<string>((resolve) => setTimeout(() => resolve('done'), ms)),
  nested: { deep: { value: 42, fn: (x: number) => x * 2 } },
  prop: 'initial',
  boom: () => {
    throw new TypeError('kaboom');
  },
  rejects: () => Promise.reject(new RangeError('nope')),
  sum: (buf: ArrayBuffer) => new Uint8Array(buf).reduce((a, b) => a + b, 0),
  makeBuf: () => {
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    return Comlink.transfer(buffer, [buffer]);
  },
  data: () => ({ d: new Date(0), m: new Map([[1, 2]]), s: new Set([1]) }),
  callMe: async (callback: (x: number) => number) => (await callback(20)) + 1,
  Counter,
  makeCounter: () => Comlink.proxy(new Counter(5)),
  // The worker calling back into an object the app exposed on a port.
  callHost: async (port: MessagePort) => {
    const host = Comlink.wrap<{ double(x: number): number }>(port);
    const result = await host.double(21);
    host[Comlink.releaseProxy]();
    return result;
  },
};

export type Api = typeof api;
Comlink.expose(api);
