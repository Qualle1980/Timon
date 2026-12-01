import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { fallbackExtraRows } from './fallback-settings';
import { placeSetting } from '@/lib/settings-layout';

// The fallback tab's own pane draws six keys; every other row placed there had no screen
// (30.11.: "Denied providers" could not be cleared from the app at all).
test('fallback tab: rows the pane does not draw are kept as plain rows', () => {
  const rows = [
    'TIMON_PREFERRED_BACKEND', 'TIMON_FALLBACK_ENABLED', 'TIMON_FALLBACK_BACKEND', 'TIMON_FALLBACK_MODEL',
    'TIMON_FALLBACK_COOLDOWN_MS', 'TIMON_BACKEND_EXHAUSTED_COOLDOWN_MS',
    'TIMON_DENIED_BACKENDS', 'TIMON_BACKGROUND_MODEL_CALLS', 'TIMON_REVIEW_INDEPENDENT_PROVIDER',
  ].map((key) => ({ key, group: 'LLM fallback', advanced: false }));
  for (const row of rows) assert.deepEqual(placeSetting(row), { category: 'models', tab: 'fallback' }, row.key);
  assert.deepEqual(
    fallbackExtraRows(rows).map((row) => row.key),
    ['TIMON_DENIED_BACKENDS', 'TIMON_BACKGROUND_MODEL_CALLS', 'TIMON_REVIEW_INDEPENDENT_PROVIDER'],
  );
});
