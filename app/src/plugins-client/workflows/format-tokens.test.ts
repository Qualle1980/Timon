import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatTokensKnown } from './types';

test('a side nobody reported is not read as zero', () => {
  assert.equal(formatTokensKnown(null, null), '—');
  assert.equal(formatTokensKnown(0, null), '—');
  assert.equal(formatTokensKnown(120, null), '≥120');
  assert.equal(formatTokensKnown(1251, null), '≥1.2k');
  assert.equal(formatTokensKnown(19_999, null), '≥19k');
  assert.equal(formatTokensKnown(null, 1_290_000), '≥1.2M');
  assert.equal(formatTokensKnown(0, 0), '0');
  assert.equal(formatTokensKnown(100, 20), '120');
});
