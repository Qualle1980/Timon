/**
 * P15 follow-up (Codex pr71codex-merge, High): every turn of a review mission asks the
 * independence rule again. The agent's model can be repointed between two turns, and the next
 * turn would then judge the code on its builder's own vendor. Asserted here: the turn is refused
 * before any process, the mission says why, and the refusal is no crash (no requeue budget).
 *
 * Witness CLI, throwaway TIMON_HOME.
 */
import '../tests/helpers/all-backends.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-review-independence-turn-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
await import('../tests/helpers/paid-license.js');

const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude', 'grok');
await mountOfficialProviders();
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());
const { upsertAgent, respawnWithResume, sendToAgent, spawnAgent, killAgent, ReviewNotIndependentError } = await import('./agent.js');
const { db, dbApi } = await import('./db.js');
const { lastMissionError, reconcileOrphanedTasks } = await import('./dispatcher.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');

let launches = 0;
const SCRIPT = `
const out = (e) => console.log(JSON.stringify(e));
out({ type: 'system', payload: { subtype: 'init', session_id: 'review-turn-session' } });
out({ type: 'result', payload: { subtype: 'success', is_error: false, result: 'ok' } });
setInterval(() => {}, 1000);
`;
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: true,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    launches++;
    return { cmd: WITNESS_CLI, args: ['-e', SCRIPT], cwd: opts.cfg.cwd, initialStdin: null, env: {} };
  },
  writeUserInput(proc, text) { proc.stdin.write(`${text.replace(/\n/g, ' ')}\n`); },
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
const OWNER = 'review-independence-turn-test';
// A gateway: no brand of its own, the model it runs names the vendor.
const disposers = [
  registerDialect(OWNER, 'review-gateway', dialect),
  registerProfile(OWNER, {
    id: 'review-gateway', dialect: 'review-gateway', label: 'Gateway', vendor: 'Test', custom: true,
    defaultModel: null, models: [{ slug: 'grok-4.6', label: 'Grok' }, { slug: 'claude-sonnet-4.6', label: 'Claude' }],
  } as never),
  // A gateway branded xAI whose catalog default is an Anthropic model: the spawn runs that default.
  registerProfile(OWNER, {
    id: 'review-gateway-xai', dialect: 'review-gateway', label: 'Gateway xAI', vendor: 'Test', custom: true, brand: 'xai',
    defaultModel: 'claude-sonnet-4.6', models: [{ slug: 'claude-sonnet-4.6', label: 'Claude' }],
  } as never),
  // A one-shot CLI: between two turns the review mission has no process, a send respawns it.
  registerDialect(OWNER, 'review-oneshot', { ...dialect, persistentProcess: false }),
  registerProfile(OWNER, {
    id: 'review-oneshot', dialect: 'review-oneshot', label: 'One-shot', vendor: 'Test', custom: true,
    defaultModel: null, models: [{ slug: 'grok-4.6', label: 'Grok' }, { slug: 'claude-sonnet-4.6', label: 'Claude' }],
  } as never),
];
const missions: string[] = [];
after(() => {
  for (const id of missions) killAgent(id, { source: 'test' });
  for (const dispose of disposers.reverse()) dispose();
});

const cwd = mkdtempSync(join(tmpdir(), 'timon-review-independence-turn-cwd-'));

function reviewer(name: string, model: string | undefined, backend = 'review-gateway'): void {
  upsertAgent({
    name,
    system_prompt: 'You are a witness.',
    config: { backend, ...(model ? { model } : {}), cwd, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
  });
}

/** Code written by an Anthropic model, and a resumable review mission of `agent` on it. */
function reviewMission(agent: string): { missionId: string; reviewId: string } {
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'code', 'coder', { type: 'code' });
  dbApi.setTaskVerificationMeta(codeId, 1, codeId);
  const builder = randomUUID();
  dbApi.createMission(builder, 'coder', 'write it');
  db.prepare('UPDATE missions SET task_id = ?, backend_override = ?, model_override = ? WHERE id = ?').run(codeId, 'claude', 'sonnet', builder);
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review', agent, { type: 'review', deps: [codeId] });
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  const missionId = randomUUID();
  dbApi.createMission(missionId, agent, 'review it');
  db.prepare('UPDATE missions SET task_id = ? WHERE id = ?').run(reviewId, missionId);
  dbApi.setMissionSession(missionId, 'review-turn-session');
  dbApi.finishMission(missionId, 'failed', 1, 'killed');
  dbApi.assignTaskMission(reviewId, missionId);
  missions.push(missionId);
  return { missionId, reviewId };
}

test('a review turn on another vendor than the code still launches', async () => {
  const agent = 'review-turn-grok';
  reviewer(agent, 'grok-4.6');
  const { missionId } = reviewMission(agent);
  const before = launches;
  await respawnWithResume(missionId, 'Continue.');
  assert.equal(launches, before + 1);
});

test('agent repointed to the builder vendor between two turns: the next turn is refused, no crash', async () => {
  const agent = 'review-turn-repointed';
  reviewer(agent, 'grok-4.6');
  const { missionId, reviewId } = reviewMission(agent);
  // Between two turns, someone points the reviewer at the model family that wrote the code.
  reviewer(agent, 'claude-sonnet-4.6');
  const before = launches;

  await assert.rejects(respawnWithResume(missionId, 'Continue.'), (err: unknown) => err instanceof ReviewNotIndependentError);
  assert.equal(launches, before, 'no process for a review on the builder vendor');

  const mission = dbApi.getMission(missionId)!;
  assert.equal(mission.status, 'failed');
  assert.notEqual(mission.interrupted_reason, 'crash', 'a refused review is no system death');
  const refused = dbApi.listEvents(missionId).filter((e) => e.type === 'spawn_failed');
  assert.equal(refused.length, 1);
  assert.equal((JSON.parse(refused[0]!.payload) as { cause?: string }).cause, 'review_not_independent');
  assert.match(lastMissionError(missionId) ?? '', /would not keep the review independent/);

  // Not replayed onto the same wall: the task waits for a person, with the reason.
  await reconcileOrphanedTasks(0);
  const task = dbApi.getTask(reviewId)!;
  assert.equal(task.status, 'BLOCKED');
  assert.equal(task.scheduled_at ?? null, null);
  assert.match(task.blocked_reason ?? '', /would not keep the review independent/);
});

test('no model named: the turn is judged on the catalog default the spawn runs, not on the brand', async () => {
  const agent = 'review-turn-default-model';
  reviewer(agent, undefined, 'review-gateway-xai');
  const { missionId, reviewId } = reviewMission(agent);
  const before = launches;

  await assert.rejects(respawnWithResume(missionId, 'Continue.'), (err: unknown) => err instanceof ReviewNotIndependentError);
  assert.equal(launches, before, 'the xAI brand does not hide the Anthropic default the CLI would run');
  assert.equal(dbApi.getTask(reviewId)!.status, 'BLOCKED');
});

test('one-shot follow-up refused: the mission is closed and the task blocked, not left running', async () => {
  const agent = 'review-turn-oneshot';
  reviewer(agent, 'grok-4.6', 'review-oneshot');
  const { missionId, reviewId } = reviewMission(agent);
  reviewer(agent, 'claude-sonnet-4.6', 'review-oneshot');
  const before = launches;

  await assert.rejects(sendToAgent(missionId, 'One more thing.'), (err: unknown) => err instanceof ReviewNotIndependentError);
  assert.equal(launches, before);
  const mission = dbApi.getMission(missionId)!;
  assert.equal(mission.status, 'failed', 'no row stays running with no process behind it');
  assert.notEqual(mission.interrupted_reason, 'crash');
  const task = dbApi.getTask(reviewId)!;
  assert.equal(task.status, 'BLOCKED');
  assert.match(task.blocked_reason ?? '', /would not keep the review independent/);
});

test('a review already DONE keeps its verdict when a later turn of its thread is refused', async () => {
  const agent = 'review-turn-done';
  reviewer(agent, 'grok-4.6', 'review-oneshot');
  const { missionId, reviewId } = reviewMission(agent);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: 'verdict: pass' });
  reviewer(agent, 'claude-sonnet-4.6', 'review-oneshot');

  await assert.rejects(sendToAgent(missionId, 'One more thing.'), (err: unknown) => err instanceof ReviewNotIndependentError);
  const task = dbApi.getTask(reviewId)!;
  assert.equal(task.status, 'DONE', 'the closed review is not reopened as BLOCKED');
});

test('first launch of a review on the builder vendor: refused before any process, though the task is not linked yet', async () => {
  // The dispatcher links the task to its mission only after `spawnAgent` returns: at the first
  // launch `missions.task_id` is empty and the task is named by the claimed source alone. A check
  // keyed on `task_id` let that launch run on the vendor of the code it judges.
  const agent = 'review-turn-first-launch';
  reviewer(agent, 'claude-sonnet-4.6');
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'code', 'coder', { type: 'code' });
  dbApi.setTaskVerificationMeta(codeId, 1, codeId);
  const builder = randomUUID();
  dbApi.createMission(builder, 'coder', 'write it');
  db.prepare('UPDATE missions SET task_id = ?, backend_override = ?, model_override = ? WHERE id = ?').run(codeId, 'claude', 'sonnet', builder);
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review', agent, { type: 'review', deps: [codeId] });
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  const claim = randomUUID();
  assert.ok(dbApi.claimTaskForSpawn(reviewId, claim));
  const before = launches;

  await assert.rejects(
    spawnAgent(agent, 'review it', { channel: 'dispatcher', meta: { task_id: reviewId, claim } }),
    (err: unknown) => err instanceof ReviewNotIndependentError,
  );
  assert.equal(launches, before, 'no process for a first review run on the builder vendor');
  const mission = db.prepare('SELECT * FROM missions WHERE agent_name = ? ORDER BY started_at DESC LIMIT 1').get(agent) as { id: string; status: string; interrupted_reason: string | null };
  missions.push(mission.id);
  assert.equal(mission.status, 'failed', 'no row stays running with no process behind it');
  assert.notEqual(mission.interrupted_reason, 'crash', 'a refused review is no system death');
  // The task is still the dispatcher's claim: its catch releases it and blocks it for a person
  // (`ReviewNotIndependentError`), the one path that neither replays nor counts a crash.
  const task = dbApi.getTask(reviewId)!;
  assert.equal(task.status, 'IN_PROGRESS');
  assert.equal(task.dispatch_claim, claim);
});
