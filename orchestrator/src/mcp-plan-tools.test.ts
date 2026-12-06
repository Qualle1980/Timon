/**
 * The General's work plan tools (`bin/mcp-tools-kanban.mjs`, phase 3): each
 * reaches its plan route, and only the General's conversation is offered them.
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
function recorder() {
  const sent: Sent[] = [];
  const call = async (method: string, path: string, body?: unknown) => { sent.push({ method, path, body }); return {}; };
  return { sent, ctx: { call, env: {}, hostFiles: true } };
}

const item = { text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload'], base: 'main' };

test('each plan tool calls its route', async () => {
  const { runTool } = await loadMcpCatalog();
  const { sent, ctx } = recorder();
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
    'POST /api/plans/p1/items/7/drop',
    'POST /api/plans/p1/report',
  ]);
  assert.deepEqual(sent[0]!.body, { title: 'T', project: 'shop', items: [item] });
  assert.deepEqual(sent[4]!.body, { agent_name: 'shop.coder' });
});

test('the plan tools are General-only, shown in the main conversation', () => {
  for (const name of general.PLAN_TOOLS) {
    assert.ok(general.GENERAL_ONLY_TOOLS.includes(name), `${name} hidden from ordinary missions`);
    assert.ok(general.MAIN_CONVERSATION_TOOLS.includes(name), `${name} offered to the General's conversation`);
  }
});
