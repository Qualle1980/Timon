// How a failed turn ends, through the real runner and a fake process (P03.1).
import './test-home.js';
import '../tests/helpers/all-backends.js';
import '../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { waitUntil } from '../tests/helpers/wait-until.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
// The quota case would switch to another CLI seconds later, after its fake is gone.
process.env.TIMON_FALLBACK_ENABLED = '0';
// Replays in milliseconds: the policy is the same, the test does not wait 30 s.
process.env.TIMON_TURN_RETRY_BASE_MS = '20';
process.env.TIMON_TURN_RETRIES = '3';
const { getHost } = await import('./host/index.js');
const { spawnAgent, upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { backendNames } = await import('./backends/index.js');
const { clearBackendCooldown } = await import('./backend-fallback.js');
const { invalidateSettingsCache } = await import('./settings.js');
invalidateSettingsCache();

{
  const { mountOfficialProviders, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
  await mountOfficialProviders();
  await stubCodexSignIn();
}

// A replay may outlive the fake of one test: from here on this file never starts a program of the machine.
const leaked: string[] = [];
getHost().spawn = ((command: string) => {
  leaked.push(command);
  throw new Error('this test starts no real program');
}) as ReturnType<typeof getHost>['spawn'];

type TurnEnd = Extract<import('./bus.js').BusEvent, { kind: 'turn_complete' }>;

async function run(backend: 'claude' | 'codex', events: unknown[], exit: number | null): Promise<TurnEnd[]> {
  const host = getHost();
  const original = host.spawn;
  const children: ChildProcessWithoutNullStreams[] = [];
  host.spawn = (() => {
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.pid = 4343; child.exitCode = null; child.signalCode = null;
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); return true; };
    children.push(child);
    return child;
  }) as typeof host.spawn;
  const ends: TurnEnd[] = [];
  let id = '';
  const onBus = (ev: import('./bus.js').BusEvent) => { if (ev.kind === 'turn_complete' && ev.missionId === id) ends.push(ev); };
  bus.on('event', onBus);
  try {
    for (const name of backendNames()) clearBackendCooldown(name);
    const name = `failed-turn-${backend}-${Math.random().toString(36).slice(2, 8)}`;
    upsertAgent({ name, system_prompt: 'Test agent.', config: {
      cwd: process.env.TIMON_HOME, backend, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'acceptEdits',
    } });
    id = await spawnAgent(name, 'Work.');
    const child = children.at(-1)!;
    for (const event of events) child.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
    await waitUntil(() => ends.length > 0, 'the end of the turn');
    if (exit !== null) {
      const seen = ends.length;
      child.exitCode = exit; child.emit('exit', exit); child.emit('close', exit);
      await waitUntil(() => ends.length > seen, 'the end announced by the exit');
    }
    return ends;
  } finally {
    bus.off('event', onBus);
    for (const child of children) if (child.exitCode === null) child.kill();
    for (const name of backendNames()) clearBackendCooldown(name);
    host.spawn = original;
  }
}

const INIT = { type: 'system', subtype: 'init', session_id: 'failed-turn-session' };
const USED = { input_tokens: 10, output_tokens: 5 };

test('a failed result of a live process ends its turn as failed, and can be asked about', { timeout: 60000 }, async () => {
  const ends = await run('claude', [INIT, { type: 'result', subtype: 'success', is_error: true, result: 'Invalid request', usage: USED, duration_ms: 60_000, num_turns: 3 }], null);
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.outcome, 'failed');
  assert.equal(ends[0]!.ended, true);
  assert.equal(ends[0]!.recoverable, true);
});

test('a quota sentence answered without a token is a failure nobody is asked about', { timeout: 60000 }, async () => {
  const ends = await run('claude', [INIT, { type: 'result', subtype: 'success', is_error: false, result: 'Usage limit reached, try again later', usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: 0, duration_ms: 60_000, num_turns: 3 }], null);
  assert.equal(ends[0]!.outcome, 'failed');
  assert.equal(ends[0]!.recoverable, false);
  assert.equal(dbApi.getMission(ends[0]!.missionId)?.interrupted_reason, 'rate_limit', 'never requeued as a kill');
});

test('an ordinary answer about quotas stays a success, without a new field', { timeout: 60000 }, async () => {
  const ends = await run('claude', [INIT, { type: 'result', subtype: 'success', is_error: false, result: 'The quota page shows 429.', usage: USED, duration_ms: 60_000, num_turns: 3 }], null);
  assert.equal(ends[0]!.outcome, undefined);
  assert.equal(ends[0]!.ended, undefined);
});

test('a one-shot process that exits 0 after a failed turn does not announce a completed one', { timeout: 60000 }, async () => {
  const ends = await run('codex', [{ type: 'thread.started', thread_id: 'failed-turn-thread' }, { type: 'turn.started' }, { type: 'turn.failed', error: { message: 'invalid request: unsupported parameter' } }], 0);
  assert.ok(ends.length >= 2, String(ends.length));
  assert.deepEqual(ends.map((e) => e.outcome), ends.map(() => 'failed'));
  assert.equal(ends.filter((e) => e.ended).length, 1, 'the pilot is told once');
});

test('no replay left the fakes of this file', async () => {
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(leaked, []);
});
