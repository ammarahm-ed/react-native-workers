import { describe, expect, it } from '@jest/globals';
import { createPorts } from '../ports';

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

const dataCloneError = (message: string) => {
  const error = new Error(message);
  error.name = 'DataCloneError';
  return error;
};

interface Payload {
  id: number;
  peer: number;
  generation: number;
}

/** What the native codec produces: the data with a token for each port, and the payloads. */
interface Msg {
  data: any;
  payloads: Payload[];
  transferred: number[];
}

interface Row {
  peer: number;
  owner: number;
  generation: number;
  started: boolean;
  peerClosed: boolean;
  queued: boolean;
  queue: Msg[];
}

const isPort = (value: any) => value && value.__rnwpPort === true;

/**
 * The native port router (cpp/bindings/WorkerPorts.cpp) and the codec's handling
 * of transferables, in JavaScript: one table of ports, each owned by one runtime
 * (0 while a message carries it), woken on that runtime's own "thread" (a timer
 * here). It follows the same rules; the real one is exercised end to end by the
 * desktop e2e tests.
 */
class Router {
  rows = new Map<number, Row>();
  runtimes = new Map<number, Runtime>();
  private nextPort = 1;
  private nextRuntime = 1;
  private nextGeneration = 1;

  runtime(): Runtime {
    const id = this.nextRuntime++;
    const runtime = new Runtime(this, id);
    this.runtimes.set(id, runtime);
    return runtime;
  }

  create(owner: number): [number, number] {
    const a = this.nextPort++;
    const b = this.nextPort++;
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      this.rows.set(x, {
        peer: y,
        owner,
        generation: this.nextGeneration++,
        started: false,
        peerClosed: false,
        queued: false,
        queue: [],
      });
    }
    return [a, b];
  }

  schedule(rid: number, fn: () => void) {
    setTimeout(() => {
      if (this.runtimes.has(rid)) fn();
    }, 0);
  }

  wake(row: Row, id: number) {
    if (row.owner && row.started)
      this.schedule(row.owner, () => this.drain(id, row.owner));
  }

  drain(id: number, rid: number) {
    for (;;) {
      const row = this.rows.get(id);
      const runtime = this.runtimes.get(rid);
      if (!row || !runtime || row.owner !== rid || !row.started) return;
      const msg = row.queue.shift();
      if (!msg) {
        if (row.peerClosed) {
          this.rows.delete(id);
          runtime.api.closed(id);
        }
        return;
      }
      for (const p of msg.payloads) {
        const carried = this.rows.get(p.id);
        if (carried) carried.queued = false;
      }
      let data: any;
      const transferred: any[] = [];
      try {
        data = runtime.decode(msg, transferred);
      } catch {
        runtime.api.messageError(id, transferred);
        this.free(msg);
        continue;
      }
      runtime.api.deliver(id, data, transferred);
      this.free(msg);
    }
  }

  /** `post` of the native router. */
  post(to: number, msg: Msg) {
    const target = this.rows.get(to);
    if (!target) return this.free(msg);
    for (const p of msg.payloads) {
      const row = this.rows.get(p.id);
      if (row) row.queued = true;
    }
    target.queue.push(msg);
    this.wake(target, to);
  }

  /** The destructor of a message's payloads: a port nobody took over is closed. */
  free(msg: Msg) {
    for (const p of msg.payloads) {
      const row = this.rows.get(p.id);
      if (row && row.owner === 0 && row.generation === p.generation)
        this.close(p.id);
    }
  }

  close(id: number) {
    const row = this.rows.get(id);
    if (!row) return;
    this.rows.delete(id);
    const peer = this.rows.get(row.peer);
    const queue = row.queue;
    if (peer) {
      peer.peerClosed = true;
      if (peer.queue.length) {
        if (peer.owner === 0 && peer.queued) this.sweep();
        else this.wake(peer, row.peer);
      } else {
        this.rows.delete(row.peer);
        if (peer.owner) {
          const owner = this.runtimes.get(peer.owner);
          if (owner)
            this.schedule(peer.owner, () => owner.api.closed(row.peer));
        }
      }
    }
    for (const msg of queue) this.free(msg);
  }

  /** Carried ports whose carrier can never be delivered are closed. */
  sweep() {
    const reachable = new Set<number>();
    const stack: number[] = [];
    for (const [id, row] of this.rows)
      if (row.owner !== 0 || !row.queued) stack.push(id);
    while (stack.length) {
      const row = this.rows.get(stack.pop()!);
      if (!row) continue;
      for (const msg of row.queue)
        for (const p of msg.payloads)
          if (!reachable.has(p.id)) (reachable.add(p.id), stack.push(p.id));
    }
    for (const [id, row] of Array.from(this.rows)) {
      if (row.owner === 0 && row.queued && !reachable.has(id)) this.close(id);
    }
  }

  closeRuntime(rid: number) {
    this.runtimes.delete(rid);
    for (const [id, row] of Array.from(this.rows)) {
      if (row.owner === rid) this.close(id);
    }
  }

  /** The garbage collector reached the object that was the port's `generation`. */
  collect(id: number, rid: number, generation: number) {
    const row = this.rows.get(id);
    if (!row || row.owner !== rid || row.generation !== generation) return;
    this.close(id);
    const owner = this.runtimes.get(rid);
    if (owner) this.schedule(rid, () => owner.api.closed(id));
  }
}

class Runtime {
  /** Objects tracked for GC: port id -> generation at tracking time. */
  tracked = new Map<number, number>();
  inbox: Array<{ data: any; ports: any[] }> = [];
  api: ReturnType<typeof createPorts>;

  constructor(
    private router: Router,
    readonly id: number
  ) {
    const rows = router.rows;
    this.api = createPorts({
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      native: {
        create: () => router.create(id),
        track: (_port, portId) => {
          const row = rows.get(portId);
          if (row && row.owner === id) this.tracked.set(portId, row.generation);
        },
        start: (portId) => {
          const row = rows.get(portId);
          if (!row || row.owner !== id) return;
          row.started = true;
          router.wake(row, portId);
        },
        post: (to, value, transfer) =>
          router.post(to, this.encode(value, transfer)),
        close: (portId) => {
          const row = rows.get(portId);
          if (row && row.owner === id) router.close(portId);
        },
      },
    });
  }

  /**
   * Sent already. A port that was closed is not detached: it can be sent, and
   * arrives closed. A port whose row is gone because its peer closed
   * (and whose object has not been told yet) is NOT detached: it can still be
   * sent, and arrives closed.
   */
  private detached(port: any) {
    const row = this.router.rows.get(port._id);
    const generation = this.tracked.get(port._id);
    if (port._sent) return true;
    if (port._closed) return false;
    return (
      generation === undefined ||
      (!!row && (row.owner !== this.id || row.generation !== generation))
    );
  }

  /**
   * The codec's `encode(data, transfer)`: the transfer list is checked before
   * anything is encoded, ports are found wherever they sit in the data (Maps,
   * Sets, class instances included), and the sources are detached last.
   */
  encode(data: any, transfer: any[] = []): Msg {
    const claimed = new Map<any, number>();
    const payloads: Payload[] = [];
    const transferred: number[] = [];
    for (const item of transfer) {
      if (!isPort(item)) throw dataCloneError('not a transferable object');
      if (this.detached(item)) {
        throw dataCloneError('the port has already been transferred or closed');
      }
      if (claimed.has(item)) throw dataCloneError('a port appears twice');
      payloads.push({
        id: item._closed ? 0 : item._id,
        peer: item._peer,
        generation: item._closed ? 0 : this.tracked.get(item._id)!,
      });
      claimed.set(item, payloads.length - 1);
      transferred.push(payloads.length - 1);
    }
    const seen = new Map<any, any>();
    const walk = (value: any): any => {
      if (typeof value === 'function')
        throw dataCloneError('a function cannot be cloned');
      if (value === null || typeof value !== 'object') return value;
      if (claimed.has(value)) return { __tok: claimed.get(value) };
      if (seen.has(value)) return seen.get(value);
      if (ArrayBuffer.isView(value))
        return new (value.constructor as any)(value as any);
      if (value instanceof Map) {
        const copy = new Map();
        seen.set(value, copy);
        for (const [k, v] of value) copy.set(walk(k), walk(v));
        return copy;
      }
      if (value instanceof Set) {
        const copy = new Set();
        seen.set(value, copy);
        for (const v of value) copy.add(walk(v));
        return copy;
      }
      const copy: any = Array.isArray(value) ? [] : {};
      seen.set(value, copy);
      for (const key of Object.keys(value)) copy[key] = walk(value[key]);
      return copy;
    };
    const out = walk(data);
    // The whole message encoded: the sources are detached now.
    for (const port of claimed.keys()) {
      if (port._closed) continue;
      const row = this.router.rows.get(port._id);
      if (row) {
        row.owner = 0;
        row.started = false;
        row.queued = false;
      }
      port._moved();
    }
    return { data: out, payloads, transferred };
  }

  /** The codec's `decode`: ports are rebuilt first and in order, then the data. */
  decode(msg: Msg, transferred: any[] = []): any {
    const revived: any[] = [];
    const get = (index: number) => {
      if (!revived[index]) {
        const p = msg.payloads[index]!;
        const row = this.router.rows.get(p.id);
        const alive =
          !!row && row.owner === 0 && row.generation === p.generation;
        if (alive) {
          Object.assign(row!, {
            owner: this.id,
            started: false,
            queued: false,
            generation: this.router['nextGeneration']++,
          });
        }
        revived[index] = this.api.revive(p.id, p.peer, alive);
        if (alive) this.tracked.set(p.id, row!.generation);
      }
      return revived[index];
    };
    for (const index of msg.transferred) transferred.push(get(index));
    const seen = new Map<any, any>();
    const walk = (value: any): any => {
      if (value === null || typeof value !== 'object') return value;
      if (typeof value.__tok === 'number') return get(value.__tok);
      if (seen.has(value)) return seen.get(value);
      if (ArrayBuffer.isView(value))
        return new (value.constructor as any)(value as any);
      if (value instanceof Map) {
        const copy = new Map();
        seen.set(value, copy);
        for (const [k, v] of value) copy.set(walk(k), walk(v));
        return copy;
      }
      if (value instanceof Set) {
        const copy = new Set();
        seen.set(value, copy);
        for (const v of value) copy.add(walk(v));
        return copy;
      }
      const copy: any = Array.isArray(value) ? [] : {};
      seen.set(value, copy);
      for (const key of Object.keys(value)) copy[key] = walk(value[key]);
      return copy;
    };
    return walk(msg.data);
  }

  /** What `self` or the Worker object received over the worker channel. */
  receive(msg: Msg) {
    const transferred: any[] = [];
    try {
      const data = this.decode(msg, transferred);
      this.inbox.push({ data, ports: this.api.portsOf(transferred) });
    } catch {
      this.api.dispose(transferred);
    }
    this.router.free(msg);
  }

  /** `postMessage(data, transfer)` on a Worker or `self`, as the integrations do it. */
  send(to: Runtime, data: any, transfer: any[] = []) {
    const msg = this.encode(data, transfer);
    setTimeout(
      () => (to.runtimeAlive() ? to.receive(msg) : this.router.free(msg)),
      0
    );
  }

  runtimeAlive() {
    return this.router.runtimes.has(this.id);
  }
}

const listen = (port: any) => {
  const seen: any[] = [];
  port.onmessage = (event: any) => seen.push(event.data);
  return seen;
};

describe('MessageChannel in one runtime', () => {
  it('delivers in order, cloned, once started', async () => {
    const { api } = new Router().runtime();
    const { port1, port2 } = new api.MessageChannel();
    const original = { n: 1, nested: [1, 2] };
    port1.postMessage(original);
    port1.postMessage('second');
    await tick();
    const seen: any[] = [];
    port2.onmessage = (event: any) => seen.push(event.data);
    await tick();
    expect(seen).toEqual([{ n: 1, nested: [1, 2] }, 'second']);
    expect(seen[0]).not.toBe(original);
  });

  it('starts with start() and takes addEventListener', async () => {
    const { api } = new Router().runtime();
    const { port1, port2 } = new api.MessageChannel();
    const seen: any[] = [];
    const listener = (event: any) => seen.push(event.data);
    port2.addEventListener('message', listener);
    port1.postMessage(1);
    await tick();
    expect(seen).toEqual([]); // addEventListener alone does not start a port
    port2.start();
    await tick();
    expect(seen).toEqual([1]);
    port2.removeEventListener('message', listener);
    port1.postMessage(2);
    await tick();
    expect(seen).toEqual([1]);
  });

  it('is recognised by its constructor name', () => {
    const { api } = new Router().runtime();
    expect(new api.MessageChannel().port1.constructor.name).toBe('MessagePort');
  });

  it('close() stops both ends, after what was already sent is delivered', async () => {
    const { api } = new Router().runtime();
    const { port1, port2 } = new api.MessageChannel();
    const seen = listen(port2);
    let closed = 0;
    port2.addEventListener('close', () => closed++);
    port1.postMessage('before close');
    port1.close();
    port1.postMessage('after close');
    port2.postMessage('from the closed peer');
    await tick();
    expect(seen).toEqual(['before close']);
    expect(closed).toBe(1);
  });

  it('moves a port sent through another port, and it keeps working', async () => {
    const { api } = new Router().runtime();
    const a = new api.MessageChannel();
    const b = new api.MessageChannel();
    const got: any[] = [];
    b.port2.onmessage = (event: any) => got.push(event);
    b.port1.postMessage({ nested: { port: a.port2 } }, [a.port2]);
    await tick();
    expect(got).toHaveLength(1);
    const moved = got[0].data.nested.port;
    expect(moved.constructor.name).toBe('MessagePort');
    expect(moved).not.toBe(a.port2);
    expect(got[0].ports).toEqual([moved]);
    const seen = listen(moved);
    a.port1.postMessage('through the moved port');
    await tick();
    expect(seen).toEqual(['through the moved port']);
    // The old object is no longer the port.
    a.port2.postMessage('ignored');
    expect(() => b.port1.postMessage('x', [a.port2])).toThrow(/transferred/);
  });

  it('refuses a port that was sent, listed twice or sent through itself', () => {
    const { api } = new Router().runtime();
    const a = new api.MessageChannel();
    const b = new api.MessageChannel();
    expect(() => a.port1.postMessage('x', [a.port1])).toThrow(/transferred/);
    expect(() => a.port1.postMessage('x', [a.port2])).toThrow(/transferred/);
    expect(() => b.port1.postMessage('x', [a.port1, a.port1])).toThrow(/twice/);
  });

  it('sends a port that was closed: it arrives closed, and is not detached', async () => {
    const { api } = new Router().runtime();
    const a = new api.MessageChannel();
    const b = new api.MessageChannel();
    a.port2.close();
    const got: any[] = [];
    b.port2.onmessage = (event: any) => got.push(event.ports[0]);
    b.port1.postMessage('x', [a.port2]);
    // Still closed here, and can go again; neither is an error.
    b.port1.postMessage('y', [a.port2]);
    await tick();
    expect(got.length).toBe(2);
    const closed = got[0];
    expect(closed._closed).toBe(true);
    expect(() => closed.postMessage('ignored')).not.toThrow();
  });
});

describe('ports between the host and a worker', () => {
  it('a port sent to the other side talks back to the one that stayed', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    host.send(worker, { hello: 'worker', port: port2 }, [port2]);
    await tick();

    expect(worker.inbox).toHaveLength(1);
    const { data, ports } = worker.inbox[0]!;
    expect(data.hello).toBe('worker');
    expect(data.port).toBe(ports[0]);
    expect(data.port.constructor.name).toBe('MessagePort');

    const atWorker = listen(data.port);
    const atHost = listen(port1);
    port1.postMessage({ from: 'host', buf: new Uint8Array([1, 2]) });
    data.port.postMessage({ from: 'worker' });
    await tick(20);

    expect(atWorker).toHaveLength(1);
    expect(atWorker[0].from).toBe('host');
    expect(Array.from(atWorker[0].buf)).toEqual([1, 2]);
    expect(atHost).toEqual([{ from: 'worker' }]);
  });

  it('keeps messages posted before the port arrived, in order', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    port1.postMessage('one');
    port1.postMessage('two');
    host.send(worker, 'port', [port2]);
    port1.postMessage('three');
    await tick(20);
    const received = listen(worker.inbox[0]!.ports[0]);
    await tick(20);
    expect(received).toEqual(['one', 'two', 'three']);
  });

  it('delivers a port that is the whole message, and an array of ports', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const a = new host.api.MessageChannel();
    const b = new host.api.MessageChannel();
    const c = new host.api.MessageChannel();
    host.send(worker, a.port2, [a.port2]);
    host.send(worker, [b.port2, { deep: [c.port2] }], [b.port2, c.port2]);
    await tick(20);
    expect(worker.inbox[0]!.data).toBe(worker.inbox[0]!.ports[0]);
    const second = worker.inbox[1]!;
    expect(second.data[0]).toBe(second.ports[0]);
    expect(second.data[1].deep[0]).toBe(second.ports[1]);
  });

  it('a port can come back', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    host.send(worker, 'go', [port2]);
    await tick(20);
    worker.send(host, 'back', [worker.inbox[0]!.ports[0]]);
    await tick(20);
    const seen = listen(host.inbox[0]!.ports[0]);
    port1.postMessage('welcome back');
    await tick(20);
    expect(seen).toEqual(['welcome back']);
  });

  it('rejects a transfer of a port that was already given away', () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port2 } = new host.api.MessageChannel();
    host.send(worker, 'x', [port2]);
    expect(() => host.send(worker, 'y', [port2])).toThrow(/transferred/);
  });
});

describe('ports between workers', () => {
  it('two workers each given one end talk to each other directly', async () => {
    const router = new Router();
    const host = router.runtime();
    const a = router.runtime();
    const b = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    host.send(a, 'a', [port1]);
    host.send(b, 'b', [port2]);
    await tick(20);
    const atA = a.inbox[0]!.ports[0];
    const atB = b.inbox[0]!.ports[0];
    const seenA = listen(atA);
    const seenB = listen(atB);
    atA.postMessage('a to b');
    atB.postMessage('b to a');
    await tick(20);
    expect(seenB).toEqual(['a to b']);
    expect(seenA).toEqual(['b to a']);
  });

  it('a port sent over a port reaches the worker at the other end', async () => {
    const router = new Router();
    const host = router.runtime();
    const a = router.runtime();
    const b = router.runtime();
    const link = new host.api.MessageChannel();
    host.send(a, 'link', [link.port1]);
    host.send(b, 'link', [link.port2]);
    await tick(20);
    const atA = a.inbox[0]!.ports[0];
    const atB = b.inbox[0]!.ports[0];
    const gotAtB: any[] = [];
    atB.onmessage = (event: any) => gotAtB.push(event);

    // A makes a channel and sends one end to B, through the link.
    const mine = new a.api.MessageChannel();
    const seenAtA = listen(mine.port1);
    atA.postMessage({ hello: 'b' }, [mine.port2]);
    await tick(20);
    expect(gotAtB).toHaveLength(1);
    const received = gotAtB[0].ports[0];
    const seenAtB = listen(received);
    received.postMessage('b says hi');
    mine.port1.postMessage('a says hi');
    await tick(20);
    expect(seenAtA).toEqual(['b says hi']);
    expect(seenAtB).toEqual(['a says hi']);
  });
});

describe('cleanup', () => {
  it('closing one end closes the other across runtimes', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    host.send(worker, 'x', [port2]);
    await tick(20);
    const atWorker = worker.inbox[0]!.ports[0];
    const seen = listen(atWorker);
    let closed = 0;
    atWorker.addEventListener('close', () => closed++);
    port1.close();
    await tick(20);
    atWorker.postMessage('ignored');
    expect(closed).toBe(1);
    expect(seen).toEqual([]);
    expect(router.rows.size).toBe(0);
  });

  it('a worker going away closes its ports and tells their peers', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    host.send(worker, 'x', [port2]);
    await tick(20);
    let closed = 0;
    port1.addEventListener('close', () => closed++);
    router.closeRuntime(worker.id);
    await tick(20);
    expect(closed).toBe(1);
    port1.postMessage('into the void'); // closed: ignored, no throw
    expect(router.rows.size).toBe(0);
  });

  it('a port sent to a worker that is gone is closed, and so is its peer', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    let closed = 0;
    port1.addEventListener('close', () => closed++);
    router.closeRuntime(worker.id);
    host.send(worker, 'x', [port2]);
    await tick(20);
    expect(closed).toBe(1);
    expect(router.rows.size).toBe(0);
  });

  it('a worker going away while a port is in flight to it closes the port', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    let closed = 0;
    port1.addEventListener('close', () => closed++);
    host.send(worker, 'x', [port2]); // in flight
    router.closeRuntime(worker.id);
    await tick(20);
    expect(closed).toBe(1);
    expect(router.rows.size).toBe(0);
  });

  it('messages queued for a port that is closed are not lost to its peer', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    host.send(worker, 'x', [port2]);
    await tick(20);
    const seen = listen(worker.inbox[0]!.ports[0]);
    port1.postMessage('last words');
    port1.close();
    await tick(20);
    expect(seen).toEqual(['last words']);
  });

  it('a port whose object was collected closes its peer; a stale finalizer does not', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    let closed = 0;
    port1.addEventListener('close', () => closed++);
    const [, staleGeneration] = [0, host.tracked.get(port2._id)!];
    host.send(worker, 'x', [port2]);
    await tick(20);
    // The object port2 was collected after the port moved: nothing happens.
    router.collect(port2._id, host.id, staleGeneration);
    await tick(20);
    expect(closed).toBe(0);
    // The object it became in the worker is collected: the peer is told.
    const moved = worker.inbox[0]!.ports[0];
    router.collect(moved._id, worker.id, worker.tracked.get(moved._id)!);
    await tick(20);
    expect(closed).toBe(1);
    expect(router.rows.size).toBe(0);
  });

  it('a send that fails to clone changes nothing: the port stays with its sender', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const a = new host.api.MessageChannel();
    const b = new host.api.MessageChannel();
    const seen = listen(a.port2);
    // Through a port, and over the worker channel.
    expect(() =>
      b.port1.postMessage({ fn() {}, port: a.port2 }, [a.port2])
    ).toThrow();
    expect(() =>
      host.send(worker, { fn() {}, port: a.port2 }, [a.port2])
    ).toThrow();
    expect(router.rows.get(a.port2._id)!.owner).toBe(host.id);
    // The link between the pair is untouched too.
    expect(a.port1._peerObj).toBe(a.port2);
    a.port1.postMessage('still mine');
    await tick(20);
    expect(seen).toEqual(['still mine']);
  });

  it('a port delivered to several handles of one runtime is taken once', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    const msg = host.encode({ p: port2 }, [port2]);
    // A shared worker decodes one message once per connection.
    const firstPorts: any[] = [];
    const first = worker.decode(msg, firstPorts);
    const secondPorts: any[] = [];
    const second = worker.decode(msg, secondPorts);
    expect(second.p).toBeDefined();
    expect(first.p._closed).toBe(false);
    expect(second.p._closed).toBe(true);
    expect(firstPorts[0]).toBe(first.p);
    expect(secondPorts[0]).toBe(second.p);
    router.free(msg);
    const seen = listen(first.p);
    port1.postMessage('hi');
    await tick(20);
    expect(seen).toEqual(['hi']);
  });

  it('a worker-channel message that is dropped closes the ports it carried', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    let closed = 0;
    port1.addEventListener('close', () => closed++);
    const msg = host.encode({ p: port2 }, [port2]);
    expect(router.rows.get(port2._id)!.owner).toBe(0);
    router.free(msg); // nobody was listening, or the target is gone
    await tick(20);
    expect(closed).toBe(1);
    expect(worker.inbox).toEqual([]);
  });

  it('a stale payload cannot close a port that has moved on', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    let closed = 0;
    port1.addEventListener('close', () => closed++);
    const first = host.encode('a', [port2]);
    const arrived: any[] = [];
    worker.decode(first, arrived);
    const moved = arrived[0];
    // The worker sends it on; the first message is freed only now.
    const second = worker.encode('b', [moved]);
    router.free(first);
    await tick(20);
    expect(closed).toBe(0);
    router.free(second);
    await tick(20);
    expect(closed).toBe(1);
  });

  it('ports that carry each other are closed once nothing can deliver them', async () => {
    const router = new Router();
    const host = router.runtime();
    const a = new host.api.MessageChannel();
    const b = new host.api.MessageChannel();
    let bClosed = 0;
    b.port2.addEventListener('close', () => bClosed++);
    b.port2.postMessage(0, [a.port1]);
    a.port2.postMessage(0, [b.port1]);
    a.port2.close();
    await tick(30);
    expect(bClosed).toBe(1);
  });

  it('a port whose other end closed can still be transferred, and arrives closed', async () => {
    const router = new Router();
    const host = router.runtime();
    const other = new host.api.MessageChannel();
    const { port1, port2 } = new host.api.MessageChannel();
    const seen: any[] = [];
    other.port2.onmessage = (event: any) => seen.push(event.ports[0]);
    port1.close();
    other.port1.postMessage('here', [port2]);
    await tick(30);
    expect(seen.length).toBe(1);
    expect(seen[0]._closed).toBe(true);
  });

  it('a pair of started ports nobody refers to can be collected; one end kept alive keeps both', () => {
    const router = new Router();
    const host = router.runtime();
    const channel = new host.api.MessageChannel();
    channel.port1.onmessage = () => {};
    // The pair holds each other, and nothing global holds either.
    expect(channel.port1._peerObj).toBe(channel.port2);
    expect(channel.port2._peerObj).toBe(channel.port1);
    // Sending one end away leaves the other on its own.
    const other = new host.api.MessageChannel();
    channel.port2.postMessage('x', [other.port1]);
    other.port2.postMessage('y', [channel.port1]);
    expect(channel.port1._peerObj).toBeNull();
  });

  it('a message that cannot be rebuilt fires messageerror on the port', () => {
    const router = new Router();
    const host = router.runtime();
    const { port1 } = new host.api.MessageChannel();
    let fired = 0;
    port1.onmessageerror = () => fired++;
    port1.start();
    host.api.messageError(port1._id);
    expect(fired).toBe(1);
  });

  it('what was rebuilt of a message that cannot be delivered is closed', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    let closed = 0;
    port1.addEventListener('close', () => closed++);
    const msg = host.encode('x', [port2]);
    const arrived: any[] = [];
    worker.decode(msg, arrived); // the port arrived ...
    worker.api.messageError(0, arrived); // ... and the rest of the message could not be
    router.free(msg);
    await tick(20);
    expect(closed).toBe(1);
  });

  it('data that looks like the old envelope arrives as it was', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    host.send(worker, { __rnwp: 1, data: 'user data', ports: [] });
    await tick(20);
    expect(worker.inbox[0]!.data).toEqual({
      __rnwp: 1,
      data: 'user data',
      ports: [],
    });
    expect(worker.inbox[0]!.ports).toEqual([]);
  });

  it('finds a port wherever it sits: in a Map, a Set, a class instance, behind a shared container', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const a = new host.api.MessageChannel();
    const b = new host.api.MessageChannel();
    const c = new host.api.MessageChannel();
    class Holder {
      constructor(public port: any) {}
    }
    const shared = { p: a.port2 };
    host.send(
      worker,
      {
        m: new Map([['k', a.port2 === b.port2 ? null : b.port2]]),
        s: new Set([c.port2]),
        h: new Holder(a.port2),
        x: shared,
        y: shared,
      },
      [a.port2, b.port2, c.port2]
    );
    await tick(20);
    const { data, ports } = worker.inbox[0]!;
    expect(ports).toHaveLength(3);
    expect(data.m.get('k')).toBe(ports[1]);
    expect(Array.from(data.s)[0]).toBe(ports[2]);
    expect(data.h.port).toBe(ports[0]);
    // One port at several paths is one object, not two.
    expect(data.x.p).toBe(ports[0]);
    expect(data.y.p).toBe(ports[0]);
    expect(data.x).toBe(data.y);
  });

  it('lists a port that is not in the data among the ports of the message', async () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port1, port2 } = new host.api.MessageChannel();
    host.send(worker, 'no port in here', [port2]);
    await tick(20);
    expect(worker.inbox[0]!.data).toBe('no port in here');
    expect(worker.inbox[0]!.ports).toHaveLength(1);
    const seen = listen(worker.inbox[0]!.ports[0]);
    port1.postMessage('hi');
    await tick(20);
    expect(seen).toEqual(['hi']);
  });

  it('a port that is not in the transfer list cannot be cloned', () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const { port2 } = new host.api.MessageChannel();
    expect(() => host.send(worker, { p: port2 })).toThrow(/function/);
    expect(router.rows.get(port2._id)!.owner).toBe(host.id);
  });

  it('refuses an object that nothing can transfer, and a lookalike port', () => {
    const router = new Router();
    const host = router.runtime();
    const worker = router.runtime();
    const lookalike = { postMessage() {}, start() {}, close() {} };
    expect(() => host.send(worker, 'x', [lookalike])).toThrow(
      /not a transferable/
    );
  });
});

describe('the worker prelude', () => {
  it('embeds the current src/ports.ts', () => {
    const fs = require('fs');
    const path = require('path');
    const { generate, dir } = require('../../scripts/gen-prelude');
    // Run `node scripts/gen-prelude.js` after editing src/ports.ts or cpp/prelude/.
    for (const [name, text] of Object.entries(generate())) {
      expect(fs.readFileSync(path.join(dir, name as string), 'utf8')).toBe(
        text
      );
    }
  });
});

describe('the transferables header', () => {
  it('is the one the example library vendors', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..', '..');
    // A library copies this header; the copy in the example stands for that.
    expect(
      fs.readFileSync(
        path.join(
          root,
          'example-modules/fake-transferables/cpp/rn_transferable.h'
        ),
        'utf8'
      )
    ).toBe(
      fs.readFileSync(path.join(root, 'cpp/public/rn_transferable.h'), 'utf8')
    );
  });
});
