/**
 * Turn usage footer: unknown figures stay a dash, known zeros stay 0.
 * `npm test -- src/components/chat/turn-usage-footer.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { paidPerUse, type BackendCatalog } from '@/lib/backends';
import {
  attachTurnUsage,
  foldOrphanUsage,
  missionFigures,
  sumKnown,
  resultFigures,
  TurnUsageLine,
  turnUsageView,
} from './turn-usage-footer';

test('unknown cost and tokens render as dashes, never $0.00', () => {
  const html = renderToStaticMarkup(createElement(TurnUsageLine, {
    usage: {
      backend: 'codex',
      usedModel: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
    },
    showCost: true,
  }));
  assert.match(html, /codex/);
  assert.match(html, /unknown model/i);
  assert.doesNotMatch(html, /\$0\.00/);
  assert.match(html, /—/);
});

test('known zero cost stays 0', () => {
  const html = renderToStaticMarkup(createElement(TurnUsageLine, {
    usage: {
      backend: 'pi',
      usedModel: 'local',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
    showCost: true,
  }));
  assert.match(html, /\$0\.00/);
  assert.match(html, /local/);
});

test('on a plan the line names tokens and no dollar figure', () => {
  const html = renderToStaticMarkup(createElement(TurnUsageLine, {
    usage: { backend: 'claude', usedModel: 'opus', inputTokens: 1200, outputTokens: 40, costUsd: 0.42 },
    showCost: false,
  }));
  assert.match(html, /1k/);
  assert.doesNotMatch(html, /\$|0\.42/);
});

test('a backend is paid by the piece only when the person added it and it reports no plan quota', () => {
  const cat = {
    default: 'claude',
    backends: [
      { id: 'claude', label: 'Claude', models: [], defaultModel: null, accountUsage: true },
      { id: 'own-key', label: 'Own', models: [], defaultModel: null, custom: true, accountUsage: false },
      { id: 'own-plan', label: 'Plan', models: [], defaultModel: null, custom: true, accountUsage: true },
      { id: 'cli', label: 'CLI', models: [], defaultModel: null },
    ],
  } as unknown as BackendCatalog;
  assert.deepEqual(['claude', 'own-key', 'own-plan', 'cli', 'gone', null].map((b) => paidPerUse(cat, b)), [false, true, false, false, false, false]);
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

test('the mission shows the higher of what the thread added up and what the daemon counted', () => {
  const row = { total_cost_usd: 0.5, tokens_in: 100, tokens_out: 5 };
  assert.deepEqual(missionFigures({ cost: 0.1, tok: 20 }, row), { cost: 0.5, tokens: { in: 100, out: 5 } });
  assert.deepEqual(missionFigures({ cost: 0.6, tok: 200 }, row), { cost: 0.6, tokens: 200 });
  assert.deepEqual(missionFigures({ cost: 0, tok: 0 }, null), { cost: null, tokens: null });
  assert.deepEqual(missionFigures({ cost: 0, tok: 0 }, { tokens_in: 120, tokens_out: null }).tokens, { in: 120, out: null });
  assert.deepEqual(missionFigures({ cost: 0, tok: 0 }, { tokens_in: 0, tokens_out: null }).tokens, { in: 0, out: null });
});

test('a very small charge is not shown as zero', () => {
  const html = renderToStaticMarkup(createElement(TurnUsageLine, {
    usage: { backend: 'pi', usedModel: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0.00004 },
    showCost: true,
  }));
  assert.match(html, /&lt;\$0\.0001/);
});

test('a known zero beside an unknown figure is not a total of zero', () => {
  assert.equal(sumKnown([0, null]), null);
  assert.equal(sumKnown([5, null]), 5);
  assert.equal(sumKnown([0, 0]), 0);
  assert.equal(sumKnown([]), null);
});

const usage = turnUsageView({ backend: 'pi', cost_usd: 1 })!;
type Row = { id: string; role: string; turn?: number; turnUsage?: typeof usage; usageOnly?: boolean };
const orphan = (): Row => ({ id: 'o', role: 'notice' });
const used = (rows: Row[]) => rows.filter((r) => r.turnUsage).map((r) => r.id);

test('the footer goes under the last bubble of its turn, a steered one included', () => {
  const rows: Row[] = [{ id: 'u', role: 'user' }, { id: 'a', role: 'agent', turn: 3 }, { id: 'b', role: 'agent', turn: 3 }];
  assert.deepEqual(used(attachTurnUsage(rows, usage, { turn: 3 }, orphan)), ['b']);
  // The stop moved the counter on before the stopped process had said its last.
  assert.deepEqual(used(attachTurnUsage(rows, usage, { turn: 4, steered: true }, orphan)), ['b']);
  // No bubble: the known figures still show, where the turn ended.
  assert.deepEqual(used(attachTurnUsage(rows, usage, { turn: 4 }, orphan)), ['o']);
  const unknown = turnUsageView({ backend: 'pi' })!;
  assert.equal(attachTurnUsage(rows, unknown, { turn: 4 }, orphan), rows);
  // The media bubble of this very result, never the one of the result before.
  const media: Row[] = [...rows, { id: 'm', role: 'agent', turn: 4 }];
  assert.deepEqual(used(attachTurnUsage(media, usage, { turn: 3, mediaId: 'm' }, orphan)), ['m']);
});

test('an answer cut from its result by a page boundary gets its footer back', () => {
  const head = attachTurnUsage([] as Row[], { ...usage, inputTokens: null, outputTokens: null, costUsd: null }, { turn: 0 }, orphan);
  assert.equal(head.length, 1, 'an unknown one at the head of a page waits for its answer too');
  const page = attachTurnUsage([] as Row[], usage, { turn: 0 }, orphan);
  assert.deepEqual([used(page), page[0]!.usageOnly], [['o'], true]);
  const current: Row[] = [...page, { id: 'u2', role: 'user' }, { id: 'a2', role: 'agent', turn: 1 }];
  const folded = foldOrphanUsage<Row>([{ id: 'u', role: 'user' }, { id: 'a', role: 'agent', turn: 0 }], current);
  assert.deepEqual([used(folded.older), folded.current.map((r) => r.id)], [['a'], ['u2', 'a2']]);
  // An older page that ends on a person's message holds no answer to put it under.
  const none = foldOrphanUsage<Row>([{ id: 'a', role: 'agent', turn: 0 }, { id: 'u', role: 'user' }], current);
  assert.deepEqual([used(none.older), none.current], [[], current]);
});

test('the input figure counts the cached part of the prompt', () => {
  const view = turnUsageView({ backend: 'claude', used_model: 'claude-opus-5-5', input_tokens: 4, cached_read_tokens: 98_000, cache_write_tokens: 1_200, output_tokens: 2_000, cost_usd: 0.4 });
  assert.equal(view?.inputTokens, 99_204);
  assert.equal(turnUsageView({ input_tokens: null, output_tokens: 5 })?.inputTokens, null);
});
