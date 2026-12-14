import assert from 'node:assert/strict';
import test from 'node:test';
import { openSettingsFromAnywhere } from './settings-navigation';

/**
 * Next syncs `useSearchParams` after a history call only when the state handed
 * to it is not its own (`__NA`): given the current entry's state, it skipped
 * the sync and the gear changed the address without opening the dialog.
 */
test('opening the settings never hands Next its own history state', () => {
  const calls: Array<{ data: unknown; url: string }> = [];
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { href: 'http://localhost/cockpit?x=1' },
    history: {
      state: { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: {} },
      pushState(data: unknown, _unused: string, url: string) { calls.push({ data, url }); },
    },
  };
  try {
    openSettingsFromAnywhere();
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
  assert.equal(calls.length, 1);
  assert.equal((calls[0]!.data as { __NA?: boolean } | null)?.__NA, undefined);
  assert.match(calls[0]!.url, /^\/cockpit\?x=1&settings=/);
});
