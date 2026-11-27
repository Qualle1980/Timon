/**
 * P11 S7 — the host tools reach a remote driver through the daemon's real path:
 * spawnAgent -> agent.ts `openMissionSession` -> backends/index.ts
 * `remoteBackendFromProfile` (which rebuilds the host field by field) -> the
 * dialect's `openSession`. The dialect here is the published in-memory
 * template, wrapped only to keep the host it is handed.
 */
import '../test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_HOST_TOOLS_ENABLED = '0';

const { spawnAgent, upsertAgent, killAgent } = await import('../agent.js');
const { dbApi } = await import('../db.js');
const { registerDialect, registerProfile } = await import('../backends/registry.js');
const { invalidateSettingsCache } = await import('../settings.js');
const { memoryDialect } = await import('../../tests/helpers/example-dialects.js') as {
  memoryDialect: import('../backends/types.js').RemoteDialect;
};
type RemoteDialect = import('../backends/types.js').RemoteDialect;
type RemoteSessionHost = import('../backends/types.js').RemoteSessionHost;

const AGENT = 'p11-remote-host-witness';
const OWNER = 'p11-remote-host-test';
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s7-remote-')));
fs.writeFileSync(path.join(root, 'hello.txt'), 'hello from the host');

/** The host each mission's driver was handed, as the driver sees it. */
const hosts = new Map<string, RemoteSessionHost>();
const capturing: RemoteDialect = {
  ...memoryDialect,
  id: 'memory-host-tools',
  openSession: (args) => {
    hosts.set(args.spawn.missionId, args.host);
    return memoryDialect.openSession(args);
  },
};

invalidateSettingsCache();
const disposers = [registerDialect(OWNER, 'memory-host-tools', capturing)];
disposers.push(registerProfile(OWNER, { id: 'memory-host-tools-p', dialect: 'memory-host-tools', label: 'p', defaultModel: null, models: [], env: {} }));
upsertAgent({
  name: AGENT,
  system_prompt: 'You are a witness.',
  config: { backend: 'memory-host-tools-p', cwd: root, skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const spawned: string[] = [];
after(async () => {
  for (const id of spawned) { try { await killAgent(id); } catch { /* already ended */ } }
  for (const dispose of disposers.reverse()) dispose();
  delete process.env.TIMON_HOST_TOOLS_ENABLED;
  invalidateSettingsCache();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

function setSwitch(on: boolean): void {
  process.env.TIMON_HOST_TOOLS_ENABLED = on ? '1' : '0';
  invalidateSettingsCache();
}

async function hostOf(source?: { channel: string }): Promise<{ missionId: string; host: RemoteSessionHost }> {
  const missionId = await spawnAgent(AGENT, 'hello', source, { explicitResume: null, backendOverride: 'memory-host-tools-p' });
  spawned.push(missionId);
  const start = Date.now();
  while (!hosts.has(missionId)) {
    if (Date.now() - start > 5000) assert.fail('the driver was never opened');
    await new Promise((r) => setTimeout(r, 10));
  }
  return { missionId, host: hosts.get(missionId)! };
}

function call(host: RemoteSessionHost, name: string, callId: string, input: unknown) {
  const d = host.tools!.find((t) => t.name === name)!;
  return host.callTool!({ callId, tool: d.name, version: d.version, schemaHash: d.schemaHash, input });
}

test('switch off: the driver\'s host has neither tools nor callTool', async () => {
  // Wrong variant: host tools always attached, whatever the switch says.
  setSwitch(false);
  const { host } = await hostOf();
  assert.equal('callTool' in host, false);
  assert.equal('tools' in host, false);
});

test('switch on: a remote driver lists the tools and file_read returns the file', async () => {
  // Wrong variants: agent.ts not attaching them, or the field-by-field host
  // rebuild in backends/index.ts forgetting tools/callTool.
  setSwitch(true);
  const { host, missionId } = await hostOf();
  assert.equal(typeof host.callTool, 'function');
  assert.ok(host.tools!.some((t) => t.name === 'file_read'));
  const r = await call(host, 'file_read', 'e2e-1', { path: 'hello.txt' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((r as { output: { content: string } }).output.content, 'hello from the host');
  assert.equal(dbApi.getMission(missionId)?.id, missionId);
});

test('an ASK tool in an autonomous mission is unattended_denied and opens no card', async () => {
  // Wrong variant: the card opened for a mission nobody watches (it would only time out).
  setSwitch(true);
  const { host, missionId } = await hostOf({ channel: 'routine' });
  const r = await call(host, 'file_write', 'e2e-w', { path: 'new.txt', content: 'x', expected: { kind: 'absent' } });
  assert.equal(r.ok, false);
  assert.equal((r as { error: { code: string } }).error.code, 'unattended_denied');
  assert.equal(fs.existsSync(path.join(root, 'new.txt')), false);
  const cards = dbApi.listEvents(missionId).filter((e) => e.type === 'permission_request' && e.payload.includes('host_tool:'));
  assert.deepEqual(cards, []);
});

test('P12 S7: the driver\'s host says whether the mission is unattended, whatever the tools switch (chat false, routine true)', async () => {
  // Wrong variants: agent.ts not setting `unattended`, setting it only with the
  // host tools switch on, or backends/index.ts dropping it in the rebuild.
  setSwitch(false);
  const chat = await hostOf();
  assert.equal(chat.host.unattended, false);
  const routine = await hostOf({ channel: 'routine' });
  assert.equal(routine.host.unattended, true);
  setSwitch(true);
  const chatOn = await hostOf();
  assert.equal(chatOn.host.unattended, false);
});
