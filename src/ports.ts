/**
 * `MessageChannel` and `MessagePort` for the host and for every worker.
 *
 * A port is a JavaScript object in the runtime that owns it, and a row in a
 * process-wide native table (`cpp/bindings/WorkerPorts.cpp`). `postMessage` on a
 * port queues the message on its entangled port's row and wakes whichever runtime
 * owns that port, on that runtime's own thread: two workers talk directly, and
 * neither the app's JS thread nor any other runtime is involved.
 *
 * A port that is sent (`worker.postMessage(data, [port])`, `postMessage` in a
 * worker, `port.postMessage(data, [port])`) is an ordinary entry of the transfer
 * list: native ports are one of the types the transferables API
 * (`cpp/public/rn_transferable.h`) lets any library move, and the codec finds
 * them wherever they sit in the data (arrays, objects, Maps, Sets, class
 * instances). This file only creates the objects the codec asks for.
 *
 * Cleanup is native too: closing a port closes its entangled port once what was
 * already queued is delivered; a runtime that goes away closes the ports it
 * owned; a message that is dropped (or could not be decoded, or whose receiver
 * has ended) closes the ports it carried; a port whose object is garbage
 * collected is closed. A port that is started (it has a listener) is kept alive
 * until it is closed, as a browser does; other ports can be collected.
 *
 * This file is the single source of the logic. The host imports it; the worker
 * prelude embeds a build of it (`scripts/gen-prelude.js` writes
 * `cpp/prelude/worker-prelude.js` and `InjectedSources.h`), so keep it free of imports.
 */

/** The native half: host functions installed in every runtime. */
export interface PortsNative {
  create(): number[];
  /** Ties the port's native row to `port`, so collecting `port` closes it. */
  track(port: any, id: number): void;
  start(id: number): void;
  /**
   * Encodes `value` like any postMessage (what the data holds and the transfer
   * list names is the codec's business, ports included) and queues it on port
   * `to`. Throws DataCloneError.
   */
  post(to: number, value: any, transfer: any[]): void;
  close(id: number): void;
}

export interface PortsEnv {
  setTimeout(fn: () => void, ms: number): unknown;
  native: PortsNative;
}

/**
 * The engine hands a native exception to JS as a plain Error ("Exception in
 * HostFunction: ..."), whatever name native gave it: a clone that failed in the
 * codec is a DataCloneError again here.
 */
function asDataCloneError(error: any): any {
  if (
    error &&
    error.name === 'Error' &&
    typeof error.message === 'string' &&
    /Failed to execute 'postMessage'|Could not clone value/.test(error.message)
  ) {
    try {
      error.name = 'DataCloneError';
    } catch {}
  }
  return error;
}

function dataCloneError(message: string): Error {
  const error = new Error(message);
  error.name = 'DataCloneError';
  return error;
}

/**
 * An own property of every port that no clone can copy (the codec rejects
 * functions): a port that is NOT in the transfer list fails the send with a
 * DataCloneError instead of arriving as an object that only looks like a port.
 */
const UNCLONABLE = function unclonable() {};

export function createPorts(env: PortsEnv) {
  const native = env.native;
  const WeakRefCtor = (globalThis as any).WeakRef;
  /** Ports this runtime has an object for. Weak, so an abandoned port can be collected. */
  const local = new Map<number, any>();
  /** Started ports: kept alive until closed, since a listener can still be called. */
  const live = new Set<any>();

  function lookup(id: number): any {
    const entry = local.get(id);
    if (!entry) return undefined;
    if (!WeakRefCtor) return entry;
    const port = entry.deref();
    if (!port) local.delete(id);
    return port;
  }

  function reportLater(error: unknown) {
    env.setTimeout(() => {
      throw error;
    }, 0);
  }

  class MessagePort {
    /** @internal */ _id: number;
    /** @internal */ _peer: number;
    /** @internal */ _started = false;
    /** @internal */ _closed = false;
    /** @internal Sent to another runtime: this object is no longer the port. */
    _sent = false;
    /** @internal */ _unclonable = UNCLONABLE;
    /**
     * @internal The entangled port, while it is an object of this runtime. Each
     * of the pair holds the other, so a listener keeps its sender reachable and
     * an abandoned pair can be collected together.
     */
    _peerObj: any = null;
    /** @internal */ _listeners: Record<string, Array<(event: any) => void>> =
      Object.create(null);
    /** @internal */ _onmessage: ((event: any) => void) | null = null;
    onmessageerror: ((event: any) => void) | null = null;
    onclose: ((event: any) => void) | null = null;

    /** @internal */
    constructor(id: number, peer: number, alive: boolean) {
      this._id = id;
      this._peer = peer;
      if (!alive) {
        this._closed = true;
        return;
      }
      local.set(id, WeakRefCtor ? new WeakRefCtor(this) : this);
      native.track(this, id);
    }

    get onmessage() {
      return this._onmessage;
    }
    set onmessage(handler: ((event: any) => void) | null) {
      this._onmessage = typeof handler === 'function' ? handler : null;
      if (handler) this.start();
    }

    start(): void {
      if (this._started || this._closed) return;
      this._started = true;
      // With the other end in this runtime, it (and what refers to it) keeps
      // this port reachable; otherwise nothing local can say a message won't come.
      if (!this._peerObj) live.add(this);
      native.start(this._id);
    }

    close(): void {
      if (this._closed) return;
      this._release();
      native.close(this._id);
    }

    postMessage(data: any, transferOrOptions?: any): void {
      if (this._closed) return;
      const transfer = transferList(transferOrOptions);
      for (const item of transfer) {
        if (
          item === this ||
          (item instanceof MessagePort && item._id === this._peer)
        ) {
          throw dataCloneError(
            'A MessagePort cannot be transferred through itself or its own entangled port.'
          );
        }
      }
      // The ports in the transfer list move with the message, wherever the data
      // holds them; the native codec detaches them once it has encoded.
      try {
        native.post(this._peer, data, transfer);
      } catch (error) {
        throw asDataCloneError(error);
      }
    }

    addEventListener(type: string, listener: (event: any) => void): void {
      if (typeof listener !== 'function') return;
      const list = this._listeners[type] || (this._listeners[type] = []);
      if (list.indexOf(listener) === -1) list.push(listener);
    }

    removeEventListener(type: string, listener: (event: any) => void): void {
      const list = this._listeners[type];
      if (!list) return;
      const index = list.indexOf(listener);
      if (index !== -1) list.splice(index, 1);
    }

    dispatchEvent(event: any): boolean {
      this._fire(event);
      return true;
    }

    /** @internal */
    _fire(event: any): void {
      const handler = (this as any)['on' + event.type];
      if (typeof handler === 'function') {
        try {
          handler.call(this, event);
        } catch (error) {
          reportLater(error);
        }
      }
      const list = this._listeners[event.type];
      if (list) {
        for (const listener of list.slice()) {
          try {
            listener.call(this, event);
          } catch (error) {
            reportLater(error);
          }
        }
      }
    }

    /** @internal Sent elsewhere: unlike a closed port, it cannot be sent again. */
    _moved(): void {
      this._sent = true;
      this._release();
    }

    /** @internal This object stops being the port: closed, or sent elsewhere. */
    _release(): void {
      this._closed = true;
      live.delete(this);
      if (lookup(this._id) === this) local.delete(this._id);
      const peer = this._peerObj;
      if (peer) {
        // The other end is on its own now.
        this._peerObj = null;
        peer._peerObj = null;
        if (peer._started && !peer._closed) live.add(peer);
      }
    }

    /** @internal The entangled port was closed and its messages are delivered. */
    _closedByPeer(): void {
      if (this._closed) return;
      this._release();
      this._fire({ type: 'close', target: this });
    }
  }
  // Comlink (and others) recognise a port by `constructor.name`, which a
  // minifier would otherwise rewrite.
  Object.defineProperty(MessagePort, 'name', { value: 'MessagePort' });
  // How the native provider tells a port from any other object (see
  // WorkerPorts.cpp): a lookalike without this is not claimed.
  Object.defineProperty(MessagePort.prototype, '__rnwpPort', { value: true });

  class MessageChannel {
    readonly port1: MessagePort;
    readonly port2: MessagePort;
    constructor() {
      const [a, b] = native.create();
      // 0: the runtime is shutting down; the channel is born closed.
      this.port1 = new MessagePort(a!, b!, a !== 0);
      this.port2 = new MessagePort(b!, a!, a !== 0);
      if (a !== 0) {
        this.port1._peerObj = this.port2;
        this.port2._peerObj = this.port1;
      }
    }
  }

  /** The transfer list of a `postMessage(data, transferOrOptions)` call. */
  function transferList(transferOrOptions: any): any[] {
    return Array.isArray(transferOrOptions)
      ? transferOrOptions
      : (transferOrOptions && transferOrOptions.transfer) || [];
  }

  /**
   * The ports among what the codec rebuilt from a message's transfer list (its
   * `transferred` objects: other libraries' too), for the event's `ports`.
   */
  function portsOf(transferred: any): any[] {
    return Array.isArray(transferred)
      ? transferred.filter((item) => item instanceof MessagePort)
      : [];
  }

  /** The message cannot be delivered: the ports it carried are closed. */
  function dispose(transferred: any): void {
    for (const port of Array.isArray(transferred) ? transferred : []) {
      if (port instanceof MessagePort) port.close();
    }
  }

  return {
    MessageChannel,
    MessagePort,
    asDataCloneError,

    /**
     * Native, from the codec: a port in a message arrived here. `alive` is
     * false when it was closed on the way (or taken already: a shared UIWorker
     * decodes a message once per connection, and only the first handle gets the
     * port).
     */
    revive(id: number, peer: number, alive: boolean): any {
      const port = new MessagePort(id, peer, alive);
      if (!alive) {
        // The close is reported once the port is in hand.
        env.setTimeout(() => port._fire({ type: 'close', target: port }), 0);
      }
      return port;
    },

    portsOf,
    dispose,

    /** Throws what `postMessage` would for a port in this transfer list. */
    validate(transfer: any): void {
      if (!Array.isArray(transfer)) return;
      for (const item of transfer) {
        // A port that was closed can be sent (it arrives closed); one that was
        // already sent away cannot.
        if (
          item instanceof MessagePort &&
          (item._sent || (!item._closed && lookup(item._id) !== item))
        ) {
          throw dataCloneError(
            'A MessagePort in the transfer list has already been transferred.'
          );
        }
      }
    },

    /** The ports in a transfer list that will never be sent are closed. */
    discard(transfer: any): void {
      if (!Array.isArray(transfer)) return;
      for (const item of transfer) {
        if (item instanceof MessagePort) item.close();
      }
    },

    /** Native: a message arrived on port `id` that this runtime cannot rebuild. */
    messageError(id: number, transferred?: any): void {
      dispose(transferred);
      const port = lookup(id);
      if (port && !port._closed) {
        port._fire({ type: 'messageerror', data: null, target: port });
      }
    },

    /** Native: a message was taken off the queue of port `id` and decoded. */
    deliver(id: number, data: any, transferred?: any): void {
      const port = lookup(id);
      if (!port || port._closed) {
        // Nobody to give it to: what it carried is closed, not left open.
        dispose(transferred);
        return;
      }
      port._fire({
        type: 'message',
        data,
        ports: portsOf(transferred),
        origin: '',
        lastEventId: '',
        source: null,
        target: port,
      });
    },

    /** Native: the entangled port of `id` was closed, or `id` itself was collected. */
    closed(id: number): void {
      const port = lookup(id);
      if (port) port._closedByPeer();
      else local.delete(id);
    },
  };
}
