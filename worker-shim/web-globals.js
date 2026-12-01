'use strict';

/* global globalThis */

/* eslint-disable @react-native/no-deep-imports -- deep imports ARE the point: a worker has no InitializeCore, so the web globals it would install are installed here from their real modules. */

/**
 * The web globals a worker is expected to have: `fetch`, `Headers`, `Request`,
 * `Response`, `XMLHttpRequest`, `FormData`, `URL`, `URLSearchParams`,
 * `AbortController`, `AbortSignal` and `WebSocket`.
 *
 * The app's runtime gets these from React Native's `InitializeCore`, which a
 * worker never runs. Each one is installed as a lazy getter, as `InitializeCore`
 * does, so nothing is evaluated until it is used, and a global the runtime
 * already has is left alone.
 *
 * `withWorkers(config, { webGlobals: true })` (see `metro/index.js`) installs
 * them in every worker, ahead of the worker's own code, through a generated
 * entry (`shared/workerEntry.js`). Otherwise a worker imports them itself:
 *
 *   import '@ammarahmed/react-native-workers/web-globals';
 *
 * `Blob`, `File` and `FileReader` are left out because the worker has no
 * `BlobModule` (use `SharedBuffer`).
 */

const {
  polyfillGlobal,
} = require('react-native/Libraries/Utilities/PolyfillFunctions');

function install(name, load) {
  if (typeof globalThis[name] !== 'undefined') return;
  polyfillGlobal(name, load);
}

install(
  'XMLHttpRequest',
  () => require('react-native/Libraries/Network/XMLHttpRequest').default
);
install(
  'FormData',
  () => require('react-native/Libraries/Network/FormData').default
);
install('fetch', () => require('react-native/Libraries/Network/fetch').fetch);
install(
  'Headers',
  () => require('react-native/Libraries/Network/fetch').Headers
);
install(
  'Request',
  () => require('react-native/Libraries/Network/fetch').Request
);
install(
  'Response',
  () => require('react-native/Libraries/Network/fetch').Response
);
install('URL', () => require('react-native/Libraries/Blob/URL').URL);
install(
  'URLSearchParams',
  () => require('react-native/Libraries/Blob/URL').URLSearchParams
);
install(
  'WebSocket',
  () => require('react-native/Libraries/WebSocket/WebSocket').default
);
install(
  'AbortController',
  () =>
    require('react-native/src/private/webapis/dom/abort-api/AbortController')
      .AbortController
);
install(
  'AbortSignal',
  () =>
    require('react-native/src/private/webapis/dom/abort-api/AbortSignal')
      .AbortSignal_public
);
