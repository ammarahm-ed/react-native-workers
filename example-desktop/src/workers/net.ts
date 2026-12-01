// Imported on purpose: the entry stays importable by hand, as a worker built
// without the Metro integration would do.
import '@ammarahmed/react-native-workers/web-globals';

declare const self: any;

const request = (url: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const xhr = new (globalThis as any).XMLHttpRequest();
    xhr.open('GET', url);
    xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
    xhr.onerror = () => reject(new Error('xhr error: ' + xhr.responseText));
    xhr.send();
  });

// A worker that talks to the network and says which web globals it has.
self.onmessage = async (event: { data: { url: string } }) => {
  const g = globalThis as any;
  const globals: Record<string, string> = {};
  for (const name of [
    'fetch',
    'XMLHttpRequest',
    'Headers',
    'Request',
    'Response',
    'URL',
    'URLSearchParams',
    'FormData',
    'AbortController',
    'AbortSignal',
    'TextEncoder',
    'TextDecoder',
    'atob',
    'btoa',
  ]) {
    globals[name] = typeof g[name];
  }
  const out: Record<string, unknown> = { globals };
  try {
    out.xhr = await request(event.data.url);
  } catch (error) {
    out.xhrError = String(error);
  }
  if (typeof g.fetch === 'function') {
    try {
      const response = await g.fetch(event.data.url);
      out.fetch = {
        status: response.status,
        text: (await response.text()).length,
      };
    } catch (error) {
      out.fetchError = String(error);
    }
  }
  self.postMessage(out);
};
