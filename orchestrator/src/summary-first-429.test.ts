/**
 * R3: a one-shot (summary, replay, dreaming) that is the FIRST call to hit a usage limit must
 * record the hold like a mission turn does; otherwise the next automatic request sees an empty
 * cooldown registry and sends another model request into the wall.
 * No provider is reached: `host.spawn` returns a stand-in that prints a 429 result line.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

await import('../tests/helpers/all-backends.js');
const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude');
await mountOfficialProviders();

const { dbApi, db } = await import('./db.js');
const { summarizeMission } = await import('./summary.js');
const { upsertAgent } = await import('./agent.js');
const { getHost } = await import('./host/index.js');

const FAKE = join(mkdtempSync(join(tmpdir(), 'timon-first-429-')), 'fake-cli.mjs');
writeFileSync(FAKE, `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, api_error_status: 429, result: 'usage limit reached' }) + '\\n');
setTimeout(() => process.exit(1), 50);
`);

const host = getHost();
const originalSpawn = host.spawn;
host.spawn = (() => {
  const child = nodeSpawn(process.execPath, [FAKE], { stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
  child.stderr.resume();
  return child;
}) as typeof host.spawn;
after(() => { host.spawn = originalSpawn; });

upsertAgent({
  name: 'summary-first-429',
  system_prompt: 'You are a witness.',
  config: { backend: 'claude', cwd: process.cwd(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
});

test('a one-shot that gets the first 429 records the hold (wrong: the next automatic request sees no cooldown)', async () => {
  db.prepare('DELETE FROM backend_cooldowns').run();
  const id = randomUUID();
  dbApi.createMission(id, 'summary-first-429', 'talk');
  dbApi.insertEvent(id, 'user', { type: 'user', message: { content: 'Please plan the next step.' } });
  dbApi.insertEvent(id, 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text: 'Here is the plan.' }] } });
  await assert.rejects(summarizeMission(id, { llm: { backend: 'claude', model: null } }));
  const row = dbApi.getBackendCooldown('claude');
  assert.ok(row, 'the 429 of the one-shot sidelines the backend');
  assert.equal(row?.kind, 'rate_limit');
});
