/** Which tabs of a browser profile come back at a start, and which one gives way when it is full. */

export const MAX_TABS = 24;
/** Sign-ins live in the cookies, not in the tabs: a few pages are enough to go on. */
export const MAX_RESTORED_TABS = 6;

/** An address with something to show after a restart: no blank page, no test server of this machine. */
export function isRestorable(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.replace(/\.$/, '');
  return !(host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '0.0.0.0' || host === '[::1]' || host === '[::]');
}

/** The tab that was in front and the newest ones beside it, in their order; one blank tab when nothing is left. */
export function tabsToRestore(urls: readonly unknown[], activeIndex: unknown): { urls: string[]; activeIndex: number } {
  const kept = urls.map((url, index) => ({ url, index }))
    .filter((tab): tab is { url: string; index: number } => typeof tab.url === 'string' && isRestorable(tab.url));
  const front = kept.find((tab) => tab.index === activeIndex);
  const newest = kept.filter((tab) => tab !== front).slice(-(MAX_RESTORED_TABS - (front ? 1 : 0)));
  const restored = kept.filter((tab) => tab === front || newest.includes(tab));
  if (!restored.length) return { urls: ['about:blank'], activeIndex: 0 };
  return { urls: restored.map((tab) => tab.url), activeIndex: front ? restored.indexOf(front) : restored.length - 1 };
}

/** The tab used longest ago, never one of `keep` (the one in front, the one opening another). */
export function leastRecentlyUsed<T extends { id: string; usedAt: number }>(tabs: Iterable<T>, keep: ReadonlySet<string>): T | undefined {
  let oldest: T | undefined;
  for (const tab of tabs) if (!keep.has(tab.id) && (!oldest || tab.usedAt < oldest.usedAt)) oldest = tab;
  return oldest;
}
