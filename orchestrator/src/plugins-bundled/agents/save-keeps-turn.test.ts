/**
 * U07d (upstream #78): saving an agent no longer stops a mission mid-turn. The new
 * config reaches a process from its next turn: an idle process is stopped at once
 * (the next turn respawns with --resume), a busy one right after its turn ends.
 * Taking a right away still stops it at once. Fake `host.spawn`, no provider CLI.
 */
import '../../../tests/helpers/all-backends.js';
import '../../test-home.js';
import '../../../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { waitUntil } from '../../../tests/helpers/wait-until.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { getHost } = await import('../../host/index.js');
const { spawnAgent, upsertAgent, sendToAgent, loadConfig } = await import('../../agent.js');
const { backendNames } = await import('../../backends/index.js');
const { clearBackendCooldown } = await import('../../backend-fallback.js');
const { invalidateSettingsCache } = await import('../../settings.js');
const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes } = await import('./routes.js');
const { agentConfigNarrows } = await import('../../users/privileged-overrides.js');
invalidateSettingsCache();

{
  const { mountOfficialProviders } = await import('../../../tests/helpers/official-providers.js');
  await mountOfficialProviders();
}

const TOKEN = 'witness-daemon-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type Fake = { child: ChildProcessWithoutNullStreams; input: string[]; killed: number };
const children: Fake[] = [];
const host = getHost();
const originalSpawn = host.spawn;
host.spawn = (() => {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 4343; child.exitCode = null; child.signalCode = null;
  const entry: Fake = { child, input: [], killed: 0 };
  child.stdin.on('data', (data: Buffer) => entry.input.push(data.toString()));
  child.kill = () => {
    entry.killed += 1;
    if (child.exitCode === null) { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); }
    return true;
  };
  children.push(entry);
  return child;
}) as typeof host.spawn;
test.after(() => { host.spawn = originalSpawn; server.close(); });

const emit = (child: ChildProcessWithoutNullStreams, event: unknown): void => {
  child.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
};
const DONE = { type: 'result', subtype: 'success', is_error: false, result: 'Done.', usage: { input_tokens: 10, output_tokens: 5 } };
const SPEAKS = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] } };

const CONFIG = {
  backend: 'claude', model: 'sonnet', skills: [], mcp_servers: [], memory_scope: 'NONE' as const,
  permission_mode: 'acceptEdits', allowed_tools: ['Read', 'Grep'],
};

/** A running mission of a fresh agent, mid-turn on its first prompt. */
async function busyAgent(name: string): Promise<Fake & { id: string }> {
  for (const backend of backendNames()) clearBackendCooldown(backend);
  upsertAgent({ name, system_prompt: 'Test agent.', config: { cwd: process.env.TIMON_HOME, ...CONFIG } });
  const id = await spawnAgent(name, 'Work on the report.');
  const entry = children.at(-1)!;
  emit(entry.child, { type: 'system', subtype: 'init', session_id: `${name}-session` });
  // The same object: `killed` is counted on it.
  return Object.assign(entry, { id });
}

async function patchConfig(name: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/api/agents/${name}/config`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as Record<string, unknown>;
}

async function save(name: string, config: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/api/agents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ name, system_prompt: 'Test agent.', config: { cwd: process.env.TIMON_HOME, ...CONFIG, ...config } }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return await res.json() as Record<string, unknown>;
}

// Wrong variant caught: the process is stopped at once, the running turn's work is lost (#78).
test('a model change mid-turn lets the turn finish, then stops the process for the next turn', async () => {
  const run = await busyAgent('u07d-model-busy');
  const res = await patchConfig('u07d-model-busy', { model: 'opus' });
  assert.equal(run.killed, 0, 'the running turn is not cut');
  assert.equal(res._killed, 0);
  assert.equal(res._reload_deferred, 1);
  emit(run.child, DONE);
  await waitUntil(() => run.killed > 0, 'the process stops once its turn has ended');
  assert.equal(loadConfig('u07d-model-busy').model, 'opus');
});

// Wrong variant caught: an idle process is left running, the new model never applies.
test('a model change on an idle process stops it at once', async () => {
  const run = await busyAgent('u07d-model-idle');
  emit(run.child, DONE);
  const res = await patchConfig('u07d-model-idle', { model: 'opus' });
  assert.equal(run.killed, 1, 'the idle process is stopped so the next turn respawns');
  assert.equal(res._killed, 1);
  assert.equal(res._reload_deferred, 0);
});

// Wrong variant caught: the turn goes on with a tool the agent no longer has.
test('removing a tool mid-turn stops the process at once', async () => {
  const run = await busyAgent('u07d-tool-removed');
  const res = await patchConfig('u07d-tool-removed', { allowed_tools: ['Read'] });
  assert.equal(run.killed, 1, 'a right taken away applies at once');
  assert.equal(res._killed, 1);
  assert.equal(res._reload_deferred, 0);
});

// Wrong variant caught: adding a tool cuts the running turn.
test('adding a tool mid-turn waits for the end of the turn', async () => {
  const run = await busyAgent('u07d-tool-added');
  const res = await patchConfig('u07d-tool-added', { allowed_tools: ['Read', 'Grep', 'Edit'] });
  assert.equal(run.killed, 0);
  assert.equal(res._reload_deferred, 1);
  emit(run.child, DONE);
  await waitUntil(() => run.killed > 0, 'the process stops once its turn has ended');
});

// Wrong variant caught: the process is stopped at the first `result` while a message
// already written to the CLI still waits for its turn, and that message is lost.
test('a message waiting behind the turn is not lost: the stop waits for its turn too', async () => {
  const run = await busyAgent('u07d-queued');
  assert.equal(await sendToAgent(run.id, 'And add a summary.'), 'delivered');
  assert.ok(run.input.some((line) => line.includes('And add a summary.')), 'the follow-up reached the CLI');
  const res = await patchConfig('u07d-queued', { model: 'opus' });
  assert.equal(res._reload_deferred, 1);
  emit(run.child, DONE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(run.killed, 0, 'the CLI still owes the waiting message its turn');
  emit(run.child, SPEAKS);
  emit(run.child, DONE);
  await waitUntil(() => run.killed > 0, 'the process stops after the waiting turn');
});

// Wrong variant caught: the editor's Save (POST) still stops the process mid-turn.
test('the editor save keeps the turn for a model change', async () => {
  const run = await busyAgent('u07d-save-model');
  const res = await save('u07d-save-model', { model: 'opus' });
  assert.equal(run.killed, 0);
  assert.equal(res._killed, 0);
  assert.equal(res._reload_deferred, 1);
  emit(run.child, DONE);
  await waitUntil(() => run.killed > 0, 'the process stops once its turn has ended');
});

// Wrong variant caught: the editor's Save defers a stricter permission mode to the next turn.
test('the editor save stops the process at once for a stricter permission mode', async () => {
  const run = await busyAgent('u07d-save-mode');
  const res = await save('u07d-save-mode', { permission_mode: 'plan' });
  assert.equal(run.killed, 1);
  assert.equal(res._killed, 1);
  assert.equal(res._reload_deferred, 0);
});

// Wrong variant caught: a narrowing read as a mere change (or the reverse).
test('agentConfigNarrows reads which changes take a right away', () => {
  const was = { ...CONFIG, mcp_servers: ['m1'], excluded_mcp_servers: ['x1'], computer_use: true, computer_use_apps: ['Notepad'], memory_scope: 'AGENT' as const };
  assert.equal(agentConfigNarrows(was, { ...was, model: 'opus', reasoningEffort: 'high' }), false);
  assert.equal(agentConfigNarrows(was, { ...was, allowed_tools: ['Read', 'Grep', 'Edit'] }), false);
  assert.equal(agentConfigNarrows(was, { ...was, permission_mode: 'bypassPermissions' }), false);
  assert.equal(agentConfigNarrows(was, { ...was, permission_mode: 'default' }), true);
  assert.equal(agentConfigNarrows(was, { ...was, allowed_tools: ['Read'] }), true);
  assert.equal(agentConfigNarrows(was, { ...was, disallowed_tools: ['Bash'] }), true);
  assert.equal(agentConfigNarrows(was, { ...was, mcp_servers: [] }), true);
  assert.equal(agentConfigNarrows(was, { ...was, excluded_mcp_servers: ['x1', 'x2'] }), true);
  assert.equal(agentConfigNarrows(was, { ...was, computer_use: false }), true);
  assert.equal(agentConfigNarrows(was, { ...was, computer_use_apps: [] }), true);
  assert.equal(agentConfigNarrows(was, { ...was, memory_scope: 'SESSION' }), true);
  assert.equal(agentConfigNarrows(was, { ...was, memory_scope: 'GLOBAL' }), false);
  assert.equal(agentConfigNarrows(was, { ...was, permission_mode: 'no-such-mode' }), true, 'unsure reads as narrowing');
});
