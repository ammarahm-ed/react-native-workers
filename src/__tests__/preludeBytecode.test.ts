import { describe, expect, it } from '@jest/globals';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const script = path.join(
  __dirname,
  '..',
  '..',
  'scripts',
  'prelude-bytecode.js'
);

// A stand-in for hermesc: writes Hermes' magic and a version word to the -out file.
function stubCompiler(dir: string, body = '') {
  const file = path.join(dir, 'hermesc');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require('fs');
const argv = process.argv.slice(2);
${body}
const magic = Buffer.from([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]);
const version = Buffer.alloc(4);
version.writeUInt32LE(98);
fs.writeFileSync(argv[argv.indexOf('-out') + 1], Buffer.concat([magic, version, Buffer.from(fs.readFileSync(argv[argv.length - 1]))]));
`
  );
  fs.chmodSync(file, 0o755);
  return file;
}

function run(args: string[]) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rnw-pb-'));
  // Throws on a non-zero exit: the step must never fail a build.
  execFileSync(process.execPath, [script, '--out', out, ...args], {
    stdio: 'pipe',
  });
  const header = path.join(out, 'WorkerPreludeBytecode.h');
  return { out, header, text: fs.readFileSync(header, 'utf8') };
}

describe('scripts/prelude-bytecode.js', () => {
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'rnw-tools-'));

  it('compiles every injected script with the given hermesc', () => {
    const { text } = run(['--release', '--hermesc', stubCompiler(tools)]);
    expect(text).toContain('constexpr int kInjectedBytecodeCount = 3;');
    for (const name of ['prelude', 'transfer-guard', 'classify']) {
      expect(text).toContain(`{"${name}", kInjectedBytecode`);
    }
    expect(text).toContain('bytecode version 98');
    expect(text).toContain('alignas(8)');
  });

  it('compiles each script under the file name its stack traces show', () => {
    const seen = path.join(tools, 'seen.txt');
    const compiler = stubCompiler(
      tools,
      `fs.appendFileSync(${JSON.stringify(seen)}, argv[argv.length - 1] + '\\n');`
    );
    run(['--release', '--hermesc', compiler]);
    expect(fs.readFileSync(seen, 'utf8').trim().split('\n')).toEqual([
      'rnworkers-prelude.js',
      'rnworkers-transfer-guard.js',
      'rnworkers-classify.js',
    ]);
  });

  it('writes no bytecode unless asked for a release build', () => {
    const { text } = run(['--hermesc', stubCompiler(tools)]);
    expect(text).toContain('constexpr int kInjectedBytecodeCount = 0;');
  });

  it('writes no bytecode, and does not fail, without a compiler', () => {
    const { text } = run(['--release', '--hermesc', '/nonexistent/hermesc']);
    expect(text).toContain('constexpr int kInjectedBytecodeCount = 0;');
  });

  it('writes no bytecode, and does not fail, when the compiler fails', () => {
    const compiler = stubCompiler(tools, 'process.exit(3);');
    const { text } = run(['--release', '--hermesc', compiler]);
    expect(text).toContain('constexpr int kInjectedBytecodeCount = 0;');
  });

  it('writes no bytecode when the compiler does not produce bytecode', () => {
    const file = path.join(tools, 'liar');
    fs.writeFileSync(
      file,
      `#!/usr/bin/env node
const argv = process.argv.slice(2);
require('fs').writeFileSync(argv[argv.indexOf('-out') + 1], 'plain text, not bytecode');
`
    );
    fs.chmodSync(file, 0o755);
    const { text } = run(['--release', '--hermesc', file]);
    expect(text).toContain('constexpr int kInjectedBytecodeCount = 0;');
  });

  it('leaves the header alone when nothing changed', () => {
    const compiler = stubCompiler(tools);
    const first = run(['--release', '--hermesc', compiler]);
    const before = fs.statSync(first.header).mtimeMs;
    const wait = Date.now() + 20;
    while (Date.now() < wait) {
      // let the clock tick
    }
    execFileSync(
      process.execPath,
      [script, '--out', first.out, '--release', '--hermesc', compiler],
      { stdio: 'pipe' }
    );
    expect(fs.statSync(first.header).mtimeMs).toBe(before);
  });
});
