import { afterAll, beforeAll, expect, test } from 'vitest';
import { launchApp, type DesktopApp } from '@react-native-gpui/testing';

let app: DesktopApp;

beforeAll(async () => {
  app = await launchApp({
    disableAnimations: true,
    timeout: 120000,
    logFile: process.env.RN_GPUI_E2E_LOG,
  });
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
    expect(lines.some((line) => line.startsWith(`ok - desktop: ${name}`))).toBe(true);
  }
  // Every suite ran: the conformance suite alone has dozens of checks.
  expect(
    lines.filter((line) => line.startsWith('ok - ')).length
  ).toBeGreaterThan(30);
});
