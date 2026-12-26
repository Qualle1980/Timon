/**
 * What another app of the phone shared with Timon ("Share" of a photo, a voice
 * message, a text). The service worker received it and kept it in a cache
 * (`receiveShare` in `public/sw.js`, which spells the same names out); the chat
 * it opened takes it from here, once.
 */
const CACHE = 'timon-shared-in';
const TEXT = '/share-target/text';
/** A share nobody came for (a login in between, a closed window) is not kept for another day. */
const MAX_AGE_MS = 15 * 60_000;

export type SharedIn = { text: string; files: File[] };

/** The pending share, removed as it is read; `null` when there is none. */
export async function takeSharedIn(store: CacheStorage = caches, now = Date.now()): Promise<SharedIn | null> {
  if (!await store.has(CACHE)) return null;
  const cache = await store.open(CACHE);
  const head = await cache.match(TEXT);
  const files: File[] = [];
  for (let i = 0; ; i++) {
    const kept = await cache.match(`/share-target/file/${i}`);
    if (!kept) break;
    const name = decodeURIComponent(kept.headers.get('x-file-name') ?? '') || `file-${i + 1}`;
    files.push(new File([await kept.blob()], name, { type: kept.headers.get('content-type') ?? '' }));
  }
  // Two windows may both read it: only the one that deletes it delivers it.
  if (!await store.delete(CACHE) || !head) return null;
  if (now - Number(head.headers.get('x-shared-at')) > MAX_AGE_MS) return null;
  return { text: await head.text(), files };
}
