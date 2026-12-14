import assert from 'node:assert/strict';
import test from 'node:test';
import { costIsPartial, costLabel, parseRecentCost } from './recent-cost';

test('cost label: cents under 100 dollars, whole dollars above, nothing when unknown', () => {
  assert.equal(costLabel({ turns: 3, cost_usd: 1.234, unknown_cost_turns: 0 }), '$1.23');
  assert.equal(costLabel({ turns: 3, cost_usd: 0, unknown_cost_turns: 0 }), '$0.00');
  assert.equal(costLabel({ turns: 90, cost_usd: 123.6, unknown_cost_turns: 0 }), '$124');
  assert.equal(costLabel({ turns: 2, cost_usd: null, unknown_cost_turns: 2 }), null);
  assert.equal(costLabel(null), null);
});

test('a span with turns that reported no cost is a lower bound', () => {
  assert.equal(costIsPartial({ turns: 3, cost_usd: 1, unknown_cost_turns: 1 }), true);
  assert.equal(costIsPartial({ turns: 3, cost_usd: 1, unknown_cost_turns: 0 }), false);
  assert.equal(costIsPartial(undefined), false);
});

test('the daemon answer is taken only in the expected shape', () => {
  const day = { turns: 1, cost_usd: 0.5, unknown_cost_turns: 0 };
  const week = { turns: 4, cost_usd: null, unknown_cost_turns: 4 };
  assert.deepEqual(parseRecentCost({ day, week }), { day, week });
  assert.equal(parseRecentCost({ day }), null);
  assert.equal(parseRecentCost({ day, week: { turns: '4' } }), null);
  assert.equal(parseRecentCost(null), null);
});
