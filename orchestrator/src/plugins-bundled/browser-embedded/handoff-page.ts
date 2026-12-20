/**
 * The page work of a browser handoff, through the desktop's ordinary commands. Every function runs
 * inside the profile's command queue.
 *
 * Before the person types (`presentHandoffPage`): the right tab in front and, for a sign-in, a
 * fresh document, so no script an agent put there is left to read the keys.
 * Before an agent comes back (`clearTypedSecrets`): no password or code stays in a field.
 */
import { randomUUID } from 'node:crypto';
import type { BrowserHandoffRow } from '../../browser-handoffs.js';
import { apiError } from '../../api-error.js';
import { NativeBrowserError, type callNativeBrowser } from '../../native-browser-provider.js';

type Call = typeof callNativeBrowser;
type Tab = { id: string; url: string };
type Status = { running?: boolean; tabs?: Tab[]; activeTabId?: string | null };
export type HandoffPageTiming = { reloadMs: number; pollMs: number };
const TIMING: HandoffPageTiming = { reloadMs: 8_000, pollMs: 150 };

const human = (action: string, data: Record<string, unknown> = {}) => ({ ...data, action, commandActor: 'human' });
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const originOf = (url: string): string | null => { try { return new URL(url).origin; } catch { return null; } };
const isPage = (url: string): boolean => /^https?:/i.test(url);

async function evaluate(call: Call, profileId: string, expression: string): Promise<unknown> {
  return (await call(profileId, human('evaluate', { expression })) as { result?: unknown } | null)?.result;
}

/** The same address in a tab that never ran anything: what a page refusing to unload cannot avoid. */
async function replaceTab(call: Call, profileId: string, tab: Tab): Promise<void> {
  await call(profileId, human('newTab', { url: tab.url }));
  await call(profileId, human('closeTab', { tabId: tab.id }));
}

/**
 * Reloads the active tab and proves it: a page may hold an unload back, and then the old document,
 * with whatever script it carries, would still be the one the person types into.
 */
async function freshDocument(call: Call, profileId: string, tab: Tab, timing: HandoffPageTiming): Promise<void> {
  const mark = `__h${randomUUID().replaceAll('-', '')}`;
  try {
    await evaluate(call, profileId, `(Object.defineProperty(window, '${mark}', { value: 1 }), true)`);
    await call(profileId, human('reload'));
    for (const until = Date.now() + timing.reloadMs; Date.now() < until;) {
      await pause(timing.pollMs);
      // Between two documents there is nothing to evaluate in: ask again.
      if (await evaluate(call, profileId, `'${mark}' in window`).catch(() => null) === false) return;
    }
  } catch { /* A page that cannot even be asked (a dialog is open) is replaced. */ }
  await replaceTab(call, profileId, tab);
}

/** Brings the page the person is needed on to the front, without leftovers for a sign-in. */
export async function presentHandoffPage(row: BrowserHandoffRow, call: Call, timing: HandoffPageTiming = TIMING): Promise<void> {
  const status = await call(row.profile_id, human('start'), { timeoutMs: 85_000 }) as Status;
  const tabs = status.tabs ?? [];
  // The page may have moved on by itself since the request (a redirect): the same site still counts.
  const tab = tabs.find((t) => t.id === row.tab_id && originOf(t.url) === originOf(row.url)) ?? tabs.find((t) => t.url === row.url);
  if (!tab) { await call(row.profile_id, human('newTab', { url: row.url })); return; }
  if (status.activeTabId !== tab.id) await call(row.profile_id, human('activateTab', { tabId: tab.id }));
  if (row.kind === 'sign_in') await freshDocument(call, row.profile_id, tab, timing);
}

/** Empties password, code and card fields, also in open shadow roots and frames of the same site. */
export const CLEAR_SECRETS_SCRIPT = `(() => {
  const secret = /pass(word|wd|code|phrase)?|pwd|otp|one-?time|2fa|mfa|totp|cvc|cvv|card-?num|cc-(number|csc)/i;
  const clear = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) clear(el.shadowRoot);
      if (el.tagName === 'IFRAME') { try { if (el.contentDocument) clear(el.contentDocument); } catch { /* another site */ } }
      if (el.tagName !== 'INPUT' || !el.value || ['hidden', 'submit', 'button', 'checkbox', 'radio'].includes(el.type)) continue;
      if (el.type === 'password' || secret.test([el.autocomplete, el.name, el.id].join(' '))) el.value = '';
    }
  };
  clear(document);
  return true;
})()`;

/**
 * Clears what the person may have left typed, in every tab, and puts the tab they were on back in
 * front. A tab that cannot be cleared (a hung page, an open dialog) is replaced by a fresh one at
 * the same address: an agent never gets it as it was.
 */
export async function clearTypedSecrets(profileId: string, call: Call, timing: HandoffPageTiming = TIMING): Promise<void> {
  const status = await call(profileId, human('status')) as Status;
  if (!status.running) return;
  const front = status.activeTabId ?? null;
  let active = front;
  let frontReplaced = false;
  const pages = (status.tabs ?? []).filter((tab) => isPage(tab.url));
  // The front tab last: it is then the active one again without another switch.
  pages.sort((a, b) => Number(a.id === front) - Number(b.id === front));
  for (const tab of pages) {
    if (active !== tab.id) { await call(profileId, human('activateTab', { tabId: tab.id })); active = tab.id; }
    let cleared = false;
    // Signing in usually navigates: right after the click there may be no document for a moment.
    for (let attempt = 0; attempt < 3 && !cleared; attempt++) {
      if (attempt) await pause(timing.pollMs * 2);
      cleared = await evaluate(call, profileId, CLEAR_SECRETS_SCRIPT).catch(() => false) === true;
    }
    if (cleared) continue;
    await replaceTab(call, profileId, tab);
    active = null;
    if (tab.id === front) frontReplaced = true;
  }
  if (front && !frontReplaced && active !== front) await call(profileId, human('activateTab', { tabId: front }));
}

const LOG_ITEMS: Record<string, { items: string; id: string; get: string }> = {
  consoleList: { items: 'messages', id: 'msgid', get: 'consoleGet' },
  networkList: { items: 'requests', id: 'reqid', get: 'networkGet' },
};

const after = (entry: unknown, until: number): boolean => {
  const at = (entry as { timestamp?: unknown } | null)?.timestamp;
  return typeof at === 'number' && at > until;
};

/**
 * The browser's console and network log goes on while the person signs in, and a request keeps the
 * form it sent. An agent reads only what came after `until`. Entries are in order of time, and a
 * list carries no time of its own: the first readable one is found by asking for a few of them.
 */
export async function withoutPrivateLog(action: string, result: unknown, profileId: string, until: number, call: Call): Promise<unknown> {
  if (!until) return result;
  if (action === 'consoleGet' || action === 'networkGet') {
    if (after(result, until)) return result;
    throw new NativeBrowserError(apiError('browser_log_private', 'This entry is from before the person finished in the browser and is not shown. Reload the page to record new ones.'), 403);
  }
  const list = LOG_ITEMS[action];
  const items = list && (result as Record<string, unknown> | null)?.[list.items];
  if (!list || !Array.isArray(items)) return result;
  const readable = async (index: number): Promise<boolean> => {
    const id = (items[index] as Record<string, unknown>)[list.id];
    return after(await call(profileId, { action: list.get, [list.id]: id, commandActor: 'agent' }).catch(() => null), until);
  };
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (await readable(middle)) high = middle; else low = middle + 1;
  }
  return { ...(result as object), [list.items]: items.slice(low) };
}
