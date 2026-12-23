/**
 * The evening cleanup beside the General's own open chat: a chat at rest is still a `running` mission,
 * and the step `missions` does not wait for it. The adviser's cleanup must read it the same way,
 * while a chat in the middle of a turn still protects the folder. Real `spawnAgent` with a recording
 * host; the trash is a function that moves into a folder of the test.
 *
 * `npm test -- src/evening-cleanup-idle-general.test.ts`
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { waitUntil } from '../tests/helpers/wait-until.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const BIN = mkdtempSync(join(tmpdir(), 'timon-cleanup-bin-'));
writeFileSync(join(BIN, process.platform === 'win32' ? 'claude.cmd' : 'claude'), '', { mode: 0o755 });
process.env.PATH = `${BIN}${delimiter}${process.env.PATH ?? ''}`;
const PROJECT = mkdtempSync(join(tmpdir(), 'timon-cleanup-work-'));
const BIN_OF_WINDOWS = mkdtempSync(join(tmpdir(), 'timon-cleanup-trash-'));
process.on('exit', () => { for (const dir of [BIN, PROJECT, BIN_OF_WINDOWS]) rmSync(dir, { recursive: true, force: true }); });

const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
const { getHost } = await import('./host/index.js');
const { spawnAgent, upsertAgent, killAgent, liveMissionCount, missionNeedsWorkdayWait } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { runEveningAdviser } = await import('./evening-adviser.js');
const { buildProtectionContext } = await import('./general-path-delete.js');
const { RECENT_MAX_MS } = await import('./own-scratch-list.js');
const { nodeDisk } = await import('./path-delete-rules.js');
await mountOfficialProviders();

upsertAgent({
  name: 'claude.general',
  system_prompt: 'main agent.',
  config: { backend: 'claude', role: 'orchestrator', cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
});
setMainAgentName('claude.general');
setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'evaluation_judge');
setSetting('TIMON_EVALUATION_DAILY_MODEL_CALLS', '100');
setSetting('TIMON_EVENING_ADVISER_ENABLED', 'true');
invalidateSettingsCache();

const missions: string[] = [];
afterEach(async () => {
  for (const id of missions.splice(0)) killAgent(id, { source: 'test' });
  await waitUntil(() => liveMissionCount() === 0, 'the launched missions ended');
});

function fakeChild(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.pid = 4313;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin.resume();
  child.kill = (() => { setImmediate(() => { child.emit('exit', 143); child.emit('close', 143); }); return true; }) as typeof child.kill;
  return child;
}

/** The General's chat, open after an answered message (`rest`) or in the middle of its turn. */
async function chat(rest: boolean): Promise<string> {
  const id = randomUUID();
  const host = getHost();
  const original = host.spawn;
  let child!: ChildProcessWithoutNullStreams;
  host.spawn = (() => (child = fakeChild())) as typeof host.spawn;
  try {
    await spawnAgent('claude.general', 'hello', undefined, { missionId: id, explicitResume: null });
  } finally {
    host.spawn = original;
  }
  missions.push(id);
  if (rest) {
    child.stdout.push(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: `s-${id}`, result: 'ok', duration_ms: 1, num_turns: 1 })}\n`);
    await waitUntil(() => !missionNeedsWorkdayWait(id), 'the chat is at rest');
  }
  return id;
}

function leftover(name: string): string {
  mkdirSync(join(PROJECT, 'cache', 'tmp'), { recursive: true });
  const path = join(PROJECT, 'cache', 'tmp', name);
  writeFileSync(path, 'x'.repeat(10));
  const t = (Date.now() - RECENT_MAX_MS - 60_000) / 1000;
  utimesSync(path, t, t);
  return path;
}

/** The step with the real listing, the real protection and the real reading of "a mission works there"; trash and model are the test's. */
function cleanup() {
  return runEveningAdviser({ stopped: () => false }, {
    agent: () => 'claude.general',
    model: () => 'test-model',
    pathDeps: () => ({
      context: buildProtectionContext, disk: nodeDisk,
      trash: async (items) => items.map((it) => {
        renameSync(it.path, join(BIN_OF_WINDOWS, randomUUID()));
        return { path: it.path, ok: true };
      }),
      preflight: async (items) => items.map((it) => ({ path: it.path, ok: true })),
    }),
    askModel: async (ask) => JSON.stringify({ decisions: [...ask.message.matchAll(/^- \[([^\]]+)\]/gm)].map((m) => ({ id: m[1]!, decision: 'trash', reason: 'a log' })) }),
  });
}

test('the General\'s own chat at rest does not keep the evening cleanup from its work folder', async () => {
  const id = await chat(true);
  assert.equal(dbApi.getMission(id)!.status, 'running', 'the open chat still counts as a running mission');
  const log = leftover('build.log');
  const step = await cleanup();
  assert.equal(existsSync(log), false, step.detail);
  assert.equal(step.result!.leftovers.trashed, 1);
  assert.equal(step.result!.leftovers.busy, 0);
});

test('a chat in the middle of a turn still protects the folder, and the step says what was not looked at', async () => {
  await chat(false);
  rmSync(join(PROJECT, 'cache'), { recursive: true, force: true });
  const log = leftover('working.log');
  const step = await cleanup();
  assert.equal(existsSync(log), true);
  assert.equal(step.result!.leftovers.found, 1);
  assert.equal(step.result!.leftovers.busy, 1);
  assert.match(step.detail, /1 leftover\(s\) not checked, a mission was working in the work folder/);
  assert.notEqual(step.state, 'done');
});
