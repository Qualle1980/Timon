/**
 * P14 S1: `tool_result_get` — the effect, and its wiring through the production
 * host tools (real db under a test home). Each test names the wrong variant it catches.
 */
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';

import '../../test-home.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_HOST_TOOLS_ENABLED = '1';
delete process.env.TIMON_CONTEXT_MODE;

const { dbApi } = await import('../../db.js');
const { invalidateSettingsCache } = await import('../../settings.js');
const { createContextResultStore } = await import('../../context/result-store.js');
const { toolResultGetEffect, toolResultGetTool } = await import('./result-get.js');
const { contextResultStore, createHostToolRegistry, hostToolDescriptors, missionHostTools } = await import('../wiring.js');
import type { HostToolCallRequest, HostToolDescriptor } from '../../backends/types.js';

invalidateSettingsCache();

const temps: string[] = [];
after(() => {
  for (const dir of temps) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  delete process.env.TIMON_HOST_TOOLS_ENABLED;
  delete process.env.TIMON_CONTEXT_MODE;
  invalidateSettingsCache();
});

function setMode(mode: string | undefined): void {
  if (mode === undefined) delete process.env.TIMON_CONTEXT_MODE;
  else process.env.TIMON_CONTEXT_MODE = mode;
  invalidateSettingsCache();
}

function mission(owner: string | null): { id: string; root: string } {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p14-s1-result-')));
  temps.push(root);
  fs.writeFileSync(path.join(root, 'hello.txt'), 'hello from the file');
  const id = randomUUID();
  dbApi.createMission(id, 'p14-result-witness', 'result store');
  dbApi.setMissionCwdOverride(id, root);
  dbApi.setMissionOwner(id, owner);
  return { id, root };
}

const deny = async () => ({ behavior: 'deny' as const, message: 'test denies' });
function toolsFor(missionId: string, contextResults = false) {
  return missionHostTools({ missionId, agentName: 'p14-result-witness', requestPermission: deny, isUnattended: () => false, contextResults });
}

function req(tools: readonly HostToolDescriptor[], name: string, callId: string, input: unknown): HostToolCallRequest {
  const d = tools.find((t) => t.name === name)!;
  return { callId, tool: d.name, version: d.version, schemaHash: d.schemaHash, input };
}

const tick = () => new Promise((r) => setImmediate(r));

test('the effect pages the own snapshot and answers a foreign one with ok:false as a value (wrong: a throw)', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE missions (id TEXT PRIMARY KEY); INSERT INTO missions (id) VALUES ('m1');`);
  const store = createContextResultStore(db);
  const s = store.snapshot({ missionId: 'm1', ownerUserId: 'u1', callId: 'c1', tool: 'file_read', toolClass: 'SAFE', isError: false, output: 'abcdef', now: 1 });
  assert.equal(s.ok, true);
  const r = (s as { ref: string }).ref;
  const own = toolResultGetEffect({ ref: r, offset: 2, length: 2 }, { missionId: 'm1', ownerUserId: 'u1', store, now: 2 });
  assert.equal(own.ok && own.text, 'cd');
  const foreign = toolResultGetEffect({ ref: r }, { missionId: 'm1', ownerUserId: 'u2', store, now: 2 });
  assert.equal(foreign.ok, false);
  assert.equal(toolResultGetTool.class, 'SAFE');
  assert.equal(toolResultGetTool.effect, 'status');
});

test('the default registry is unchanged; tool_result_get is offered only when asked for (wrong: S1 changes the wire)', () => {
  const plain = hostToolDescriptors(createHostToolRegistry()).map((d) => d.name);
  assert.equal(plain.includes('tool_result_get'), false);
  assert.equal(plain.length, 10);
  const withGet = hostToolDescriptors(createHostToolRegistry({ contextResults: true })).map((d) => d.name);
  assert.equal(withGet.includes('tool_result_get'), true);
  const general = hostToolDescriptors(createHostToolRegistry({ readOnly: true, contextResults: true })).map((d) => d.name);
  assert.equal(general.includes('tool_result_get'), true);
  assert.equal(general.includes('file_write'), false);
  assert.equal(toolsFor('none').tools.some((t) => t.name === 'tool_result_get'), false);
});

test('shadow: a successful call is snapshotted as the exact function_call_output string; errors and off mode store nothing', async () => {
  const m = mission('owner-a');
  const tools = toolsFor(m.id);
  setMode('off');
  const offResult = await tools.callTool(req(tools.tools, 'file_read', 'off-1', { path: 'hello.txt' }));
  assert.equal(offResult.ok, true);
  await tick();
  assert.equal(contextResultStore().list(m.id).length, 0, 'off stores nothing');

  setMode('shadow');
  const result = await tools.callTool(req(tools.tools, 'file_read', 'sh-1', { path: 'hello.txt' }));
  assert.equal(result.ok, true);
  const failed = await tools.callTool(req(tools.tools, 'file_read', 'sh-2', { path: 'missing.txt' }));
  assert.equal(failed.ok, false);
  await tick();
  const rows = contextResultStore().list(m.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.call_id, 'sh-1');
  assert.equal(rows[0]!.owner_user_id, 'owner-a');
  // What the plan dialect sends as function_call_output for a successful host call.
  assert.equal(rows[0]!.text, JSON.stringify({ ok: true, output: (result as { output: unknown }).output }));
  setMode(undefined);
});

test('through the wiring, tool_result_get checks mission and owner and never throws (wrong: ref alone is enough)', async () => {
  setMode('shadow');
  const a = mission('owner-a');
  const tools = toolsFor(a.id, true);
  const read = await tools.callTool(req(tools.tools, 'file_read', 'a-1', { path: 'hello.txt' }));
  assert.equal(read.ok, true);
  await tick();
  const r = contextResultStore().list(a.id)[0]!.ref;

  const got = await tools.callTool(req(tools.tools, 'tool_result_get', 'a-2', { ref: r, length: 20 }));
  assert.equal(got.ok, true);
  const page = (got as { output: { ok: boolean; text?: string } }).output;
  assert.equal(page.ok, true);
  assert.equal(page.text, contextResultStore().list(a.id)[0]!.text.slice(0, 20));
  await tick();
  assert.equal(contextResultStore().list(a.id).length, 1, 'a tool_result_get page is not snapshotted again');

  // Another mission of the same owner cannot read it.
  const b = mission('owner-a');
  const bTools = toolsFor(b.id, true);
  const cross = await bTools.callTool(req(bTools.tools, 'tool_result_get', 'b-1', { ref: r }));
  assert.equal(cross.ok, true);
  assert.equal((cross as { output: { ok: boolean } }).output.ok, false);

  // The mission changed owner: the old owner's snapshot is not readable any more.
  dbApi.setMissionOwner(a.id, 'owner-b');
  const moved = await tools.callTool(req(tools.tools, 'tool_result_get', 'a-3', { ref: r }));
  assert.equal(moved.ok, true);
  assert.deepEqual((moved as { output: unknown }).output, {
    ok: false, error: { code: 'not_found', message: 'no stored result under this ref' },
  });
  setMode(undefined);
});
