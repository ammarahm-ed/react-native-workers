import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { launchApp, type DesktopApp } from '@react-native-gpui/testing';

// A release build has no Metro: every `new Worker('./file')` is a Hermes
// bytecode bundle that package-desktop ships in the app's resources. This
// packages the app, checks what was shipped, then runs the app from the
// packaged resources.
const project = path.resolve(__dirname, '..', '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-package-'));
const HERMES_MAGIC = Buffer.from([0xc6, 0x1f, 0xbc, 0x03]);

let resources = '';
let app: DesktopApp | undefined;

beforeAll(() => {
  // A worker removed since an earlier build must not keep shipping.
  const staged = path.join(project, 'desktop/build/package/workers');
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(staged, 'removed_worker.jsbundle'), 'stale');
  execFileSync(
    'npx',
    [
      '--no-install',
      'react-native',
      'package-desktop',
      '--target',
      'app',
      '--out',
      out,
    ],
    {
      cwd: project,
      stdio: 'inherit',
      timeout: 900000,
    }
  );
  const bundle = fs.readdirSync(out).find((name) => name.endsWith('.app'));
  if (!bundle) throw new Error('package-desktop wrote no .app');
  resources = path.join(out, bundle, 'Contents', 'Resources');
}, 960000);

afterAll(async () => {
  await app?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

test('every worker file is shipped in the app as Hermes bytecode', () => {
  const files = fs.readdirSync(path.join(resources, 'workers'));
  // Source maps stay out of the package.
  expect(files.filter((name) => name.endsWith('.map'))).toEqual([]);
  const shipped = files.filter((name) => name.endsWith('.jsbundle')).sort();
  // A worker removed since an earlier build does not keep shipping.
  expect(files).not.toContain('removed_worker.jsbundle');
  expect(shipped).toEqual([
    'src_workers_comlinkapi.jsbundle',
    'src_workers_echo.jsbundle',
    'src_workers_eventwatch.jsbundle',
    'src_workers_fake.jsbundle',
    'src_workers_net.jsbundle',
    'src_workers_netisolation.jsbundle',
    'src_workers_ports.jsbundle',
    'src_workers_websocket.jsbundle',
  ]);
  for (const name of shipped) {
    const head = fs
      .readFileSync(path.join(resources, 'workers', name))
      .subarray(0, 4);
    expect(head.equals(HERMES_MAGIC), `${name} is Hermes bytecode`).toBe(true);
  }
});

test('the packaged executable finds its workers with no environment override', async () => {
  const bundle = fs.readdirSync(out).find((name) => name.endsWith('.app'))!;
  const macos = path.join(out, bundle, 'Contents', 'MacOS');
  const executable = path.join(macos, fs.readdirSync(macos)[0]);
  const env = { ...process.env };
  delete env.RN_GPUI_BUNDLE;
  delete env.RN_GPUI_ASSETS_DIR;
  const names = ['echo', 'net', 'netisolation', 'websocket'];
  const log = path.join(out, 'packaged.log');
  const fd = fs.openSync(log, 'w');
  const child = spawn(executable, [], { env, stdio: ['ignore', fd, fd] });
  try {
    const deadline = Date.now() + 60000;
    let text = '';
    while (Date.now() < deadline) {
      text = fs.readFileSync(log, 'utf8');
      if (
        names.every((name) =>
          text.includes(`workers/src_workers_${name}.jsbundle'`)
        )
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    // The loader's own log line: the file came from the app's resources, and
    // was Hermes bytecode.
    for (const name of names) {
      expect(text).toMatch(
        new RegExp(
          `\\[RNWorkerAsset\\] loaded 'workers/src_workers_${name}\\.jsbundle' \\(\\d+ bytes, hermes bytecode\\)`
        )
      );
    }
    expect(text).not.toMatch(/no worker bundle at/);
  } finally {
    child.kill();
    fs.closeSync(fd);
  }
}, 120000);

test('the packaged app runs its workers from its own resources', async () => {
  app = await launchApp({
    disableAnimations: true,
    timeout: 120000,
    bundle: path.join(resources, 'index.bundle'),
    logFile: process.env.RN_GPUI_E2E_LOG,
  });
  // The port checks send a payload the app cannot rebuild, on purpose.
  app.allowErrors(/dropped a message the host could not deserialize/);
  // ...and a handler that throws on purpose.
  app.allowErrors(/handler failed on purpose/);
  // ...and the stack the app logs under that line.
  app.allowErrors(/ERROR rn_gpui_sys\]\s+at \S+ \(.*index\.bundle:\d+:\d+\)$/);
  const deadline = Date.now() + 90000;
  let lines: string[] = [];
  while (Date.now() < deadline) {
    const tree = JSON.stringify(await app.tree());
    lines = [...tree.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    if (lines.includes('PASS') || lines.includes('FAIL')) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  expect(lines.filter((line) => line.startsWith('FAIL - '))).toEqual([]);
  expect(lines).toContain('PASS');
  expect(
    lines.some((line) =>
      line.startsWith('ok - desktop: a worker from its own file')
    )
  ).toBe(true);
}, 240000);
