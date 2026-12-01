export {}; // module scope, so `self` below does not collide with other workers

declare const self: any;
declare const Worker: any;

// Raw MessageChannel traffic: the app sends a port and says what to do with it.
const CHILD = `
  onmessage = (event) => {
    const port = event.ports[0];
    port.onmessage = (message) => port.postMessage({ child: message.data });
    postMessage('child has the port');
  };
`;

let child: any = null;

self.onmessage = (event: { data: any; ports: any[] }) => {
  const [port] = event.ports;
  if (event.data && event.data.__rnwp === 1) {
    // Data that only looks like the library's own envelope must arrive as sent.
    self.postMessage({ raw: event.data });
    return;
  }
  const command =
    typeof event.data === 'string' ? event.data : event.data.command;
  if (command === 'ready') {
    self.postMessage('ready');
  } else if (command === 'undecodable') {
    // A payload the app cannot rebuild, sent together with a port.
    class Unknown extends Uint8Array {}
    self.postMessage({ bytes: new Unknown(4) }, [port]);
  } else if (command === 'containers') {
    // Ports met inside a Map, a Set and an instance of a class.
    const { m, s, h } = event.data;
    m.get('p').postMessage('map');
    Array.from(s as Set<any>)[0].postMessage('set');
    h.port.postMessage('holder');
  } else if (command === 'shared') {
    // The same container, holding the port, reached by two paths.
    const { a, b } = event.data;
    const ok = a.p instanceof MessagePort && b.p instanceof MessagePort;
    a.p.postMessage(ok ? 'both' : 'missing');
  } else if (command === 'echo') {
    port.onmessage = (message: { data: unknown }) =>
      port.postMessage({ echo: message.data });
  } else if (command === 'ask') {
    // Talks first, and reports what came back to the app.
    port.onmessage = (message: { data: unknown }) =>
      self.postMessage({ answer: message.data });
    port.postMessage('ping');
  } else if (command === 'give back') {
    self.postMessage('here it is', [port]);
  } else if (command === 'rally') {
    // Sends `n` messages down the port, one at a time, each answered by the
    // worker at the other end, then says how long that took and when it ended.
    const n = event.data.n;
    const started = Date.now();
    let received = 0;
    port.onmessage = () => {
      received++;
      if (received < n) port.postMessage(received);
      else
        self.postMessage({
          rally: n,
          finishedAt: Date.now(),
          took: Date.now() - started,
        });
    };
    port.postMessage(0);
  } else if (command === 'collect') {
    // Keeps what arrives and reports it, and that the other end closed.
    const got: unknown[] = [];
    port.onmessage = (message: { data: unknown }) => got.push(message.data);
    port.addEventListener('close', () =>
      self.postMessage({ closed: true, got })
    );
  } else if (command === 'close') {
    port.close();
    self.postMessage('closed it');
  } else if (command === 'watch') {
    // Holds the port and reports when its other end goes away.
    port.addEventListener('close', () => self.postMessage('peer closed'));
    port.start();
  } else if (command === 'nested') {
    // Hands the port to a worker of its own, which echoes on it.
    child = new Worker({ inline: CHILD, sourceUrl: 'worker://nested-child' });
    child.onmessage = (message: { data: unknown }) =>
      self.postMessage({ nested: message.data });
    child.postMessage('go', [port]);
  } else if (command === 'nested channel') {
    // A channel between this worker and its own child.
    child = new Worker({ inline: CHILD, sourceUrl: 'worker://nested-child' });
    const channel = new MessageChannel();
    channel.port1.onmessage = (message: { data: unknown }) =>
      self.postMessage({ fromChild: message.data });
    child.postMessage('go', [channel.port2]);
    channel.port1.postMessage('hello child');
  }
};
