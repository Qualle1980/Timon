/**
 * Turn usage footer: unknown figures stay a dash, known zeros stay 0.
 * `npm test -- src/components/chat/turn-usage-footer.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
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
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage, timon_turn_usage: { cost_usd: 1 } }), { cost: 1, inT: 7, outT: 2 });
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage, timon_turn_usage: { cost_usd: null } }), { cost: 0, inT: 7, outT: 2 });
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage }), { cost: 3, inT: 7, outT: 2 });
  assert.deepEqual(resultFigures({}), { cost: 0, inT: 0, outT: 0 });
  assert.deepEqual(resultFigures({ total_cost_usd: 3, usage, timon_echo: true }), { cost: 0, inT: 0, outT: 0 });
});
