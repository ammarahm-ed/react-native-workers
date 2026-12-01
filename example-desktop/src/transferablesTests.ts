import { Worker } from '@ammarahmed/react-native-workers';

type Result = { name: string; pass: boolean; detail: unknown };

const within = <T>(promise: Promise<T>, ms = 15000) =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error('timed out')), ms)
    ),
  ]);

const nextMessage = <T = any>(target: any, ms = 15000) =>
  within(
    new Promise<T>((resolve) => {
      target.onmessage = (event: { data: T }) => resolve(event.data);
    }),
    ms
  );

/**
 * The transferables API (cpp/public/rn_transferable.h), used the way a third-party
 * library uses it: a fake native library (example-modules/fake-transferables)
 * that vendors the header and nothing else, installed in the workers.
 */
export async function runTransferablesTests(): Promise<Result[]> {
  const out: Result[] = [];
  const check = async (
    name: string,
    run: () => Promise<unknown>,
    expected: unknown
  ) => {
    try {
      const got = await within(run(), 30000);
      out.push({
        name,
        pass: JSON.stringify(got) === JSON.stringify(expected),
        detail: JSON.stringify(got),
      });
    } catch (error) {
      out.push({ name, pass: false, detail: 'threw ' + String(error) });
    }
  };

  await check(
    'a native object moves from one worker to another',
    async () => {
      const a = new Worker('./workers/fake');
      const b = new Worker('./workers/fake');
      const { port1, port2 } = new MessageChannel();
      a.postMessage({ command: 'receive' }, [port1]);
      b.postMessage({ command: 'send', value: 42 }, [port2]);
      const [sender, receiver] = await Promise.all([
        nextMessage(b),
        nextMessage(a),
      ]);
      a.terminate();
      b.terminate();
      return { sender, receiver };
    },
    {
      // The source is detached once it has been sent ...
      sender: { sent: true, detached: true, readAfter: -1 },
      // ... and the other worker owns the very same native object.
      receiver: { value: 42, detached: false, tag: 'moved' },
    }
  );

  await check(
    'a message dropped before delivery frees the payload',
    async () => {
      const w = new Worker('./workers/fake');
      w.postMessage({ command: 'send into a closed port' });
      const got = await nextMessage(w);
      w.terminate();
      return got;
    },
    // One object was made, it was sent (so it is detached), and nothing is left.
    { made: 1, kept: 0, detached: true }
  );

  await check(
    'a message left in a worker that dies frees the payload',
    async () => {
      const w = new Worker('./workers/fake');
      w.postMessage({ command: 'send to a worker that dies' });
      const got = await nextMessage(w, 20000);
      w.terminate();
      return got;
    },
    { left: 0, detached: true }
  );

  await check(
    'a message that cannot be rebuilt fires messageerror and frees the payload',
    async () => {
      const a = new Worker('./workers/fake');
      const b = new Worker('./workers/fake');
      const { port1, port2 } = new MessageChannel();
      a.postMessage({ command: 'receive one that cannot be received' }, [
        port1,
      ]);
      const reply = nextMessage(a);
      b.postMessage({ command: 'send one that cannot be received' }, [port2]);
      const fired = await reply;
      // Whatever the message carried is gone, not held by the failed delivery.
      const counter = new Worker('./workers/fake');
      const started = Date.now();
      let alive = -1;
      while (Date.now() - started < 8000) {
        const reply = nextMessage<{ alive: number }>(counter);
        counter.postMessage({ command: 'counts' });
        alive = (await reply).alive;
        if (alive === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      a.terminate();
      b.terminate();
      counter.terminate();
      return { fired, alive };
    },
    { fired: 'messageerror', alive: 0 }
  );

  await check(
    'a serializable type is copied wherever it is and the source stays usable',
    async () => {
      const a = new Worker('./workers/fake');
      const b = new Worker('./workers/fake');
      const { port1, port2 } = new MessageChannel();
      a.postMessage({ command: 'receive a stamp' }, [port1]);
      b.postMessage({ command: 'stamp' }, [port2]);
      const [sender, receiver] = await Promise.all([
        nextMessage(b),
        nextMessage(a),
      ]);
      a.terminate();
      b.terminate();
      return { sender, receiver };
    },
    {
      sender: { sourceAfter: 5 },
      // Twice in the data is one object on the other side.
      receiver: { a: 5, b: 5, same: true },
    }
  );

  await check(
    'providers that are not valid version 1 are ignored',
    async () => {
      const w = new Worker('./workers/fake');
      w.postMessage({ command: 'claims' });
      const got = await nextMessage(w);
      w.terminate();
      return got;
    },
    [
      // Only the valid provider is asked, and takes its object; the others'
      // objects belong to nobody, so the send fails (a native object is never
      // cloned as a bag of properties).
      {
        badmagic: 'refused',
        badmajor: 'refused',
        noflag: 'refused',
        short: 'refused',
        valid: 'sent',
      },
      { obj: { claimedBy: 'valid' } },
    ]
  );

  return out;
}
