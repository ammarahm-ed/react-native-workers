'use strict';

const fs = require('fs');
const path = require('path');

const { journalDir } = require('./journal');

/** The file that installs the web globals; see `worker-shim/web-globals.js`. */
const WEB_GLOBALS = path.join(__dirname, '..', 'worker-shim', 'web-globals.js');

const EXTENSIONS = [
  '',
  '.native.ts',
  '.native.tsx',
  '.native.js',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];

/** The source file of the worker entry `id` (a project-relative path, no extension). */
function entryFileForId(projectRoot, id) {
  const base = path.resolve(projectRoot, id);
  for (const extension of EXTENSIONS) {
    try {
      if (fs.statSync(base + extension).isFile()) return base + extension;
    } catch (_e) {
      // keep trying
    }
  }
  return null;
}

/**
 * A worker's web globals come from `InitializeCore`, which a worker does not run,
 * and a Metro graph starts at one entry file, so something that module imports has
 * to pull them in. The entry Metro bundles is therefore a small generated file that
 * imports them and then the worker, both by absolute path. It lives beside the
 * Babel plugin's journal, which is build state under `node_modules/.cache`.
 *
 * The release CLI and the dev server both use it, so a worker bundles the same way
 * in each. Returns the path of the wrapper.
 */
function ensureWrapper(projectRoot, id, entryFile) {
  const file = path.join(
    journalDir(projectRoot),
    'entries',
    id.replace(/[^a-zA-Z0-9]+/g, '_') + '.js'
  );
  const source =
    `require(${JSON.stringify(WEB_GLOBALS)});\n` +
    `require(${JSON.stringify(entryFile)});\n`;
  let current = null;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch (_e) {
    // not written yet
  }
  if (current !== source) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return file;
}

module.exports = { WEB_GLOBALS, entryFileForId, ensureWrapper };
