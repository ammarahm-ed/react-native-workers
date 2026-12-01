'use strict';

/**
 * Metro configuration for react-native-workers.
 *
 * Wrap your app's config:
 *
 *   const { withWorkers } = require('@ammarahmed/react-native-workers/metro');
 *   module.exports = withWorkers(getDefaultConfig(__dirname));
 *
 * The only thing this changes is how `react-native` resolves inside *worker*
 * graphs — the app's own bundle is untouched. Without it, every worker that
 * reaches a native module embeds the entire framework (the renderer, the
 * component library, Animated, virtualized-lists): ~1.4 MB of Hermes bytecode
 * per worker, none of which a runtime with no view tree can use. With it, the
 * same worker is ~150 KB.
 *
 * Worker graphs are identified by the custom resolver option `rnworkers`, set
 * by the dev-server URL (`resolveWorkerSource.ts`) and by the release CLI
 * (`cli/index.js`), so a worker bundles the same way in dev and release.
 */

const path = require('path');

const {
  WEB_GLOBALS,
  entryFileForId,
  ensureWrapper,
} = require('../shared/workerEntry');

/** The custom resolver option that marks a graph as a worker graph. */
const WORKER_RESOLVER_OPTION = 'rnworkers';

const SHIMS = {
  standard: path.join(__dirname, '..', 'worker-shim', 'react-native.js'),
  minimal: path.join(__dirname, '..', 'worker-shim', 'react-native.minimal.js'),
};

const EMPTY = path.join(__dirname, '..', 'worker-shim', 'empty.js');

/**
 * `/src/workers/net.bundle?...&resolver.rnworkers=true` becomes the same request
 * for the entry's wrapper. Returns null for any other request.
 */
function rewriteWorkerRequest(projectRoot, requestUrl) {
  if (
    !requestUrl ||
    !requestUrl.includes(`resolver.${WORKER_RESOLVER_OPTION}=true`)
  ) {
    return null;
  }
  const match = /^\/([^?]+)\.(bundle|map)(\?.*)?$/.exec(requestUrl);
  if (!match) return null;
  const id = decodeURIComponent(match[1]);
  const entryFile = entryFileForId(projectRoot, id);
  if (!entryFile) return null;
  const wrapper = ensureWrapper(projectRoot, id, entryFile);
  const relative = path
    .relative(projectRoot, wrapper)
    .split(path.sep)
    .join('/');
  return `/${relative.replace(/\.js$/, '')}.${match[2]}${match[3] || ''}`;
}

function isReactNativeBarrel(moduleName) {
  return (
    moduleName === 'react-native' ||
    moduleName === 'react-native/index' ||
    moduleName === 'react-native/index.js'
  );
}

/**
 * @param {object} config The app's Metro config.
 * @param {{shim?: 'standard'|'minimal'|false, webGlobals?: boolean}} [options]
 *   `'standard'` (default) also provides `Blob`, `FormData`, `XMLHttpRequest`,
 *   `AppState` and `Linking`. `'minimal'` drops those for ~86 KB less bytecode
 *   per worker. `false` disables the shim, so workers embed the whole framework
 *   as they would without this plugin — an escape hatch for a dependency that
 *   needs an export the shim cannot provide.
 *
 *   `webGlobals` (default `false`) installs `fetch`, `Headers`, `URL`,
 *   `AbortController`, `WebSocket` and the other web globals in every worker, as
 *   React Native's `InitializeCore` does in the app. They add ~180 KB of Hermes
 *   bytecode to a worker, so they are opt-in. Without it, a worker that wants
 *   them can `import '@ammarahmed/react-native-workers/web-globals'`.
 */
function withWorkers(config, options = {}) {
  const { shim = 'standard', webGlobals = false } = options;

  const shimPath = shim === false ? null : SHIMS[shim];
  if (shim !== false && !shimPath) {
    throw new Error(
      `[react-native-workers] withWorkers(): unknown shim ${JSON.stringify(shim)}. ` +
        `Expected 'standard', 'minimal' or false.`
    );
  }

  const resolver = config.resolver || {};
  const previous = resolver.resolveRequest;
  const server = config.server || {};
  const projectRoot = config.projectRoot;

  return {
    ...config,
    server: {
      ...server,
      // A worker's bundle is requested as `<entry>.bundle` with the worker flag.
      // The entry Metro builds is a generated file that installs the web globals
      // and then loads the worker, so a worker has them without importing
      // anything (see `shared/workerEntry.js`).
      enhanceMiddleware(middleware, metroServer) {
        const base = server.enhanceMiddleware
          ? server.enhanceMiddleware(middleware, metroServer)
          : middleware;
        return (req, res, next) => {
          const rewritten = rewriteWorkerRequest(projectRoot, req.url);
          if (rewritten) req.url = rewritten;
          return base(req, res, next);
        };
      },
    },
    resolver: {
      ...resolver,
      resolveRequest(context, moduleName, platform) {
        const custom = context.customResolverOptions;
        if (custom && custom[WORKER_RESOLVER_OPTION]) {
          if (shimPath && isReactNativeBarrel(moduleName)) {
            return { type: 'sourceFile', filePath: shimPath };
          }
          if (!webGlobals && moduleName === WEB_GLOBALS) {
            return { type: 'sourceFile', filePath: EMPTY };
          }
        }
        return previous
          ? previous(context, moduleName, platform)
          : context.resolveRequest(context, moduleName, platform);
      },
    },
  };
}

module.exports = { withWorkers, WORKER_RESOLVER_OPTION };
