/**
 * P13 S8 — the General's slim tool list on Timon's MCP (D47/D48). The real stdio servers
 * (`timon-mcp.mjs`, `permission-mcp.mjs`) are started with the environment the daemon gives a
 * General mission; a local listener counts what reaches the daemon. Each test names the wrong
 * variant it catches. The byte counts are printed for the report (tools array, UTF-8).
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import type { AddressInfo } from 'node:net';
import { test, after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generalRouteAllowed } from './general/guard.js';

const MCP = fileURLToPath(new URL('../bin/timon-mcp.mjs', import.meta.url));
const ASK = fileURLToPath(new URL('../bin/permission-mcp.mjs', import.meta.url));
const catalog = await import(pathToFileURL(fileURLToPath(new URL('../bin/timon-mcp-catalog.mjs', import.meta.url))).href) as {
  TOOLS: Array<{ name: string }>;
  runTool(name: string, args: Record<string, unknown>, ctx: unknown): Promise<unknown>;
};
const general = await import(pathToFileURL(fileURLToPath(new URL('../bin/mcp-tools-general.mjs', import.meta.url))).href) as {
  tools: Array<{ name: string }>; GENERAL_READ_TOOLS: readonly string[]; GENERAL_PROPOSAL_TOOLS: readonly string[];
  GENERAL_ONLY_TOOLS: readonly string[];
};

const hits: string[] = [];
const server = http.createServer((req, res) => {
  hits.push(`${req.method} ${req.url}`);
  req.resume();
  req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => server.close());

type Reply = { id: number; result?: { isError?: boolean; content?: Array<{ text: string }>; tools?: Array<{ name: string }> } };

/** Sends the requests one per line, returns the replies by id. */
function session(script: string, env: Record<string, string>, requests: Array<Record<string, unknown>>): Promise<Reply[]> {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env, ...env,
    TIMON_HOME: mkdtempSync(join(tmpdir(), 'timon-mcp-general-profile-')),
    TIMON_API_TOKEN: 'test-token', TIMON_ORCH_URL: base, TIMON_MISSION_ID: 'm-general',
  };
  delete childEnv.TIMON_TRACE_ID;
  if (!('TIMON_MCP_PROFILE' in env)) delete childEnv.TIMON_MCP_PROFILE;
  if (!('TIMON_ASK_NO_PLAN_FORM' in env)) delete childEnv.TIMON_ASK_NO_PLAN_FORM;
  const child = spawn(process.execPath, [script], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    const replies: Reply[] = [];
    const timer = setTimeout(() => { child.kill(); reject(new Error('MCP timeout')); }, 8000);
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const msg = JSON.parse(line) as Reply;
      if (msg.id === undefined) return;
      replies.push(msg);
      if (replies.length === requests.length) { clearTimeout(timer); child.kill(); lines.close(); resolve(replies.sort((a, b) => a.id - b.id)); }
    });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    for (const [i, r] of requests.entries()) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i + 1, ...r }) + '\n');
  });
}

const bytes = (tools: unknown) => Buffer.byteLength(JSON.stringify(tools), 'utf8');
const listOf = async (script: string, env: Record<string, string>) => (await session(script, env, [{ method: 'tools/list' }]))[0]!.result!.tools!;

test('General profile: tools/list holds only the General tools and the closed read list; bytes before/after (wrong: the whole catalog)', async () => {
  const full = await listOf(MCP, {});
  const slim = await listOf(MCP, { TIMON_MCP_PROFILE: 'general' });
  const expected = [...general.tools.map((t) => t.name), ...general.GENERAL_READ_TOOLS, ...general.GENERAL_PROPOSAL_TOOLS].sort();
  assert.deepEqual(slim.map((t) => t.name).sort(), expected);
  // The whole catalog minus the General-only tools (an ordinary mission never sees them).
  assert.equal(full.length, catalog.TOOLS.length - general.GENERAL_ONLY_TOOLS.length);
  const askFull = await listOf(ASK, { TIMON_ASK_FORMS_ONLY: '1' });
  const askSlim = await listOf(ASK, { TIMON_ASK_FORMS_ONLY: '1', TIMON_ASK_NO_PLAN_FORM: '1' });
  assert.deepEqual(askSlim.map((t) => t.name), ['question']);
  console.log(`[p13-s8 bytes] timon tools/list: ${full.length} tools ${bytes(full)} B -> ${slim.length} tools ${bytes(slim)} B; `
    + `timon_ask: ${askFull.length} tools ${bytes(askFull)} B -> ${askSlim.length} tools ${bytes(askSlim)} B`);
  assert.ok(bytes(slim) < bytes(full) / 3);
});

test('an unknown profile lists nothing (wrong: fall back to the whole catalog)', async () => {
  assert.deepEqual(await listOf(MCP, { TIMON_MCP_PROFILE: 'gneral' }), []);
});

test('General profile: a tool outside the list is refused before the daemon; a General tool reaches it (wrong: list-only filter)', async () => {
  hits.length = 0;
  const [refused, allowed] = await session(MCP, { TIMON_MCP_PROFILE: 'general' }, [
    { method: 'tools/call', params: { name: 'kanban_add', arguments: { title: 'x', agent_name: 'y' } } },
    { method: 'tools/call', params: { name: 'general_memory_check', arguments: { planId: 'p', queries: ['abc'] } } },
  ]);
  assert.equal(refused!.result!.isError, true);
  assert.match(refused!.result!.content![0]!.text, /not available/);
  assert.equal(allowed!.result!.isError, undefined, JSON.stringify(allowed));
  assert.deepEqual(hits, ['POST /api/general/evidence/memory']);
  hits.length = 0;
  const [plan] = await session(ASK, { TIMON_ASK_FORMS_ONLY: '1', TIMON_ASK_NO_PLAN_FORM: '1' }, [
    { method: 'tools/call', params: { name: 'kanban_plan', arguments: {} } },
  ]);
  assert.equal(plan!.result!.isError, true);
  assert.deepEqual(hits, [], 'the plan form never reached the daemon');
});

test('every tool of the read list only sends requests guard.ts lets a General mission send (wrong: list a write tool)', async () => {
  for (const name of [...general.GENERAL_READ_TOOLS, ...general.GENERAL_PROPOSAL_TOOLS]) {
    assert.ok(catalog.TOOLS.some((t) => t.name === name), `${name} is in the catalog`);
    const sent: string[] = [];
    const call = async (method: string, path: string) => { sent.push(`${method} ${path}`); return {}; };
    const args = { id: 'x', name: 'x', slug: 'x', agent: 'x', project: 'x', query: 'retry', q: 'retry', mission_id: 'm', path: 'index.md' };
    try { await catalog.runTool(name, args, { call, env: { missionId: 'm', agent: 'a' }, hostFiles: false }); } catch { /* shape errors are fine */ }
    for (const s of sent) {
      const [method, url] = s.split(' ') as [string, string];
      assert.ok(generalRouteAllowed(method, url.split('?')[0]!), `${name} sends ${s}`);
    }
  }
  for (const t of general.tools) {
    const sent: string[] = [];
    const call = async (method: string, path: string) => { sent.push(`${method} ${path}`); return {}; };
    await catalog.runTool(t.name, { planId: 'p' }, { call, env: {}, hostFiles: false });
    for (const s of sent) assert.ok(generalRouteAllowed(s.split(' ')[0]!, s.split(' ')[1]!), `${t.name} sends ${s}`);
  }
});

test('mission_export is offered to the General only, and calls the export route (wrong: every mission lists it)', async () => {
  assert.ok(general.GENERAL_READ_TOOLS.includes('mission_export'));
  const slim = await listOf(MCP, { TIMON_MCP_PROFILE: 'general' });
  assert.ok(slim.some((t) => t.name === 'mission_export'), 'listed in the General profile');
  const full = await listOf(MCP, {});
  assert.ok(!full.some((t) => t.name === 'mission_export'), 'absent from an ordinary mission');
  hits.length = 0;
  const [refused] = await session(MCP, {}, [
    { method: 'tools/call', params: { name: 'mission_export', arguments: { mission_id: 'm-other' } } },
  ]);
  assert.equal(refused!.result!.isError, true);
  assert.deepEqual(hits, [], 'an ordinary mission never reaches the daemon with it');
  const sent: string[] = [];
  const call = async (method: string, path: string) => { sent.push(`${method} ${path}`); return { raw: '{"kind":"end"}' }; };
  const out = await catalog.runTool('mission_export', { mission_id: 'm 1', max_bytes: 4096 }, { call, env: { missionId: 'm' }, hostFiles: false }) as { text?: string };
  assert.deepEqual(sent, ['GET /api/missions/m%201/export?max_bytes=4096']);
  assert.equal(out.text, '{"kind":"end"}');
});
