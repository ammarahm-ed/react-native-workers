/**
 * Proves a worker's network I/O does not depend on the app's JS thread: the app
 * pins its thread while the worker's request is in flight. The worker reports
 * when the response landed on its own clock, because the app cannot observe
 * anything while it is pinned.
 */
declare const self: any;

self.onmessage = async (event: { data: { ping?: boolean; url?: string } }) => {
  if (event.data.ping) {
    // The worker is up and its module graph is evaluated.
    self.postMessage({ phase: 'ready' });
    return;
  }
  const startedAt = Date.now();
  try {
    const response = await (globalThis as any).fetch(event.data.url);
    const text = await response.text();
    self.postMessage({
      ok: response.status === 200,
      status: response.status,
      bytes: text.length,
      startedAt,
      completedAt: Date.now(),
    });
  } catch (error) {
    self.postMessage({
      ok: false,
      error: String(error),
      startedAt,
      completedAt: Date.now(),
    });
  }
};
