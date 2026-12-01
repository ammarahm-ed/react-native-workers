'use strict';

// Where the Hermes compiler of an app lives. Shared by the worker bundle command
// (cli/index.js) and the build step that compiles the injected scripts
// (scripts/prelude-bytecode.js).

const fs = require('fs');
const path = require('path');

function hermesOsBin() {
  switch (process.platform) {
    case 'darwin':
      return 'osx-bin';
    case 'win32':
      return 'win64-bin';
    default:
      return 'linux64-bin';
  }
}

// Best-effort hermesc discovery, following the same locations react-native-xcode.sh
// and the RN Gradle plugin (detectOSAwareHermesCommand) look at. Returns a path
// or null.
//
// ORDER MATTERS, and not just for tidiness. Hermes bytecode is version-locked to
// the runtime that loads it, so the compiler MUST come from the same React
// Native as the app. Anything the app itself ships is therefore tried before
// anything node resolution might find: in a monorepo, a bare
// `require.resolve('hermes-compiler')` from an app whose own node_modules lacks
// it walks UP and silently returns a different React Native's compiler, which
// produces worker bundles the app's Hermes refuses to load.
//
// Layouts, newest first:
//   * RN >= 0.86 — the `hermes-compiler` npm package, a sibling of react-native.
//   * RN <= 0.85 — `react-native/sdks/hermesc/<os>-bin/`.
//   * Building Hermes from source — `react-native/sdks/hermes/build/bin/`.
function locateHermesc(projectRoot, reactNativePath, platform) {
  const bin = process.platform === 'win32' ? 'hermesc.exe' : 'hermesc';

  // A desktop app runs the Hermes of @react-native-gpui/hermes, which ships its
  // own compiler per OS and architecture. Bytecode is locked to that VM, so it
  // is the only compiler that may be used.
  if (platform === 'desktop') {
    try {
      const hermesRoot = path.dirname(
        require.resolve('@react-native-gpui/hermes/package.json', {
          paths: [projectRoot],
        })
      );
      const candidate = path.join(
        hermesRoot,
        'bin',
        `${process.platform}-${process.arch}`,
        bin
      );
      return fs.existsSync(candidate) ? candidate : null;
    } catch (_e) {
      return null;
    }
  }

  // Resolve `hermes-compiler` starting from a given directory, or null.
  const npmCompilerFrom = (from) => {
    if (!from) return null;
    try {
      return path.join(
        path.dirname(
          require.resolve('hermes-compiler/package.json', { paths: [from] })
        ),
        'hermesc',
        hermesOsBin(),
        bin
      );
    } catch (_e) {
      return null;
    }
  };

  const candidates = [];

  // 1. Whatever the app's OWN react-native carries. These paths are inside
  //    reactNativePath, so they cannot come from a different RN copy.
  if (reactNativePath) {
    candidates.push(
      path.join(reactNativePath, 'sdks/hermesc', hermesOsBin(), bin),
      path.join(reactNativePath, 'sdks/hermes/build/bin', bin),
      // A sibling of react-native — same install, so still the app's own.
      npmCompilerFrom(reactNativePath)
    );
  }

  // 2. The project's own node_modules, by explicit path (no upward walk).
  candidates.push(
    path.join(
      projectRoot,
      'node_modules/react-native/sdks/hermesc',
      hermesOsBin(),
      bin
    ),
    path.join(
      projectRoot,
      'node_modules/react-native/sdks/hermes/build/bin',
      bin
    ),
    path.join(
      projectRoot,
      'node_modules/hermes-compiler/hermesc',
      hermesOsBin(),
      bin
    )
  );

  // 3. Last resort: normal node resolution from the project, which MAY walk up
  //    to a hoisted copy. Only reached when the app ships no compiler of its
  //    own, and the caller logs the path it settled on.
  candidates.push(npmCompilerFrom(projectRoot));

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

module.exports = { hermesOsBin, locateHermesc };
