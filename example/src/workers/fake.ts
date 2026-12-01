export {}; // module scope, so `self` below does not collide with other workers

declare const self: any;
declare const Worker: any;

// Uses the fake native library (example-desktop/fake-transferables), a stand-in
// for a third-party JSI library. It installs its types into this runtime; the
// worker library knows nothing about it.
const g: any = globalThis;
const fake =
  (typeof g.__turboModuleProxy === 'function' &&
    g.__turboModuleProxy('RNFakeTransferables')) ||
  g.nativeModuleProxy.RNFakeTransferables;
fake.install();

// A worker that cannot take a message for a while.
const BUSY = `const t = Date.now(); while (Date.now() - t < 1500) {}`;

self.onmessage = (event: { data: any; ports: any[] }) => {
  const data = event.data;
  const [port] = event.ports;
  const command = typeof data === 'string' ? data : data.command;

  if (command === 'send') {
    // Moves a native object to whoever is at the other end of the port.
    const h = fake.makeHandle(data.value);
    port.postMessage({ h, tag: 'moved' }, [h]);
    self.postMessage({
      sent: true,
      detached: fake.isDetached(h),
      readAfter: fake.read(h),
    });
  } else if (command === 'receive') {
    port.onmessage = (message: { data: any }) =>
      self.postMessage({
        value: fake.read(message.data.h),
        detached: fake.isDetached(message.data.h),
        tag: message.data.tag,
      });
  } else if (command === 'send into a closed port') {
    // The other end is gone: the message is dropped, and must free what it carried.
    // (Closed a moment ago, and this end has not been told yet, so the send is
    // still accepted.)
    const { port1, port2 } = new MessageChannel();
    port2.close();
    const base = fake.counts().alive;
    const h = fake.makeHandle(1);
    const during = fake.counts().alive;
    port1.postMessage({ h }, [h]);
    self.postMessage({
      made: during - base,
      kept: fake.counts().alive - base,
      detached: fake.isDetached(h),
    });
  } else if (command === 'send to a worker that dies') {
    // The child is busy, so the message waits in its queue; it is terminated, and
    // its queue is destroyed unread.
    const base = fake.counts().alive;
    const child = new Worker({ inline: BUSY, sourceUrl: 'worker://fake-busy' });
    const h = fake.makeHandle(2);
    child.postMessage({ h }, [h]);
    child.terminate();
    const started = Date.now();
    const poll = () => {
      const alive = fake.counts().alive - base;
      if (alive === 0 || Date.now() - started > 8000) {
        self.postMessage({ left: alive, detached: fake.isDetached(h) });
      } else {
        setTimeout(poll, 50);
      }
    };
    poll();
  } else if (command === 'send one that cannot be received') {
    const u = fake.makeUnreceivable(3);
    port.postMessage({ u }, [u]);
    self.postMessage({ sent: true });
  } else if (command === 'receive one that cannot be received') {
    port.onmessageerror = () => self.postMessage('messageerror');
    port.onmessage = () => self.postMessage('message');
  } else if (command === 'stamp') {
    // Serializable: copied wherever it is (here, twice), and the source stays.
    const s = fake.makeStamp(5);
    port.postMessage({ a: s, b: s });
    self.postMessage({ sourceAfter: fake.read(s) });
  } else if (command === 'receive a stamp') {
    port.onmessage = (message: { data: any }) =>
      self.postMessage({
        a: fake.read(message.data.a),
        b: fake.read(message.data.b),
        same: message.data.a === message.data.b,
      });
  } else if (command === 'claims') {
    // Which providers does the codec ask? One is valid; the others are not
    // version 1, or are cut short, and must be ignored.
    fake.installRejected();
    const { port1, port2 } = new MessageChannel();
    const got: any[] = [];
    port2.onmessage = (message: { data: any }) => {
      got.push(message.data);
      if (got.length === 2) self.postMessage(got);
    };
    // An object nobody claims cannot be cloned: the send fails.
    const sent: any = {};
    for (const tag of ['badmagic', 'badmajor', 'noflag', 'short', 'valid']) {
      try {
        port1.postMessage({ obj: fake.makeClaimable(tag) });
        sent[tag] = 'sent';
      } catch {
        sent[tag] = 'refused';
      }
    }
    got.unshift(sent);
  } else if (command === 'counts') {
    self.postMessage(fake.counts());
  }
};
