/**
 * Turn usage footer: unknown figures stay a dash, known zeros stay 0.
 * `npm test -- src/components/chat/turn-usage-footer.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  missionFigures,
  resultCost,
  resultFigures,
  TurnUsageFooter,
  turnUsageView,
} from './turn-usage-footer';

test('unknown cost and tokens render as dashes, never $0.00', () => {
  const html = renderToStaticMarkup(createElement(TurnUsageFooter, {
    usage: {
      backend: 'codex',
      usedModel: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    },
  }));
  assert.match(html, /codex/);
  assert.match(html, /unknown model/i);
  assert.doesNotMatch(html, /\$0\.00/);
  assert.match(html, /—/);
});

test('known zero cost stays 0', () => {
  const html = renderToStaticMarkup(createElement(TurnUsageFooter, {
    usage: {
      backend: 'pi',
      usedModel: 'local',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
  }));
  assert.match(html, /\$0\.00/);
  assert.match(html, /local/);
});

test('the view comes from the daemon alone: absent figures stay null', () => {
  assert.equal(turnUsageView(undefined), null);
  assert.deepEqual(turnUsageView({ backend: 'pi', input_tokens: 0, output_tokens: null, total_cost_usd: 3 }), {
    backend: 'pi', usedModel: null, inputTokens: 0, outputTokens: null, costUsd: null,
  });
});

test('what a result adds to the conversation: its turn, else its report, nothing for an echo', () => {
  const usage = { input_tokens: 7, output_tokens: 2 };
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage, timon_turn_usage: { cost_usd: 1, input_tokens: 5, output_tokens: 1 } }), { cost: 1, inT: 5, outT: 1 });
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage, timon_turn_usage: { cost_usd: null } }), { cost: 0, inT: 0, outT: 0 });
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage }), { cost: 0, inT: 0, outT: 0 });
  assert.deepEqual(resultFigures({}), { cost: 0, inT: 0, outT: 0 });
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage, timon_echo: true }), { cost: 0, inT: 0, outT: 0 });
});

test('what a result cost, for the event views: its turn, else unknown', () => {
  assert.equal(resultCost({ total_cost_usd: 0.3, timon_turn_usage: { cost_usd: 0.2 } }), 0.2);
  assert.equal(resultCost({ total_cost_usd: 0.3, timon_turn_usage: { cost_usd: null } }), null);
  assert.equal(resultCost({ total_cost_usd: 0.3 }), null, 'from before: may be a running total');
  assert.equal(resultCost({}), null);
});

test('the mission shows the higher of what the thread added up and what the daemon counted', () => {
  const row = { total_cost_usd: 0.5, tokens_in: 100, tokens_out: 5 };
  assert.deepEqual(missionFigures({ cost: 0.1, tok: 20 }, row), { cost: 0.5, tokens: { in: 100, out: 5 } });
  assert.deepEqual(missionFigures({ cost: 0.6, tok: 200 }, row), { cost: 0.6, tokens: 200 });
  assert.deepEqual(missionFigures({ cost: 0, tok: 0 }, null), { cost: null, tokens: null });
  assert.deepEqual(missionFigures({ cost: 0, tok: 0 }, { tokens_in: 120, tokens_out: null }).tokens, { in: 120, out: null });
  assert.deepEqual(missionFigures({ cost: 0, tok: 0 }, { tokens_in: 0, tokens_out: null }).tokens, { in: 0, out: null });
});

test('a very small charge is not shown as zero', () => {
  const html = renderToStaticMarkup(createElement(TurnUsageFooter, {
    usage: { backend: 'pi', usedModel: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.00004 },
  }));
  assert.match(html, /&lt;\$0\.0001/);
});
