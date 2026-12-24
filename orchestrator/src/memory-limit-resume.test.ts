/**
 * A conversation its Windows job ended at the memory limit says so and goes on
 * by itself, once; a worker and any other exit keep their old path.
 *
 * Fake host: no real CLI, throwaway TIMON_HOME.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { getHost } = await import('./host/index.js');
await import('../tests/helpers/claude-provider.js');
const { waitUntil } = await import('../tests/helpers/wait-until.js');
const { spawnAgent, upsertAgent, setMemoryResumeDelayForTest } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { dbApi } = await import('./db.js');
const { MEMORY_RESUME_WINDOW_MS, endedAtMemoryLimit, mayResumeAfterMemoryEnd } = await import('./memory-limit-resume.js');

const LAUNCHER = 'timon-winfence: outer-job=yes (this launcher runs inside another job)\n';
setMemoryResumeDelayForTest(20);

type Child = ChildProcessWithoutNullStreams & { sent: string };
const children: Child[] = [];
const host = getHost();
host.spawn = (() => {
  const child = new EventEmitter() as Child;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.sent = '';
  child.stdin.on('data', (data: Buffer) => { child.sent += data.toString(); });
  child.kill = (() => true) as Child['kill'];
  children.push(child);
  return child;
}) as typeof host.spawn;

function die(child: Child, code: number, stderr = LAUNCHER): void {
  child.stderr.write(stderr);
  setImmediate(() => child.emit('exit', code));
}

async function conversation(name: string, channel?: string): Promise<{ id: string; child: Child }> {
  upsertAgent({
    name, system_prompt: 'witness', role: 'orchestrator',
    config: { backend: 'claude', cwd: process.env.TIMON_HOME, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  } as Parameters<typeof upsertAgent>[0]);
  const id = await spawnAgent(name, 'build it', channel ? { channel } as Parameters<typeof spawnAgent>[2] : undefined);
  const child = children.at(-1)!;
  child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: `${name}-session` })}\n`);
  await waitUntil(() => !!dbApi.getMission(id)?.session_id, 'the session id');
  return { id, child };
}

const failures = (id: string) => dbApi.listEvents(id).filter((e) => e.type === 'backend_failed')
  .map((e) => JSON.parse(e.payload) as { cause?: string; resuming?: boolean });
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

test('the main conversation goes on by itself, and a second end soon after waits for the person', async () => {
  setMainAgentName('boss');
  const { id, child } = await conversation('boss');
  const before = children.length;
  die(child, 75);
  await waitUntil(() => children.length === before + 1, 'the resumed process');
  assert.deepEqual(failures(id).map((f) => [f.cause, f.resuming]), [['memory_limit', true]]);
  const next = children.at(-1)!;
  await waitUntil(() => next.sent.includes('used more memory'), 'the resume prompt');
  assert.equal(dbApi.getMission(id)?.status, 'running');

  die(next, 75);
  await waitUntil(() => failures(id).length === 2, 'the second end');
  await settle();
  assert.equal(failures(id)[1]!.resuming, false);
  assert.equal(children.length, before + 1, 'no loop');
  assert.equal(dbApi.getMission(id)?.status, 'failed');
});

test('a worker, and a conversation that ended for another reason, are not resumed', async () => {
  setMainAgentName('chief');
  const worker = await conversation('chief', 'routine');
  die(worker.child, 75);
  await waitUntil(() => failures(worker.id).length === 1, 'the worker end');
  assert.deepEqual(failures(worker.id).map((f) => [f.cause, f.resuming]), [['memory_limit', false]]);
  const other = await conversation('chief');
  const before = children.length;
  die(other.child, 1);
  await waitUntil(() => failures(other.id).length === 1, 'the other end');
  await settle();
  assert.equal(failures(other.id)[0]!.cause, undefined);
  assert.equal(children.length, before);
});

test('only the launcher at its limit counts, and only a recent resume holds the next one back', () => {
  assert.equal(endedAtMemoryLimit(75, LAUNCHER), true);
  assert.equal(endedAtMemoryLimit(75, 'try again later'), false);
  assert.equal(endedAtMemoryLimit(1, LAUNCHER), false);
  const at = (timestamp: number, resuming: boolean) => ({ type: 'backend_failed', timestamp, payload: JSON.stringify({ resuming }) });
  const now = 10 * MEMORY_RESUME_WINDOW_MS;
  assert.equal(mayResumeAfterMemoryEnd([at(now - 1000, true)], now), false);
  assert.equal(mayResumeAfterMemoryEnd([at(now - 1000, false)], now), true);
  assert.equal(mayResumeAfterMemoryEnd([at(now - MEMORY_RESUME_WINDOW_MS, true)], now), true);
});
