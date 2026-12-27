/**
 * The General's handoff before its context limit (`general-handoff.ts`): at the threshold, once a turn
 * ended cleanly, Timon asks the General for its handoff, checks the file and compacts the General's
 * context IN PLACE (owner decision 2026-12-08, live test 7): same mission, same session, no new
 * conversation; the next turn reads the handoff. A worker's conversation is never asked, and an
 * automatic compaction stays in the same conversation too (`general-fresh-session.test.ts`).
 */
import './test-home.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_HARD_MAX_LIVE_MISSIONS ??= '50';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, sendToAgent, killAgent, isRunning, setHandoffForTest, requestGeneralFreshOnProject } = await import('./agent.js');
const { dbApi, generalStore } = await import('./db.js');
const { setMainAgentName } = await import('./main-agent.js');
const { invalidateSettingsCache } = await import('./settings.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');

const WORKDIR = mkdtempSync(join(tmpdir(), 'timon-handoff-session-'));
const HANDOFF_DIR = join(WORKDIR, 'handoff');
const MODE_FILE = join(WORKDIR, 'witness-mode.txt');

/** Each launch: the session it resumed and the first message it was given. */
const launches: Array<{ resume: string | null; message: string }> = [];

// One stdin line is one turn. `big` and `small` answer with a main-chain `assistant` event whose
// usage says 330k (over the 320k threshold of the default 400k limit) or 100k; `big` ends its turn
// a little later, so a test can look in the middle of it. A handoff request (it opens with
// `[TIMON-`) is answered as the mode file says: `write` writes a valid handoff and names it,
// `slow-write` does the same and ends its turn later, `compact` compacts as the CLI does, and
// anything else answers without a file. Lines are handled one after the other, as the CLI does.
const SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const [dir, modeFile] = process.argv.slice(-2);
const out = (e) => console.log(JSON.stringify(e));
const sid = 'session-' + process.pid;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = (text) => out({ type: 'result', payload: { subtype: 'success', is_error: false, result: text } });
const assistant = (tokens) => out({ type: 'assistant', payload: { type: 'assistant', parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'text', text: 'working' }],
    usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10, cache_creation_input_tokens: 0, output_tokens: 5 } } } });
const mode = () => { try { return fs.readFileSync(modeFile, 'utf8').trim(); } catch { return 'none'; } };
const section = (name) => '## ' + name + '\\n- ' + 'detail '.repeat(40) + '\\n';
async function handle(line) {
  if (line.startsWith('/compact')) {
    out({ type: 'system', payload: { subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 330000, post_tokens: 9000 } } });
    result('Compacted.');
    return;
  }
  if (line.startsWith('big')) { assistant(330000); await sleep(150); result('ok'); return; }
  if (line.startsWith('small')) { assistant(100000); result('ok'); return; }
  if (line.startsWith('say ')) {
    const said = line.slice(4);
    out({ type: 'assistant', payload: { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: said }] } } });
    result(said);
    return;
  }
  // 180k: over the new-project minimum (30k of growth) but far under the 320k threshold. The -bg
  // form ends its turn with a background helper still running; bg-done reports that helper finished.
  if (line.startsWith('medium')) {
    assistant(180000);
    if (line.startsWith('medium-bg')) out({ type: 'system', payload: { subtype: 'task_started', task_id: 'bg-1', is_backgrounded: true, subagent_type: 'coder', description: 'long job' } });
    await sleep(150);
    result('ok');
    return;
  }
  if (line.startsWith('bg-done')) { out({ type: 'system', payload: { subtype: 'task_notification', task_id: 'bg-1', status: 'completed' } }); result('ok'); return; }
  if (line.startsWith('[TIMON-')) {
    const m = mode();
    if (m === 'compact') {
      out({ type: 'system', payload: { subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 407000, post_tokens: 8000 } } });
      result('Handoff written.\\nHANDOFF: /handoffs/compacted.md');
      return;
    }
    if (m === 'write' || m === 'slow-write') {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'handoff-' + Date.now() + '.md');
      fs.writeFileSync(file, ['Stand', 'Offene Punkte', 'Naechste Schritte', 'Belege'].map(section).join('\\n'));
      if (m === 'slow-write') await sleep(400);
      result('Handoff written.\\nHANDOFF: ' + file);
      return;
    }
    result('I did not write one.');
    return;
  }
  await sleep(line.startsWith('worker report') ? 50 : 0);
  result('ok');
}
out({ type: 'system', payload: { subtype: 'init', session_id: sid } });
result('ok');
let buf = '';
let chain = Promise.resolve();
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    chain = chain.then(() => handle(line));
  }
});
`;

const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    launches.push({ resume: opts.resumeSession, message: opts.message });
    return { cmd: WITNESS_CLI, args: ['-e', SCRIPT, HANDOFF_DIR, MODE_FILE], cwd: opts.cfg.cwd, initialStdin: null };
  },
  writeUserInput(proc, text) { proc.stdin.write(`${text.replace(/\n/g, ' ')}\n`); },
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
const removeDialect = registerDialect('handoff-session-test', 'handoff-session', dialect);
const removeProfile = registerProfile('handoff-session-test', {
  id: 'handoff-session', dialect: 'handoff-session', label: 'Handoff', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
// The witness speaks the Claude CLI's stream: the measure reads its usage as it reads Claude's.
setHandoffForTest({ backends: ['handoff-session'] });

const GENERAL = 'handoffgeneral';
const WORKER = 'handoffworker';
for (const [name, role] of [[GENERAL, 'orchestrator'], [WORKER, 'coder']] as const) {
  upsertAgent({
    name,
    system_prompt: 'You are a witness.',
    config: { role, backend: 'handoff-session', cwd: WORKDIR, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
  });
}
setMainAgentName(GENERAL);

const missions: string[] = [];
after(() => {
  for (const id of missions) killAgent(id, { source: 'test' });
  // A conversation a move opened and a failed assertion never named: no process outlives the file.
  for (const m of dbApi.listRunningMissions()) killAgent(m.id, { source: 'test' });
  setHandoffForTest({ backends: [], deadlineMs: null });
  removeProfile();
  removeDialect();
  // A killed witness may still hold its working folder on Windows: the runner's temporary home goes anyway.
  try { rmSync(WORKDIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* left to the runner */ }
});

beforeEach(() => {
  // A handoff of an earlier test must not pass for this one's.
  mkdirSync(HANDOFF_DIR, { recursive: true });
  for (const name of readdirSync(HANDOFF_DIR)) rmSync(join(HANDOFF_DIR, name), { force: true });
  setHandoffForTest({ deadlineMs: null });
});

function mode(value: string): void {
  writeFileSync(MODE_FILE, value);
}

const events = (missionId: string, type: string) => dbApi.listEvents(missionId).filter((e) => e.type === type);
const resultCount = (missionId: string) => events(missionId, 'result').length;
const payloadOf = (e: { payload: unknown }): Record<string, unknown> =>
  (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload) as Record<string, unknown>;
const userTexts = (missionId: string): string[] => events(missionId, 'user').map((e) => {
  const content = (payloadOf(e).message as { content?: unknown } | undefined)?.content;
  return typeof content === 'string' ? content : '';
});

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function settle(ms = 400): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function general(): Promise<string> {
  const missionId = await spawnAgent(GENERAL, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');
  return missionId;
}

test('at 80 % the General is asked for its handoff only after its turn ended', async () => {
  mode('none');
  const missionId = await general();
  const assistantsBefore = events(missionId, 'assistant').length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => events(missionId, 'assistant').length > assistantsBefore, 'the answer with its usage');
  // Mid-turn: the context is over the threshold, but nothing is asked before the turn ends.
  assert.equal(resultCount(missionId), 1, 'the turn is still running');
  assert.equal(events(missionId, 'context_handoff_requested').length, 0, 'never in the middle of a turn');
  await until(() => events(missionId, 'context_handoff_requested').length === 1, 'the request after the turn');
  const requested = payloadOf(events(missionId, 'context_handoff_requested')[0]!);
  assert.equal(requested.tokens, 330_000);
  assert.equal(requested.limit, 400_000);
  assert.equal(requested.threshold, 320_000);
  assert.equal(requested.handoff_dir, HANDOFF_DIR);
  await until(() => userTexts(missionId).some((t) => t.startsWith(`[TIMON-`) && t.includes(String(requested.request_id))), 'the request reaches the General');
  killAgent(missionId, { source: 'test' });
});

test('a verified handoff compacts the General in place: same mission, same session, then it reads the handoff', async () => {
  mode('write');
  const missionId = await general();
  const before = launches.length;
  const pointerBefore = dbApi.currentMainConversation(null);
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => events(missionId, 'context_compacted').length === 1, 'the in-place compaction is recorded');
  const verified = events(missionId, 'context_handoff_verified');
  assert.equal(verified.length, 1);
  const handoff = String(payloadOf(verified[0]!).handoff);
  assert.ok(handoff.startsWith(HANDOFF_DIR), 'the file in the handoff folder');
  assert.deepEqual(payloadOf(events(missionId, 'context_compacted')[0]!), {
    reason: 'handoff_threshold', before_tokens: 330_000, after_tokens: 9_000, handoff,
  });
  // The CLI's own /compact, with the instruction that keeps only the pointer to the handoff.
  const compactCommand = userTexts(missionId).find((t) => t.startsWith('/compact '));
  assert.ok(compactCommand, 'the compaction command reached the same CLI');
  assert.ok(compactCommand.includes(`Summarize ONLY: the path of the handoff file ${handoff}`));
  // LT8 L8-9: the summary must not carry the HANDOFF line on as a standing rule.
  assert.ok(compactCommand.includes('Do not write a HANDOFF line again unless Timon asks for a new handoff.'));
  // Then the kickoff, in the same conversation.
  await until(() => userTexts(missionId).some((t) => t.includes(`Read your handoff first: ${handoff}`)), 'the kickoff after the compaction');
  const kickoff = userTexts(missionId).find((t) => t.includes('Read your handoff first'))!;
  assert.match(kickoff, /compacted your context in place/);
  assert.match(kickoff, new RegExp(`- Mission: ${missionId}`), 'the facts come from Timon');
  assert.ok(userTexts(missionId).indexOf(compactCommand) < userTexts(missionId).indexOf(kickoff), 'compaction first, then the kickoff');
  // No new conversation, no new process, no move.
  assert.equal(launches.length, before, 'no new launch');
  assert.equal(events(missionId, 'context_conversation_moved').length, 0);
  assert.equal(dbApi.getMission(missionId)?.status, 'running');
  assert.ok(isRunning(missionId));
  assert.equal(dbApi.currentMainConversation(null), pointerBefore, 'the current conversation stays');
  // The kickoff turn ends; the compacted context measures small: a small turn asks nothing more.
  await until(() => resultCount(missionId) >= 4, 'the kickoff turn');
  assert.equal(await sendToAgent(missionId, 'small'), 'delivered');
  await settle();
  assert.equal(events(missionId, 'context_handoff_requested').length, 1);
  assert.equal(events(missionId, 'context_compacted').length, 1);
  killAgent(missionId, { source: 'test' });
});

test('below the threshold nothing is asked', async () => {
  mode('write');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'small'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the turn');
  await settle();
  assert.equal(events(missionId, 'context_handoff_requested').length, 0);
  assert.equal(launches.length, before);
  killAgent(missionId, { source: 'test' });
});

test('another agent\'s conversation is never asked', async () => {
  mode('write');
  const missionId = await spawnAgent(WORKER, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the turn');
  await settle();
  assert.equal(events(missionId, 'context_handoff_requested').length, 0);
  assert.equal(launches.length, before);
  killAgent(missionId, { source: 'test' });
});

test('a missing handoff gets one reminder, then the session stays and context_handoff_failed is recorded', async () => {
  mode('none');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => events(missionId, 'context_handoff_failed').length === 1, 'the failure');
  const reminders = events(missionId, 'context_handoff_reminder');
  assert.equal(reminders.length, 1, 'one reminder, no more');
  assert.equal(payloadOf(reminders[0]!).reason, 'no_file');
  assert.equal(payloadOf(events(missionId, 'context_handoff_failed')[0]!).reason, 'no_file');
  const asked = userTexts(missionId).filter((t) => t.startsWith('[TIMON-'));
  assert.equal(asked.length, 2, 'the request and its reminder');
  assert.equal(launches.length, before, 'no fresh session without a handoff');
  assert.ok(isRunning(missionId), 'the session stays');
  // Failed is final for this session: the next turn over the threshold asks nothing more.
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => resultCount(missionId) === 5, 'the next turn');
  await settle();
  assert.equal(events(missionId, 'context_handoff_requested').length, 1);
  killAgent(missionId, { source: 'test' });
});

test('an automatic compaction during a pending handoff stays in the same conversation and drops the request', async () => {
  mode('compact');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => events(missionId, 'context_compacted').length === 1, 'the compaction is recorded');
  assert.deepEqual(payloadOf(events(missionId, 'context_compacted')[0]!), {
    reason: 'auto_compact', before_tokens: 407_000, after_tokens: 8_000, handoff: null,
  });
  await settle();
  assert.equal(launches.length, before, 'no new launch');
  assert.equal(events(missionId, 'context_conversation_moved').length, 0);
  assert.equal(events(missionId, 'context_handoff_verified').length, 0, 'the request was dropped');
  assert.equal(events(missionId, 'context_handoff_reminder').length, 0);
  assert.ok(!userTexts(missionId).some((t) => t.startsWith('/compact')), 'Timon compacts nothing more');
  assert.ok(isRunning(missionId));
  killAgent(missionId, { source: 'test' });
});

test('a worker report queued during the handoff stays in the same conversation and is named after the compaction', async () => {
  mode('slow-write');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => userTexts(missionId).some((t) => t.startsWith('[TIMON-')), 'the request reaches the General');
  // The General is writing its handoff: a worker's report arrives meanwhile.
  assert.equal(await sendToAgent(missionId, 'worker report: tests green', undefined, { kind: 'agent', from: WORKER }), 'delivered');
  await until(() => userTexts(missionId).some((t) => t.includes('Read your handoff first')), 'the kickoff');
  const kickoff = userTexts(missionId).find((t) => t.includes('Read your handoff first'))!;
  assert.match(kickoff, /\[agent handoffworker\] worker report: tests green/, 'the report is named again after the compaction');
  assert.equal(launches.length, before, 'no new launch');
  assert.equal(events(missionId, 'context_conversation_moved').length, 0);
  killAgent(missionId, { source: 'test' });
});

test('the same handoff request never compacts twice', async () => {
  // The deadline passes while the handoff turn still runs: the turn's end and the late deadline
  // both reach the same request, and only one compaction may come of it.
  setHandoffForTest({ deadlineMs: 200 });
  mode('slow-write');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => events(missionId, 'context_compacted').length === 1, 'the compaction');
  await settle(600);
  assert.equal(launches.length, before, 'no launch');
  assert.equal(events(missionId, 'context_compacted').length, 1);
  assert.equal(userTexts(missionId).filter((t) => t.startsWith('/compact')).length, 1, 'one compaction command');
  assert.equal(events(missionId, 'context_handoff_verified').length, 1);
  assert.equal(events(missionId, 'context_handoff_reminder').length, 0, 'the late deadline did not count as a miss');
  killAgent(missionId, { source: 'test' });
});

test('a new-project handoff is reported as new_project, not as the threshold', async () => {
  mode('write');
  const missionId = await general();
  assert.equal(await sendToAgent(missionId, 'small'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the first turn');
  const assistants = events(missionId, 'assistant').length;
  assert.equal(await sendToAgent(missionId, 'medium'), 'delivered');
  await until(() => events(missionId, 'assistant').length > assistants, 'the answer with its usage');
  // The conversation already belongs to a project: its context is another job's, not this one's.
  dbApi.linkProjectConversation('earlier-project', missionId);
  assert.equal(requestGeneralFreshOnProject('reason-project'), true);
  await until(() => events(missionId, 'context_compacted').length === 1, 'the in-place compaction is recorded');
  assert.equal(payloadOf(events(missionId, 'context_compacted')[0]!).reason, 'new_project');
  killAgent(missionId, { source: 'test' });
});

test('a new-project handoff waits while a background helper runs and fires at the first clean end without one', async () => {
  mode('write');
  const missionId = await general();
  assert.equal(await sendToAgent(missionId, 'small'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the first turn');
  const assistants = events(missionId, 'assistant').length;
  assert.equal(await sendToAgent(missionId, 'medium-bg'), 'delivered');
  await until(() => events(missionId, 'assistant').length > assistants, 'the answer with its usage');
  // The conversation already belongs to a project: its context is another job's, not this one's.
  dbApi.linkProjectConversation('earlier-project', missionId);
  assert.equal(requestGeneralFreshOnProject('held-project'), true);
  await until(() => resultCount(missionId) === 3, 'the turn that leaves a helper running');
  await settle(600);
  assert.equal(events(missionId, 'context_handoff_requested').length, 0, 'a running helper must not be stopped by the handoff');
  assert.equal(await sendToAgent(missionId, 'bg-done'), 'delivered');
  await until(() => events(missionId, 'context_handoff_requested').length === 1, 'the handoff once no helper runs');
  assert.equal(payloadOf(events(missionId, 'context_handoff_requested')[0]!).reason, 'new_project');
  killAgent(missionId, { source: 'test' });
});

test('a new-project request still held back is dropped once the context was compacted for another reason', async () => {
  // Measured 2026-12-27: held back by helpers for 45 minutes, the request outlived the threshold
  // compaction and cleared a five minute old context, stopping three helpers.
  mode('write');
  const missionId = await general();
  assert.equal(await sendToAgent(missionId, 'small'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the first turn');
  const assistants = events(missionId, 'assistant').length;
  assert.equal(await sendToAgent(missionId, 'medium-bg'), 'delivered');
  await until(() => events(missionId, 'assistant').length > assistants, 'the answer with its usage');
  dbApi.linkProjectConversation('earlier-project', missionId);
  assert.equal(requestGeneralFreshOnProject('outlived-project'), true);
  await until(() => resultCount(missionId) === 3, 'the turn that leaves a helper running');
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => events(missionId, 'context_compacted').length === 1, 'the threshold compaction');
  assert.equal(payloadOf(events(missionId, 'context_compacted')[0]!).reason, 'handoff_threshold');
  await settle(600);
  // The new context grows past the minimum while the helper still runs, then the helper ends.
  for (const line of ['small', 'bg-done']) {
    const before = resultCount(missionId);
    assert.equal(await sendToAgent(missionId, line), 'delivered');
    await until(() => resultCount(missionId) > before, `the turn "${line}" after the compaction`);
    await settle(300);
  }
  assert.equal(events(missionId, 'context_handoff_requested').length, 1, 'the context is fresh already: no second handoff');
  killAgent(missionId, { source: 'test' });
  await until(() => !isRunning(missionId), 'the conversation is gone');
});

test('a conversation that belongs to no other project keeps its context when it creates one', async () => {
  // Measured: four runs were cleared 7 to 53 minutes in, right when the General created the project
  // the conversation had been about all along.
  mode('write');
  const missionId = await general();
  assert.equal(await sendToAgent(missionId, 'small'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the first turn');
  const assistants = events(missionId, 'assistant').length;
  assert.equal(await sendToAgent(missionId, 'medium'), 'delivered');
  await until(() => events(missionId, 'assistant').length > assistants, 'the answer with its usage');
  // The route links the creating conversation to the new project before it asks.
  dbApi.linkProjectConversation('born-here', missionId);
  assert.equal(requestGeneralFreshOnProject('born-here'), false);
  assert.equal(await sendToAgent(missionId, 'small'), 'delivered');
  await until(() => resultCount(missionId) === 4, 'the next turn ends');
  await settle(600);
  assert.equal(events(missionId, 'context_handoff_requested').length, 0);
  killAgent(missionId, { source: 'test' });
});

test('a long background helper is reported to the main conversation, which is no General mission', async () => {
  // The notice asked only for General missions, whose table is empty on a normal install: it never came.
  const missionId = await general();
  assert.equal(generalStore.isGeneralMission(missionId), false);
  process.env.TIMON_GENERAL_HELPER_NOTICE_MS = '1';
  invalidateSettingsCache();
  try {
    assert.equal(await sendToAgent(missionId, 'medium-bg'), 'delivered');
    await until(() => userTexts(missionId).some((t) => t.startsWith('Helper still running')), 'the notice');
    await settle(600);
    assert.equal(userTexts(missionId).filter((t) => t.startsWith('Helper still running')).length, 1, 'once per helper');
  } finally {
    delete process.env.TIMON_GENERAL_HELPER_NOTICE_MS;
    invalidateSettingsCache();
  }
  killAgent(missionId, { source: 'test' });
});

test('the General\'s quiet ending is stored as silent; anything more, and any other agent, is not', async () => {
  /** The person's message unless `wake`: then the turn is one Timon opened itself. */
  const marks = async (missionId: string, said: string, wake = false): Promise<unknown> => {
    const before = resultCount(missionId);
    const origin = wake ? { kind: 'wake' as const, from: 'orchestrator-wake' } : undefined;
    assert.equal(await sendToAgent(missionId, `say ${said}`, undefined, origin), 'delivered');
    await until(() => resultCount(missionId) === before + 1, `the answer to ${said}`);
    return payloadOf(events(missionId, 'assistant').at(-1)!).timon_silent ?? false;
  };
  const missionId = await general();
  assert.equal(await marks(missionId, 'NO_UPDATE'), false, 'the person asked: never quiet');
  assert.equal(await marks(missionId, 'NO_UPDATE', true), true);
  assert.equal(dbApi.lastAnswerSilent(missionId), true);
  assert.equal(await marks(missionId, 'NO_UPDATE, but the build failed', true), false);
  assert.equal(dbApi.lastAnswerSilent(missionId), false);

  process.env.TIMON_GENERAL_SILENT_TURNS = '0';
  invalidateSettingsCache();
  try {
    assert.equal(await marks(missionId, 'NO_UPDATE', true), false, 'switched off');
  } finally {
    delete process.env.TIMON_GENERAL_SILENT_TURNS;
    invalidateSettingsCache();
  }

  const worker = await spawnAgent(WORKER, 'hello');
  missions.push(worker);
  await until(() => resultCount(worker) === 1, 'the worker\'s first result');
  assert.equal(await marks(worker, 'NO_UPDATE', true), false);
});
