/**
 * Live test 7 (L7-4): a worker's permission request waited up to 7 minutes because the wake loop
 * delivers to the General only between its turns. A request for the General's current
 * conversation now goes into its RUNNING turn, the way a person's steer does (a persistent CLI reads
 * its stdin between two steps): the General decides it mid-turn. Any other return still waits for
 * the end of the turn.
 *
 * `npm test -- src/permission-general-midturn.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WAKE_SWEEP_MS = '100';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, sendToAgent, killAgent, getTurnState } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');
const { requestPermission, listPending, resolvePermission } = await import('./permissions.js');
const { startWake } = await import('./wake.js');

// `slow` holds its turn for 4 s; every other line is answered at once, in order, as the CLI does.
const SCRIPT = `
const out = (e) => console.log(JSON.stringify(e));
const sid = 'session-' + process.pid;
const result = () => out({ type: 'result', payload: { subtype: 'success', is_error: false, result: 'ok' } });
out({ type: 'system', payload: { subtype: 'init', session_id: sid } });
result();
let buf = '';
let chain = Promise.resolve();
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    chain = chain.then(() => new Promise((r) => setTimeout(() => { result(); r(); }, line.startsWith('slow') ? 4000 : 0)));
  }
});
`;

const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) { return { cmd: WITNESS_CLI, args: ['-e', SCRIPT], cwd: opts.cfg.cwd, initialStdin: null }; },
  writeUserInput(proc, text) { proc.stdin.write(`${text.replace(/\n/g, ' ')}\n`); },
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
const removeDialect = registerDialect('midturn-test', 'midturn', dialect);
const removeProfile = registerProfile('midturn-test', {
  id: 'midturn', dialect: 'midturn', label: 'Midturn', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});

const GENERAL = 'mt-general';
const WORKER = 'mt-worker';
for (const [name, role] of [[GENERAL, 'orchestrator'], [WORKER, 'coder']] as const) {
  upsertAgent({ name, system_prompt: 'Witness.',
    config: { role, backend: 'midturn', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' } });
}
setMainAgentName(GENERAL);

const stopWake = startWake();
after(() => {
  stopWake();
  for (const m of dbApi.listRunningMissions()) killAgent(m.id, { source: 'test' });
  removeProfile();
  removeDialect();
});

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const results = (missionId: string) => dbApi.listEvents(missionId).filter((e) => e.type === 'result').length;
const userTexts = (missionId: string): string[] => dbApi.listEvents(missionId).filter((e) => e.type === 'user')
  .map((e) => String(typeof e.payload === 'string' ? e.payload : JSON.stringify(e.payload)));

test('a worker\'s permission request reaches the General inside its running turn, not after it', { timeout: 20000 }, async () => {
  const general = await spawnAgent(GENERAL, 'hello', { channel: 'web' });
  await until(() => results(general) === 1, 'the first answer');
  const worker = randomUUID();
  dbApi.createMission(worker, WORKER, 'a worker');
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'store the log', WORKER, { type: 'code', creatorMissionId: general });
  dbApi.assignTaskMission(taskId, worker);

  // The General is in the middle of a long turn.
  assert.equal(await sendToAgent(general, 'slow'), 'delivered');
  assert.equal(getTurnState(general)?.turnActive, true);
  const asked = Date.now();
  const pending = requestPermission({ mission_id: worker, agent: WORKER, tool_name: 'Bash', input: { command: 'npm test' }, tool_use_id: randomUUID() });
  await until(() => userTexts(general).some((t) => t.includes('PERMISSION-REQUEST')), 'the request in the General\'s thread', 3500);
  assert.equal(results(general), 1, 'still inside the running turn');
  assert.ok(Date.now() - asked < 3500, `delivered after ${Date.now() - asked} ms`);
  // Any other return still waits for the end of the turn.
  const notice = dbApi.enqueueMessage({ id: randomUUID(), fromMission: worker, fromAgent: 'orchestrator-wake', toAgent: GENERAL,
    toMission: general, kind: 'notification',
    payload: JSON.stringify({ kind: 'wake_recap', title: 'Pull request closed: feat/log', body: 'closed', task_id: taskId }) });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(results(general), 1, 'the turn still runs');
  assert.equal(dbApi.getMessage(notice.id)?.status, 'pending', 'a return is not pushed into the turn');
  const [card] = listPending(worker);
  assert.ok(card);
  resolvePermission(card.id, { behavior: 'deny', message: 'test over' });
  await pending;
  killAgent(general, { source: 'test' });
});
