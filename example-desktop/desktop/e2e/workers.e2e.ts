import { afterAll, beforeAll, expect, test } from 'vitest';
import { launchApp, type DesktopApp } from '@react-native-gpui/testing';

let app: DesktopApp;

beforeAll(async () => {
  app = await launchApp({
    disableAnimations: true,
    timeout: 120000,
    logFile: process.env.RN_GPUI_E2E_LOG,
  });
  // The port checks send a payload the app cannot rebuild, on purpose.
  app.allowErrors(/dropped a message the host could not deserialize/);
  // ...and a handler that throws on purpose.
  app.allowErrors(/handler failed on purpose/);
  // ...and the stack the app logs under that line.
  app.allowErrors(/ERROR rn_gpui_sys\]\s+at \S+ \(.*index\.bundle:\d+:\d+\)$/);
});

afterAll(async () => {
  await app.close();
});

const texts = async () => {
  const tree = JSON.stringify(await app.tree());
  return [...tree.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)].map(
    (match) => match[1]
  );
};

test('every worker check passes: start, messages both ways, transfer, terminate, errors, several workers', async () => {
  const deadline = Date.now() + 90000;
  let lines: string[] = [];
  while (Date.now() < deadline) {
    lines = await texts();
    if (lines.includes('PASS') || lines.includes('FAIL')) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const failures = lines.filter((line) => line.startsWith('FAIL - '));
  expect(failures).toEqual([]);
  expect(lines).toContain('PASS');
  // The desktop checks for the network and native modules ran and passed, not
  // just failed to fail.
  for (const name of [
    'a worker makes a request with XMLHttpRequest and fetch',
    'a worker calls the app native modules',
    'a worker reports a failed WebSocket connection',
    'a worker from its own file answers',
    'worker fetch completes while the app JS thread is blocked',
    'networking events stay in the runtime that made the request',
  ]) {
    expect(lines.some((line) => line.startsWith(`ok - desktop: ${name}`))).toBe(
      true
    );
  }
  // The transferables API, used from outside by a fake native library that only
  // vendors the header.
  for (const name of [
    'transferables: a native object moves from one worker to another',
    'transferables: a message dropped before delivery frees the payload',
    'transferables: a message left in a worker that dies frees the payload',
    'transferables: a message that cannot be rebuilt fires messageerror and frees the payload',
    'transferables: a serializable type is copied wherever it is and the source stays usable',
    'transferables: providers that are not valid version 1 are ignored',
    'comlink: ports: a port that is not in the transfer list fails the send',
    'comlink: ports: a handler that throws does not take back the port it was given',
    'comlink: ports: a port that is only in the transfer list is still delivered, in event.ports',
  ]) {
    expect(lines.some((line) => line.startsWith(`ok - ${name}`))).toBe(true);
  }
  // Comlink, unmodified, over the library's Worker and its MessageChannel.
  for (const name of [
    'comlink: a call',
    'comlink: a callback passed with proxy()',
    'comlink: a constructed remote object',
    'comlink: a proxy returned by the worker',
    'comlink: createEndpoint gives a second connection',
    'comlink: the worker calls an object the app exposed on a port',
    'ports: two workers talk over a channel the app created',
    'ports: workers talk while the app JS thread is blocked',
    'ports: a port from the app reaches a worker created by a worker',
    'ports: a worker and the worker it created share a channel',
    'ports: closing a port closes its other end in the worker, after what was sent',
    'ports: a port closed in a worker closes the app end',
    'ports: a port is garbage collected, its other end is closed',
    'ports: terminating a worker closes the ports it held',
    'ports: a port sent to a terminated worker is closed',
    'ports: a send that cannot be cloned leaves the port with the sender',
    'ports: a port reached by two paths arrives at both',
    'ports: a flood larger than one batch arrives complete and in order',
    'ports: a message dropped before it is delivered closes the ports it carried',
    'ports: a port whose other end already closed is sent to a worker, and arrives closed',
    'ports: a port whose other end already closed can be sent over a port',
    'ports: ports that carry each other are closed when nothing can deliver them',
    'ports: a pair of listening ports nobody refers to is garbage collected',
    'ports: a listening port stays alive while the port that can send to it does',
    'ports: data that looks like the library envelope arrives as it was sent',
    'ports: a port that was closed can be sent, and arrives closed',
    'ports: a port that was already sent throws at once, whatever the worker state',
    'ports: ports inside a Map, a Set and a class instance arrive',
    'ports: a worker message the app cannot rebuild closes the ports it carried',
    'ports: a message the receiver cannot rebuild fires messageerror on the port',
  ]) {
    expect(
      lines.some((line) => line.startsWith('ok - ') && line.includes(name)),
      name
    ).toBe(true);
  }
  // Every suite ran: the conformance suite alone has dozens of checks.
  expect(
    lines.filter((line) => line.startsWith('ok - ')).length
  ).toBeGreaterThan(30);
});
