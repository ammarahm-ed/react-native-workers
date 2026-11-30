declare const self: any;

// Connects to a port nothing listens on: the worker's WebSocket module must
// report the failure as an error and a close, which is a full round trip
// through the module and its events without a server.
self.onmessage = (event: { data: { url: string } }) => {
  const seen: string[] = [];
  const socket = new (globalThis as any).WebSocket(event.data.url);
  socket.onerror = () => seen.push('error');
  socket.onclose = () => {
    seen.push('close');
    self.postMessage({ type: typeof (globalThis as any).WebSocket, seen });
  };
  socket.onopen = () => seen.push('open');
};
