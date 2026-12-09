/**
 * Compact MCP answers for the General (context fix): kanban_get / kanban_update /
 * task_integrate / plan_report / project_list default short; `full: true` keeps
 * the raw body. kanban_update `instructions` appends under the General heading.
 *
 * `npm test -- --test-concurrency=2 src/mcp-ctx-tools.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadMcpCatalog } from './remote-mcp/catalog.js';

type Sent = { method: string; path: string; body?: unknown };

function recorder(reply: unknown = {}) {
  const sent: Sent[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    sent.push({ method, path, body });
    return typeof reply === 'function'
      ? (reply as (m: string, p: string, b?: unknown) => unknown)(method, path, body)
      : reply;
  };
  return { sent, ctx: { call, env: {}, hostFiles: true } };
}

const FAT_TASK = {
  id: 't1',
  title: 'Fix the list',
  status: 'BLOCKED',
  type: 'code',
  kind: null,
  agent_name: 'shop.coder',
  project: 'shop',
  description: 'x'.repeat(4_000),
  review_brief: 'y'.repeat(2_000),
  done_comment: `verdict: changes_requested\n${'detail '.repeat(400)}`,
  blocked_reason: 'waits for the General',
  branch_name: 'fix/list',
  merged_commit_sha: null,
  reviewed_commit_sha: 'abc1234',
  iteration: 2,
  priority: 3,
  deps: '[]',
  created_at: 1,
  updated_at: 2,
  effective_backend: 'claude',
  attachments: [{ id: 'a1', name: 'f.txt', size: 12, type: 'text/plain' }],
  pending_permission: null,
  chain_stage: 'review',
  round: 1,
  max_rounds: 2,
  landing_state: 'handed_in',
};

test('kanban_get schema declares full; compact drops description and truncates done_comment', async () => {
  const { TOOLS, runTool } = await loadMcpCatalog();
  const tool = TOOLS.find((t) => t.name === 'kanban_get') as { inputSchema: { properties: Record<string, unknown> } };
  assert.ok(tool.inputSchema.properties.full, 'full argument');
  const { ctx } = recorder({ task: FAT_TASK });
  const brief = await runTool('kanban_get', { id: 't1' }, ctx) as Record<string, unknown>;
  assert.equal(brief.id, 't1');
  assert.equal(brief.title, 'Fix the list');
  assert.equal(brief.status, 'BLOCKED');
  assert.equal(brief.type, 'code');
  assert.equal(brief.agent, 'shop.coder');
  assert.equal(brief.verdict, 'changes_requested');
  assert.equal(brief.branch, 'fix/list');
  assert.equal(brief.sha, 'abc1234');
  assert.equal(brief.iteration, 2);
  assert.equal(brief.project, 'shop');
  assert.equal(brief.blocked_reason, 'waits for the General', 'the General decides on the block');
  assert.equal(brief.chain_stage, 'review');
  assert.equal(brief.round, 1);
  assert.equal(brief.max_rounds, 2);
  assert.equal(brief.landing_state, 'handed_in');
  assert.equal('description' in brief, false);
  assert.equal('review_brief' in brief, false);
  assert.equal('attachments' in brief, false);
  assert.equal('effective_backend' in brief, false);
  assert.ok(typeof brief.done_comment === 'string');
  assert.ok((brief.done_comment as string).length <= 1500 + 40);
  assert.match(brief.done_comment as string, /\(full: true for all\)/);
  const full = await runTool('kanban_get', { id: 't1', full: true }, ctx);
  assert.deepEqual(full, FAT_TASK);
});

test('kanban_update returns { id, status }; instructions append under the General heading and unblock BLOCKED', async () => {
  const { TOOLS, runTool } = await loadMcpCatalog();
  const tool = TOOLS.find((t) => t.name === 'kanban_update') as { inputSchema: { properties: Record<string, unknown> } };
  assert.ok(tool.inputSchema.properties.instructions);
  assert.ok(tool.inputSchema.properties.full);
  const heading = `## The General's instructions`;
  const existing = `Mission brief.\n\n${heading}\n(placeholder)\n`;
  const { sent, ctx } = recorder((method, path, body) => {
    if (method === 'GET' && path === '/api/tasks/t1') {
      return { task: { ...FAT_TASK, description: existing, status: 'BLOCKED' } };
    }
    if (method === 'PUT' && path === '/api/tasks/t1') {
      return { task: { id: 't1', status: body?.status ?? 'PENDING', description: body?.description } };
    }
    return {};
  });
  const out = await runTool('kanban_update', { id: 't1', instructions: 'Fix the empty state only.' }, ctx) as {
    id: string; status: string;
  };
  assert.deepEqual(out, { id: 't1', status: 'PENDING' });
  const put = sent.find((s) => s.method === 'PUT');
  assert.ok(put);
  const desc = (put!.body as { description: string; status: string }).description;
  assert.ok(desc.startsWith(existing.trimEnd()));
  assert.match(desc, /Fix the empty state only\./);
  assert.equal((desc.match(new RegExp(heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) ?? []).length, 1);
  assert.equal((put!.body as { status: string }).status, 'PENDING');
  // Second append keeps the earlier instructions.
  const again = recorder((method, path, body) => {
    if (method === 'GET') return { task: { ...FAT_TASK, description: desc, status: 'BLOCKED' } };
    return { task: { id: 't1', status: 'PENDING', description: body?.description } };
  });
  await runTool('kanban_update', { id: 't1', instructions: 'Also cover mobile.' }, again.ctx);
  const desc2 = (again.sent.find((s) => s.method === 'PUT')!.body as { description: string }).description;
  assert.match(desc2, /Fix the empty state only\./);
  assert.match(desc2, /Also cover mobile\./);
  const full = await runTool('kanban_update', { id: 't1', title: 'x', full: true }, recorder({
    task: { id: 't1', status: 'PENDING', title: 'x', description: 'huge' },
  }).ctx);
  assert.equal((full as { description: string }).description, 'huge');
});

test('task_integrate and plan_report return compact shapes; full: true keeps the raw body', async () => {
  const { runTool } = await loadMcpCatalog();
  const integrateRaw = {
    task: { id: 'm1', description: 'z'.repeat(3_000), status: 'DONE' },
    sha: 'deadbeef',
    base: 'main',
    branch: 'fix/x',
    published: true,
    note: 'on the plan PR',
  };
  const { ctx: iCtx } = recorder(integrateRaw);
  const iBrief = await runTool('task_integrate', { id: 'm1', summary: 'lands the list fix' }, iCtx) as Record<string, unknown>;
  assert.equal(iBrief.sha, 'deadbeef');
  assert.equal(iBrief.published, true);
  assert.equal(iBrief.note, 'on the plan PR');
  assert.equal('task' in iBrief, false);
  assert.deepEqual(await runTool('task_integrate', { id: 'm1', summary: 'x', full: true }, iCtx), integrateRaw);

  const plan = {
    id: 'p1', title: 'Shop', project: 'shop', state: 'closed',
    report: 'all done', items: Array.from({ length: 8 }, (_, i) => ({ id: i + 1, text: `p${i}`, notes: 'n'.repeat(200) })),
  };
  const { ctx: pCtx } = recorder({ plan });
  assert.deepEqual(await runTool('plan_report', { plan_id: 'p1', report: 'every package landed with evidence enough.' }, pCtx), {
    id: 'p1', state: 'closed',
  });
  assert.deepEqual(
    await runTool('plan_report', { plan_id: 'p1', report: 'every package landed with evidence enough.', full: true }, pCtx),
    { plan },
  );
});

test('project_list returns slug, name, cwd only unless full: true', async () => {
  const { TOOLS, runTool } = await loadMcpCatalog();
  const tool = TOOLS.find((t) => t.name === 'project_list') as { inputSchema: { properties: Record<string, unknown> } };
  assert.ok(tool.inputSchema.properties.full);
  const projects = [
    { slug: 'shop', name: 'Shop', cwd: 'D:/shop', color: '#fff', speech: 'long', kind: 'app', status: 'active' },
    { slug: 'ops', name: 'Ops', cwd: 'D:/ops', icon: 'x' },
  ];
  const { ctx } = recorder({ projects });
  assert.deepEqual(await runTool('project_list', {}, ctx), [
    { slug: 'shop', name: 'Shop', cwd: 'D:/shop' },
    { slug: 'ops', name: 'Ops', cwd: 'D:/ops' },
  ]);
  assert.deepEqual(await runTool('project_list', { full: true }, ctx), projects);
});

test('vault_search defaults to limit 5; an explicit limit is kept', async () => {
  const { TOOLS, runTool } = await loadMcpCatalog();
  const tool = TOOLS.find((t) => t.name === 'vault_search') as { description: string; inputSchema: { properties: Record<string, unknown> } };
  assert.ok(tool.description.length < 900, `vault_search description is ${tool.description.length} chars`);
  const { sent, ctx } = recorder({ hits: [] });
  await runTool('vault_search', { query: 'git workflow' }, ctx);
  await runTool('vault_search', { query: 'git workflow', limit: 12 }, ctx);
  assert.match(sent[0]!.path, /[?&]limit=5(?:&|$)/);
  assert.match(sent[1]!.path, /[?&]limit=12(?:&|$)/);
});

test('task_integrate and agent_create descriptions stay short', async () => {
  const { TOOLS } = await loadMcpCatalog();
  const integrate = TOOLS.find((t) => t.name === 'task_integrate')!;
  const create = TOOLS.find((t) => t.name === 'agent_create')!;
  assert.ok((integrate.description ?? '').length < 450, `task_integrate ${integrate.description?.length}`);
  assert.ok((create.description ?? '').length < 280, `agent_create ${create.description?.length}`);
  assert.match(integrate.description ?? '', /waiting_for_person|MERGE-ANSWER/);
  assert.match(integrate.description ?? '', /do not ask first/i);
  assert.match(create.description ?? '', /agents:manage/);
  assert.match(create.description ?? '', /REGISTERED project/i);
});
