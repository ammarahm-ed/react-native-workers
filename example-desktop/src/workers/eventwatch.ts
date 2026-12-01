/**
 * Counts the networking device events this runtime receives, and makes a
 * request when asked. The app counts the same events on its side, so the two
 * counts say whose events landed where.
 */
declare const self: any;

const { DeviceEventEmitter } = require('react-native') as {
  DeviceEventEmitter: any;
};

const EVENTS = [
  'didReceiveNetworkResponse',
  'didReceiveNetworkData',
  'didReceiveNetworkIncrementalData',
  'didCompleteNetworkResponse',
];
let seen = 0;
for (const name of EVENTS) {
  DeviceEventEmitter.addListener(name, () => {
    seen += 1;
  });
}

self.onmessage = async (event: { data: { cmd: string; url?: string } }) => {
  const { cmd, url } = event.data;
  if (cmd === 'reset') seen = 0;
  if (cmd === 'fetch') {
    const response = await (globalThis as any).fetch(url);
    await response.text();
  }
  // Let events already queued on this runtime land before they are counted.
  await new Promise((resolve) => setTimeout(resolve, 300));
  self.postMessage({ cmd, seen });
};
