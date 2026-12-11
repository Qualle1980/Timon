/**
 * The General's work plan tools (`bin/mcp-tools-kanban.mjs`, phase 3): each
 * reaches its plan route, and only the General's conversation is offered them.
 * Answers are a short summary unless `plan_get` is called with `full: true`.
 *
 * `npm test -- src/mcp-plan-tools.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadMcpCatalog } from './remote-mcp/catalog.js';

const general = await import(pathToFileURL(fileURLToPath(new URL('../bin/mcp-tools-general.mjs', import.meta.url))).href) as {
  PLAN_TOOLS: readonly string[]; GENERAL_ONLY_TOOLS: readonly string[]; MAIN_CONVERSATION_TOOLS: readonly string[];
};

type Sent = { method: string; path: string; body: unknown };
function recorder(reply: unknown = {}) {
  const sent: Sent[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    sent.push({ method, path, body });
    return typeof reply === 'function' ? (reply as (m: string, p: string, b?: unknown) => unknown)(method, path, body) : reply;
  };
  return { sent, ctx: { call, env: {}, hostFiles: true } };
}

const item = { text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload'], base: 'main' };

/** A fat planItemView-like row the HTTP API would return (briefs, acceptance, …). */
function fatItem(n: number, overrides: Record<string, unknown> = {}) {
  const stages = ['todo', 'in_progress', 'review', 'rework', 'integrate', 'done', 'stuck', 'dropped'] as const;
  const stage = (overrides.stage as string | undefined) ?? stages[(n - 1) % stages.length]!;
  return {
    id: n,
    text: `Package ${n}: deliver the feature with enough words that a title cut at eighty characters is exercised in the compact form`,
    project: 'shop',
    status: 'open',
    notes: `Long brief for the worker.\n\n${'detail '.repeat(80)}`,
    acceptance: ['the first criterion is checkable here', 'the second criterion is checkable too'],
    assignment: { worker: 'shop.coder', model: 'claude', why: 'fits the package size and the project roles' },
    kind: 'code',
    base: 'main',
    stage,
    round: stage === 'todo' ? null : 1,
    max_rounds: 2,
    waiting_on: null,
    reason: null,
    task_id: n % 3 === 0 ? `task-pack-${n}` : null,
    pr_url: null,
    pr_number: null,
    worker: n % 4 === 0 ? 'shop.coder' : null,
    drop_reason: stage === 'dropped' ? 'not needed any more' : null,
    plan_id: 'p1',
    plan_pos: n,
    ...overrides,
  };
}

function fatPlan(count = 12) {
  const items = Array.from({ length: count }, (_, i) => fatItem(i + 1));
  return {
    id: 'p1',
    title: 'Shop work',
    project: 'shop',
    state: 'open' as const,
    goal: 'Ship the shop improvements with a measurable outcome for each package.',
    report: null,
    created_at: 1,
    updated_at: 2,
    items,
    summary: { total: count, done: 1, dropped: 1, stuck: 1, finished: false, settled: false },
  };
}

test('each plan tool calls its route', async () => {
  const { runTool } = await loadMcpCatalog();
  const plan = fatPlan(2);
  const { sent, ctx } = recorder((method, path) => {
    if (method === 'GET' && path === '/api/plans/p1') return { plan, items: plan.items };
    if (method === 'POST' && path.endsWith('/start')) return { task: { id: 't1' }, item: plan.items[0] };
    if (method === 'POST' && path.endsWith('/drop')) return { item: { ...plan.items[1], stage: 'dropped', drop_reason: 'not needed' } };
    if (method === 'POST' && path === '/api/plans') return { plan };
    if (method === 'POST' && path === '/api/plans/p1/items') return { plan };
    if (method === 'GET' && path.startsWith('/api/plans?')) return { plans: [plan] };
    if (method === 'POST' && path.endsWith('/report')) return { plan };
    return {};
  });
  await runTool('plan_submit', { title: 'T', project: 'shop', items: [item] }, ctx);
  await runTool('plan_submit', { plan_id: 'p1', reason: 'one more thing', items: [item] }, ctx);
  await runTool('plan_get', { id: 'p1' }, ctx);
  await runTool('plan_get', { project: 'shop' }, ctx);
  await runTool('plan_item_start', { plan_id: 'p1', item_id: 7, agent_name: 'shop.coder' }, ctx);
  await runTool('plan_item_drop', { plan_id: 'p1', item_id: 7, reason: 'not needed' }, ctx);
  await runTool('plan_report', { plan_id: 'p1', report: '#7 done, review r1 at abc.' }, ctx);
  assert.deepEqual(sent.map((s) => `${s.method} ${s.path}`), [
    'POST /api/plans',
    'POST /api/plans/p1/items',
    'GET /api/plans/p1',
    'GET /api/plans?state=open&project=shop',
    'POST /api/plans/p1/items/7/start',
    'GET /api/plans/p1',
    'POST /api/plans/p1/items/7/drop',
    'GET /api/plans/p1',
    'POST /api/plans/p1/report',
  ]);
  assert.deepEqual(sent[0]!.body, { title: 'T', project: 'shop', items: [item] });
  assert.deepEqual(sent[4]!.body, { agent_name: 'shop.coder' });
});

test('ticket 64: pr_confirmed is passed through by plan_submit and plan_item_start, and only when given', async () => {
  const { runTool } = await loadMcpCatalog();
  const { sent, ctx } = recorder((method: string, path: string) => {
    if (method === 'GET') return { plan: { id: 'p1', title: 'T', project: 'shop', state: 'open', items: [], summary: {} } };
    if (path.endsWith('/start')) return { task: { id: 't1' }, item: { id: 7 } };
    return { plan: { id: 'p1', title: 'T', project: 'shop', state: 'open', items: [], summary: {} } };
  });
  await runTool('plan_submit', { title: 'T', project: 'shop', items: [item], pr_confirmed: true }, ctx);
  await runTool('plan_item_start', { plan_id: 'p1', item_id: 7, agent_name: 'shop.coder', pr_confirmed: true }, ctx);
  await runTool('plan_item_start', { plan_id: 'p1', item_id: 7, agent_name: 'shop.coder' }, ctx);
  const posts = sent.filter((s) => s.method === 'POST');
  assert.equal((posts[0]!.body as Record<string, unknown>).pr_confirmed, true);
  assert.equal((posts[1]!.body as Record<string, unknown>).pr_confirmed, true);
  assert.ok(!('pr_confirmed' in (posts[2]!.body as Record<string, unknown>)));
});

test('the plan tools are General-only, shown in the main conversation', () => {
  for (const name of general.PLAN_TOOLS) {
    assert.ok(general.GENERAL_ONLY_TOOLS.includes(name), `${name} hidden from ordinary missions`);
    assert.ok(general.MAIN_CONVERSATION_TOOLS.includes(name), `${name} offered to the General's conversation`);
  }
});

test('plan_submit returns a compact plan without briefs or acceptance', async () => {
  const { runTool } = await loadMcpCatalog();
  const plan = fatPlan(3);
  const { ctx } = recorder({ plan });
  const out = await runTool('plan_submit', { title: 'T', project: 'shop', items: [item] }, ctx) as {
    plan: { id: string; title: string; project: string; state: string; counts: Record<string, number>; items: Array<Record<string, unknown>> };
  };
  assert.equal(out.plan.id, 'p1');
  assert.equal(out.plan.title, 'Shop work');
  assert.equal(out.plan.project, 'shop');
  assert.equal(out.plan.state, 'open');
  assert.equal(out.plan.counts.todo, 1);
  assert.equal(out.plan.items.length, 3);
  const first = out.plan.items[0]!;
  assert.equal(first.id, 1);
  assert.ok(typeof first.title === 'string' && (first.title as string).length <= 80);
  assert.equal(first.state, 'todo');
  assert.equal('notes' in first, false);
  assert.equal('acceptance' in first, false);
  assert.equal('goal' in out.plan, false);
  assert.equal('summary' in out.plan, false);
});

test('plan_get returns a compact plan; full: true passes the raw body through', async () => {
  const { runTool } = await loadMcpCatalog();
  const plan = fatPlan(4);
  const raw = { plan, items: plan.items };
  const { ctx } = recorder(raw);
  const brief = await runTool('plan_get', { id: 'p1' }, ctx) as { plan: { items: Array<Record<string, unknown>>; counts: Record<string, number> } };
  assert.equal(brief.plan.items.length, 4);
  assert.ok(brief.plan.counts.total === undefined);
  assert.equal('notes' in brief.plan.items[0]!, false);
  const full = await runTool('plan_get', { id: 'p1', full: true }, ctx);
  assert.deepEqual(full, raw);
});

test('plan_get without id returns a compact list of open plans', async () => {
  const { runTool } = await loadMcpCatalog();
  const plan = fatPlan(5);
  const { ctx } = recorder({ plans: [plan] });
  const out = await runTool('plan_get', { project: 'shop' }, ctx) as {
    plans: Array<{ id: string; title: string; project: string; state: string; counts: Record<string, number>; items?: unknown }>;
  };
  assert.equal(out.plans.length, 1);
  assert.equal(out.plans[0]!.id, 'p1');
  assert.equal(out.plans[0]!.title, 'Shop work');
  assert.ok(out.plans[0]!.counts);
  assert.equal(out.plans[0]!.items, undefined);
});

test('plan_item_start returns only the changed item plus plan id/state and counts', async () => {
  const { runTool } = await loadMcpCatalog();
  const plan = fatPlan(3);
  const started = { ...plan.items[0]!, stage: 'in_progress', task_id: 'task-1', worker: 'shop.coder' };
  const { ctx } = recorder((method, path) => {
    if (method === 'POST' && path.endsWith('/start')) return { task: { id: 'task-1', description: 'huge' }, item: started };
    return { plan: { ...plan, items: [started, ...plan.items.slice(1)] }, items: [started, ...plan.items.slice(1)] };
  });
  const out = await runTool('plan_item_start', { plan_id: 'p1', item_id: 1, agent_name: 'shop.coder' }, ctx) as {
    plan_id: string; state: string; counts: Record<string, number>; item: Record<string, unknown>; task?: unknown;
  };
  assert.equal(out.plan_id, 'p1');
  assert.equal(out.state, 'open');
  assert.equal(out.item.id, 1);
  assert.equal(out.item.state, 'in_progress');
  assert.equal(out.item.task_id, 'task-1');
  assert.equal(out.item.worker, 'shop.coder');
  assert.equal(out.task, undefined);
  assert.equal('items' in out, false);
  assert.equal('notes' in out.item, false);
});

test('plan_item_drop returns only the changed item plus plan id/state and counts', async () => {
  const { runTool } = await loadMcpCatalog();
  const plan = fatPlan(3);
  const dropped = { ...plan.items[2]!, stage: 'dropped', drop_reason: 'not needed' };
  const { ctx } = recorder((method, path) => {
    if (method === 'POST' && path.endsWith('/drop')) return { item: dropped };
    return { plan: { ...plan, items: [...plan.items.slice(0, 2), dropped] } };
  });
  const out = await runTool('plan_item_drop', { plan_id: 'p1', item_id: 3, reason: 'not needed' }, ctx) as {
    plan_id: string; state: string; counts: Record<string, number>; item: Record<string, unknown>;
  };
  assert.equal(out.plan_id, 'p1');
  assert.equal(out.item.state, 'dropped');
  assert.equal(out.item.drop_reason, 'not needed');
  assert.ok(out.counts.dropped >= 1);
  assert.equal('items' in out, false);
});

test('errors from call pass through unchanged for the plan tools', async () => {
  const { runTool } = await loadMcpCatalog();
  const boom = Object.assign(new Error('POST /api/plans → 409 plan_too_many_items'), { code: 'plan_too_many_items' });
  const { ctx } = recorder(() => { throw boom; });
  await assert.rejects(() => runTool('plan_submit', { title: 'T', project: 'shop', items: [item] }, ctx), (err: unknown) => {
    assert.equal(err, boom);
    return true;
  });
  await assert.rejects(() => runTool('plan_get', { id: 'p1' }, ctx), (err: unknown) => err === boom);
  await assert.rejects(() => runTool('plan_item_start', { plan_id: 'p1', item_id: 1, agent_name: 'a' }, ctx), (err: unknown) => err === boom);
  await assert.rejects(() => runTool('plan_item_drop', { plan_id: 'p1', item_id: 1, reason: 'nope!' }, ctx), (err: unknown) => err === boom);
});

test('a typical 12-item plan compact answer stays under 3000 characters', async () => {
  const { runTool } = await loadMcpCatalog();
  const plan = fatPlan(12);
  const { ctx } = recorder({ plan, items: plan.items });
  const out = await runTool('plan_get', { id: 'p1' }, ctx);
  const chars = JSON.stringify(out).length;
  assert.ok(chars < 3000, `compact plan was ${chars} chars, want under 3000`);
  const rawChars = JSON.stringify({ plan, items: plan.items }).length;
  assert.ok(rawChars > chars, `raw (${rawChars}) should dwarf compact (${chars})`);
});
