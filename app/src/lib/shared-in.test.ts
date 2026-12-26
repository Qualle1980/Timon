/**
 * A share from the phone, end to end without a browser: the service worker
 * keeps it, the chat takes it once.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { takeSharedIn } from './shared-in';

const SW = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'sw.js'), 'utf8');
const ORIGIN = 'https://app.test';

function cacheStorage(): CacheStorage {
  const stores = new Map<string, Map<string, Response>>();
  return {
    has: async (name: string) => stores.has(name),
    delete: async (name: string) => stores.delete(name),
    open: async (name: string) => {
      const entries = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, entries);
      return {
        put: async (key: string, res: Response) => { entries.set(key, res); },
        match: async (key: string) => entries.get(key)?.clone(),
      };
    },
  } as unknown as CacheStorage;
}

type FetchEvent = { request: Request; respondWith: (p: Promise<Response>) => void };

/** The worker's answer to `request`, or `null` when it leaves it to the network. */
async function through(store: CacheStorage, request: Request): Promise<string | null> {
  let onFetch: ((event: FetchEvent) => void) | undefined;
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (event: FetchEvent) => void) => { if (type === 'fetch') onFetch = fn; },
  };
  // `Response.redirect` resolves a path against the worker's address; Node has none.
  class WorkerResponse extends Response {
    static redirect(path: string): Response { return { url: path } as Response; }
  }
  vm.runInNewContext(SW, { self, caches: store, Response: WorkerResponse, URL, Date, console: { warn: () => undefined } });
  let answer: Promise<Response> | null = null;
  onFetch!({ request, respondWith: (p) => { answer = p; } });
  return answer ? (await (answer as Promise<Response>)).url : null;
}

function share(fields: Record<string, string>, files: File[] = []): Request {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  for (const file of files) body.append('files', file);
  return new Request(`${ORIGIN}/share-target`, { method: 'POST', body });
}

test('a shared photo and voice message reach the chat with their names, once', async () => {
  const store = cacheStorage();
  const files = [new File(['p'], 'Foto für dich.jpg', { type: 'image/jpeg' }), new File(['voice'], 'PTT.opus', { type: 'audio/ogg' })]; // french-ok: a German file name
  assert.equal(await through(store, share({ text: 'Look', url: '' }, files)), '/chat?shared=1');

  const taken = await takeSharedIn(store);
  assert.equal(taken?.text, 'Look');
  assert.deepEqual(taken?.files.map((f) => [f.name, f.type, f.size]), [['Foto für dich.jpg', 'image/jpeg', 1], ['PTT.opus', 'audio/ogg', 5]]); // french-ok: a German file name
  assert.equal(await takeSharedIn(store), null);
});

test('a new share replaces one nobody took, and an old one is dropped', async () => {
  const store = cacheStorage();
  await through(store, share({ text: 'first' }, [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]));
  await through(store, share({ title: 'second', text: 'second' }, [new File([], '')]));
  assert.deepEqual(await takeSharedIn(store), { text: 'second', files: [] });

  await through(store, share({ text: 'old' }));
  assert.equal(await takeSharedIn(store, Date.now() + 3_600_000), null);
  assert.equal(await store.has('timon-shared-in'), false);
});

test('every other request goes to the network, and a share that cannot be kept says so', async () => {
  const store = cacheStorage();
  assert.equal(await through(store, new Request(`${ORIGIN}/share-target`)), null);
  assert.equal(await through(store, new Request(`${ORIGIN}/api/ui/x`, { method: 'POST', body: 'x' })), null);
  const full = { ...store, open: async () => { throw new Error('quota'); } } as unknown as CacheStorage;
  assert.equal(await through(full, share({ text: 'x' })), '/chat?shared=failed');
});
