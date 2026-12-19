import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTEXT_COMPACTED_EVENT,
  compactedContextTokens,
  formatCompactedNotice,
  liveStatsAfterContextCompacted,
  parseContextCompacted,
} from './context-compacted';

test('the daemon event name stays context_compacted', () => {
  assert.equal(CONTEXT_COMPACTED_EVENT, 'context_compacted');
});

test('formatCompactedNotice shortens before and after token counts', () => {
  assert.deepEqual(
    formatCompactedNotice({
      reason: 'handoff_threshold',
      before_tokens: 121_000,
      after_tokens: 24_000,
      handoff: 'notes',
    }),
    { before: '121k', after: '24k' },
  );
  assert.deepEqual(
    formatCompactedNotice({
      reason: 'auto_compact',
      before_tokens: 850,
      after_tokens: 400,
      handoff: null,
    }),
    { before: '850', after: '400' },
  );
});

test('formatCompactedNotice keeps only before when after_tokens is null', () => {
  assert.deepEqual(
    formatCompactedNotice({
      reason: 'person',
      before_tokens: 121_000,
      after_tokens: null,
      handoff: null,
    }),
    { before: '121k', after: null },
  );
  assert.equal(formatCompactedNotice(null), null);
  assert.equal(formatCompactedNotice({ reason: 'auto_compact' }), null);
});

test('compactedContextTokens resets the ring only when after_tokens is given', () => {
  assert.equal(
    compactedContextTokens({ reason: 'auto_compact', before_tokens: 100_000, after_tokens: 20_000, handoff: null }),
    20_000,
  );
  assert.equal(
    compactedContextTokens({ reason: 'auto_compact', before_tokens: 100_000, after_tokens: null, handoff: null }),
    null,
  );
  assert.equal(compactedContextTokens({ before_tokens: -1 }), null);
});

test('parseContextCompacted reads the daemon payload shape', () => {
  assert.deepEqual(
    parseContextCompacted({
      reason: 'handoff_threshold',
      before_tokens: 10,
      after_tokens: 2,
      handoff: 'h',
    }),
    { reason: 'handoff_threshold', before_tokens: 10, after_tokens: 2, handoff: 'h' },
  );
  assert.equal(parseContextCompacted({ before_tokens: 'x' }), null);
});

test('after verified → compacted the handoff state is cleared', () => {
  // context_handoff_verified sets generalHandoff: 'running'; compaction must clear it.
  const afterVerified = { generalHandoff: 'running' as const, lastContextTokens: 121_000 };
  assert.deepEqual(
    liveStatsAfterContextCompacted(afterVerified, 24_000),
    { generalHandoff: undefined, lastContextTokens: 24_000 },
  );
  assert.deepEqual(
    liveStatsAfterContextCompacted({ generalHandoff: 'coming' as const }, null),
    { generalHandoff: undefined },
  );
  const idle = { lastContextTokens: 10 };
  assert.equal(liveStatsAfterContextCompacted(idle, null), idle);
});

test('a new-project handoff keeps its own reason instead of becoming an automatic compaction', () => {
  assert.equal(parseContextCompacted({ reason: 'new_project', before_tokens: 90_000, after_tokens: 9_000, handoff: 'h.md' })?.reason, 'new_project');
});
