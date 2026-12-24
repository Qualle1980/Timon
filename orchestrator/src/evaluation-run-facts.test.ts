/**
 * Facts of one General run from stored mission events. Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-runfacts-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const {
  concurrencyMinutes,
  helperRoleOf,
  helpersFromEvents,
  isBuildingHelper,
  listFinishedRuns,
  readRunFacts,
} = await import('./evaluation-run-facts.js');
const { setMainAgentName } = await import('./main-agent.js');
const { upsertAgent } = await import('./agent.js');

const MIN = 60_000;
const T0 = 1_700_000_000_000;
const GENERAL = 'general-run';
let people = 0;

before(() => {
  upsertAgent({
    name: GENERAL,
    system_prompt: 'general — does nothing.',
    config: { backend: 'claude', cwd: process.env.TIMON_HOME!, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  setMainAgentName(GENERAL);
});

function person(): string {
  people += 1;
  return createTestAccount(dbApi, { email: `run-facts-${people}@example.test`, name: 'P', passwordHash: 'x' }).id;
}

function mission(owner: string, startedAt: number, over: {
  endedAt?: number | null;
  agent?: string;
  channel?: string | null;
  title?: string | null;
  taskId?: string | null;
} = {}): string {
  const id = randomUUID();
  dbApi.createMission(id, over.agent ?? GENERAL, 'conversation', undefined, owner);
  db.prepare(
    `UPDATE missions SET started_at = ?, ended_at = ?, status = ?, source_channel = ?, title = ?, task_id = ? WHERE id = ?`,
  ).run(
    startedAt,
    over.endedAt ?? null,
    over.endedAt != null ? 'completed' : 'running',
    over.channel === undefined ? null : over.channel,
    over.title ?? null,
    over.taskId ?? null,
    id,
  );
  return id;
}

function event(missionId: string, type: string, payload: unknown, at: number): void {
  db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, ?, ?, ?)`)
    .run(missionId, type, at, JSON.stringify(payload));
}

function personMsg(missionId: string, text: string, at: number): void {
  event(missionId, 'user', { type: 'user', message: { role: 'user', content: text } }, at);
}

function helperStart(missionId: string, taskId: string, subagent_type: string, at: number, description = 'Work'): void {
  event(missionId, 'system', {
    subtype: 'task_started',
    task_id: taskId,
    subagent_type,
    description,
    is_backgrounded: true,
  }, at);
}

function helperEnd(missionId: string, taskId: string, at: number, status = 'completed'): void {
  event(missionId, 'system', {
    subtype: 'task_notification',
    task_id: taskId,
    status,
    summary: status,
  }, at);
}

test('helperRoleOf and isBuildingHelper', () => {
  assert.equal(helperRoleOf('helfer'), 'helfer');
  assert.equal(helperRoleOf('frontend-helfer'), 'helfer');
  assert.equal(helperRoleOf('frontend-pruefer'), 'pruefer');
  assert.equal(isBuildingHelper('helfer'), true);
  assert.equal(isBuildingHelper('bauer'), true);
  assert.equal(isBuildingHelper('leser'), false);
  assert.equal(isBuildingHelper('recherche'), false);
});

test('concurrencyMinutes counts overlapping helpers per whole minute', () => {
  const buckets = concurrencyMinutes([
    { startedAt: T0, endedAt: T0 + 2.5 * MIN },
    { startedAt: T0 + MIN, endedAt: T0 + 3 * MIN },
    { startedAt: T0 + MIN, endedAt: T0 + 1.5 * MIN },
  ], T0, T0 + 4 * MIN);
  // minute 0: 1 helper; minute 1: 3; minute 2: 2; minute 3: 0
  assert.equal(buckets.minutesOne, 1);
  assert.equal(buckets.minutesMany, 1);
  assert.equal(buckets.minutesTwo, 1);
  assert.equal(buckets.minutesIdle, 1);
});

test('helpersFromEvents: missing end notification closes at mission end, not failed', () => {
  const spans = helpersFromEvents([
    {
      type: 'system',
      timestamp: T0,
      payload: JSON.stringify({
        subtype: 'task_started', task_id: 'h1', subagent_type: 'helfer', description: 'Build', is_backgrounded: true,
      }),
    },
  ], T0 + 10 * MIN);
  assert.equal(spans.length, 1);
  assert.equal(spans[0]!.endedAt, T0 + 10 * MIN);
  assert.equal(spans[0]!.failed, false);
  assert.equal(spans[0]!.building, true);
});

test('helpersFromEvents: failed notification and Agent/Task tool_use', () => {
  const spans = helpersFromEvents([
    {
      type: 'assistant',
      timestamp: T0,
      payload: JSON.stringify({
        message: {
          content: [{
            type: 'tool_use', id: 'toolu_1', name: 'Task',
            input: { subagent_type: 'helfer', description: 'Edit files' },
          }],
        },
      }),
    },
    {
      type: 'user',
      timestamp: T0 + MIN,
      payload: JSON.stringify({
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'err', is_error: true }],
        },
      }),
    },
    {
      type: 'system',
      timestamp: T0 + 2 * MIN,
      payload: JSON.stringify({
        subtype: 'task_started', task_id: 'bg', subagent_type: 'leser', description: 'Read', is_backgrounded: true,
      }),
    },
    {
      type: 'system',
      timestamp: T0 + 3 * MIN,
      payload: JSON.stringify({
        subtype: 'task_notification', task_id: 'bg', status: 'failed',
      }),
    },
  ], T0 + 10 * MIN);
  assert.equal(spans.length, 2);
  assert.equal(spans[0]!.failed, true);
  assert.equal(spans[0]!.building, true);
  assert.equal(spans[1]!.failed, true);
  assert.equal(spans[1]!.building, false);
});

test('readRunFacts: ended run with building helpers yields measured figures', () => {
  const owner = person();
  const id = mission(owner, T0, { endedAt: T0 + 30 * MIN, title: 'Ship the calculator\nmore' });
  personMsg(id, 'Please build a calculator', T0 + 1_000);
  helperStart(id, 'h1', 'helfer', T0 + 2 * MIN, 'Scaffold');
  helperStart(id, 'h2', 'leser', T0 + 5 * MIN, 'Read docs');
  helperEnd(id, 'h2', T0 + 8 * MIN);
  helperStart(id, 'h3', 'helfer', T0 + 6 * MIN, 'Implement');
  helperEnd(id, 'h1', T0 + 12 * MIN);
  helperEnd(id, 'h3', T0 + 20 * MIN, 'failed');
  event(id, 'assistant', {
    type: 'assistant',
    message: { usage: { input_tokens: 10, cache_read_input_tokens: 90_000 } },
  }, T0 + 10 * MIN);
  db.prepare(
    `INSERT INTO mission_span_totals (mission_id, spans, tools, errors, duration_ms, tokens_in, tokens_out, cost_usd)
     VALUES (?, 1, 10, 2, 1000, 1, 1, 0.5)`,
  ).run(id);
  db.prepare(
    `INSERT INTO turn_usage (id, mission_id, turn_key, event_id, ts, status, cost_usd) VALUES (?, ?, ?, 1, ?, 'reported', ?)`,
  ).run(randomUUID(), id, randomUUID(), T0 + 5 * MIN, 1.25);

  const facts = readRunFacts(id)!;
  assert.ok(facts);
  assert.equal(facts.title, 'Ship the calculator');
  assert.equal(facts.endedAt, T0 + 30 * MIN);
  // The last sign of work is the helper's end; the open chat after it does not count.
  assert.equal(facts.durationMs, 20 * MIN);
  assert.equal(facts.helperCalls, 3);
  assert.equal(facts.failedHelpers, 1);
  assert.equal(facts.helpersByRole.helfer, 2);
  assert.equal(facts.helpersByRole.leser, 1);
  assert.equal(facts.msToFirstBuilder, 2 * MIN);
  assert.equal(facts.personMessages, 1);
  assert.equal(facts.toolErrors, 2);
  assert.equal(facts.costUsd, 1.25);
  assert.equal(facts.peakContext, 90_010);
  assert.ok(facts.minutesIdle !== null);
  const minutes =
    (facts.minutesOne ?? 0) + (facts.minutesTwo ?? 0) + (facts.minutesMany ?? 0) + (facts.minutesIdle ?? 0);
  assert.equal(minutes, 20);
});

test('a running mission is readable but has null end and null minute buckets', () => {
  const owner = person();
  const id = mission(owner, T0);
  helperStart(id, 'h1', 'helfer', T0 + MIN);
  const facts = readRunFacts(id, { now: T0 + 10 * MIN })!;
  assert.equal(facts.endedAt, null);
  assert.equal(facts.durationMs, null);
  assert.equal(facts.minutesIdle, null);
  assert.ok(facts.helperCalls >= 1);
});

test('research-only helpers never make a run; workers and foreign agents neither', () => {
  const owner = person();
  const research = mission(owner, T0, { endedAt: T0 + 10 * MIN });
  helperStart(research, 'r1', 'recherche', T0 + MIN);
  helperEnd(research, 'r1', T0 + 5 * MIN);
  assert.equal(readRunFacts(research), null);

  const talk = mission(owner, T0 + MIN, { endedAt: T0 + 5 * MIN });
  personMsg(talk, 'hello', T0 + MIN + 1);
  assert.equal(readRunFacts(talk), null);

  const worker = mission(owner, T0, { endedAt: T0 + 10 * MIN, channel: 'dispatcher' });
  helperStart(worker, 'h1', 'helfer', T0 + MIN);
  helperEnd(worker, 'h1', T0 + 5 * MIN);
  assert.equal(readRunFacts(worker), null);

  const other = mission(owner, T0, { endedAt: T0 + 10 * MIN, agent: 'coder' });
  helperStart(other, 'h1', 'helfer', T0 + MIN);
  helperEnd(other, 'h1', T0 + 5 * MIN);
  assert.equal(readRunFacts(other), null);
});

test('listFinishedRuns: ended building runs only, oldest first', () => {
  const owner = person();
  const running = mission(owner, T0);
  helperStart(running, 'h1', 'helfer', T0 + MIN);

  const first = mission(owner, T0 + MIN, { endedAt: T0 + 20 * MIN });
  helperStart(first, 'h1', 'helfer', T0 + 2 * MIN);
  helperEnd(first, 'h1', T0 + 10 * MIN);

  const second = mission(owner, T0 + 5 * MIN, { endedAt: T0 + 40 * MIN });
  helperStart(second, 'h1', 'helfer', T0 + 6 * MIN);
  helperEnd(second, 'h1', T0 + 30 * MIN);

  const research = mission(owner, T0, { endedAt: T0 + 50 * MIN });
  helperStart(research, 'r1', 'leser', T0 + MIN);
  helperEnd(research, 'r1', T0 + 10 * MIN);

  const listed = listFinishedRuns(T0);
  assert.ok(listed.includes(first));
  assert.ok(listed.includes(second));
  assert.ok(!listed.includes(running));
  assert.ok(!listed.includes(research));
  assert.ok(listed.indexOf(first) < listed.indexOf(second));
});

test('overlapping helpers: two then three at once', () => {
  const owner = person();
  const id = mission(owner, T0, { endedAt: T0 + 5 * MIN });
  helperStart(id, 'a', 'helfer', T0);
  helperStart(id, 'b', 'helfer', T0 + MIN);
  helperStart(id, 'c', 'leser', T0 + 2 * MIN);
  helperEnd(id, 'a', T0 + 3 * MIN);
  helperEnd(id, 'b', T0 + 4 * MIN);
  helperEnd(id, 'c', T0 + 4 * MIN);
  const facts = readRunFacts(id)!;
  // minutes 0:1, 1:2, 2:3, 3:2; minute 4 is the chat left open
  assert.equal(facts.minutesOne, 1);
  assert.equal(facts.minutesTwo, 2);
  assert.equal(facts.minutesMany, 1);
  assert.equal(facts.minutesIdle, 0);
});

test('time spent waiting for the person is neither idle nor part of the run', () => {
  const owner = person();
  const id = mission(owner, T0, { endedAt: T0 + 600 * MIN });
  personMsg(id, 'Build it', T0);
  helperStart(id, 'a', 'helfer', T0 + MIN);
  // The turn ends while the helper still works; the wait starts when it is done.
  event(id, 'result', { type: 'result' }, T0 + 2 * MIN);
  helperEnd(id, 'a', T0 + 5 * MIN);
  personMsg(id, 'And now this', T0 + 505 * MIN);
  event(id, 'assistant', { type: 'assistant', message: {} }, T0 + 507 * MIN);
  event(id, 'result', { type: 'result' }, T0 + 508 * MIN);
  const facts = readRunFacts(id)!;
  assert.equal(facts.durationMs, 8 * MIN);
  assert.equal(facts.minutesOne, 4);
  // minute 0 before the helper, and the three minutes of the second turn
  assert.equal(facts.minutesIdle, 4);
});

test('one real helper is counted once, shell commands never', () => {
  const owner = person();
  const id = mission(owner, T0, { endedAt: T0 + 60 * MIN });
  const listed = { task_id: 'a1', task_type: 'local_agent', description: 'Build' };
  const started = (task_id: string, over: Record<string, unknown>, at: number): void => event(id, 'system', {
    subtype: 'task_started', task_id, description: 'Build', is_backgrounded: true, ...over,
  }, at);
  // The order the CLI stores: call, background list, start, launch receipt.
  event(id, 'assistant', {
    message: { content: [{ type: 'tool_use', id: 'toolu_a', name: 'Agent', input: { subagent_type: 'bauer', description: 'Build' } }] },
  }, T0 + MIN);
  event(id, 'system', { subtype: 'background_tasks_changed', tasks: [listed] }, T0 + MIN + 1);
  started('a1', { task_type: 'local_agent', subagent_type: 'bauer', tool_use_id: 'toolu_a' }, T0 + MIN + 2);
  event(id, 'user', { message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'launched' }] } }, T0 + MIN + 3);
  started('b1', { task_type: 'local_bash', tool_use_id: 'toolu_b', owned_by_subagent: true }, T0 + 2 * MIN);
  event(id, 'system', { subtype: 'task_notification', task_id: 'b1', status: 'failed' }, T0 + 3 * MIN);
  helperEnd(id, 'a1', T0 + 5 * MIN);
  // Resumed later, then stopped: still the same helper, and not a failure.
  started('a1', { task_type: 'local_agent', subagent_type: 'bauer', tool_use_id: 'toolu_a' }, T0 + 7 * MIN);
  event(id, 'system', { subtype: 'task_updated', task_id: 'a1', patch: { status: 'killed' } }, T0 + 9 * MIN);

  const facts = readRunFacts(id)!;
  assert.equal(facts.helperCalls, 1);
  assert.deepEqual(facts.helpersByRole, { bauer: 1 });
  assert.equal(facts.failedHelpers, 0);
  assert.equal(facts.msToFirstBuilder, MIN + 2);
  assert.equal(facts.durationMs, 9 * MIN);
  assert.equal(facts.minutesMany, 0);
  assert.equal(facts.minutesTwo, 0);
  // minute 0 before the start, 5 and 6 between the two spans
  assert.equal(facts.minutesIdle, 3);
});
