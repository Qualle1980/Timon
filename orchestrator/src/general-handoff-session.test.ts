/**
 * The General's handoff before its context limit (`general-handoff.ts`): at the threshold, once a turn
 * ended cleanly, Timon asks the General for its handoff, checks the file and moves it to a new conversation
 * that reads it. A worker's conversation is never asked, and an automatic compaction keeps taking
 * the existing path (`general-fresh-session.test.ts`).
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

const { spawnAgent, upsertAgent, sendToAgent, killAgent, isRunning, setHandoffForTest } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { setMainAgentName } = await import('./main-agent.js');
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
  if (line.startsWith('big')) { assistant(330000); await sleep(150); result('ok'); return; }
  if (line.startsWith('small')) { assistant(100000); result('ok'); return; }
  if (line.startsWith('[TIMON-')) {
    const m = mode();
    if (m === 'compact') {
      out({ type: 'system', payload: { subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 407000 } } });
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

test('a verified handoff moves the General to a new conversation that is given its path, with no --resume', async () => {
  mode('write');
  const missionId = await general();
  const before = launches.length;
  const firstSession = dbApi.getMission(missionId)?.session_id;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => launches.length === before + 1, 'the fresh launch');
  await until(() => events(missionId, 'context_conversation_moved').length === 1, 'the move to a new conversation is recorded');
  const verified = events(missionId, 'context_handoff_verified');
  assert.equal(verified.length, 1);
  const handoff = String(payloadOf(verified[0]!).handoff);
  assert.ok(handoff.startsWith(HANDOFF_DIR), 'the file in the handoff folder');
  const fresh = launches[before]!;
  assert.equal(fresh.resume, null, 'no --resume: a fresh session');
  assert.equal(fresh.message.split('\n')[1], `Read your handoff first: ${handoff}`);
  assert.match(fresh.message, /fresh session after your handoff/);
  assert.match(fresh.message, new RegExp(`- Mission: ${missionId}`), 'the facts come from Timon');
  const marker = payloadOf(events(missionId, 'context_conversation_moved')[0]!);
  assert.equal(marker.reason, 'handoff_threshold');
  assert.equal(marker.handoff, handoff);
  assert.equal(marker.request_id, payloadOf(events(missionId, 'context_handoff_requested')[0]!).request_id);
  assert.equal(marker.previous_session, firstSession);
  assert.ok(Number(marker.bytes) >= 800);
  // A new conversation (owner decision 2026-12-08): the old one is closed and points at it.
  const next = String(marker.to);
  missions.push(next);
  assert.notEqual(next, missionId);
  assert.equal(dbApi.getMission(next)?.forked_from, missionId);
  const continued = payloadOf(events(next, 'context_conversation_continued')[0]!);
  assert.equal(continued.from, missionId);
  assert.equal(continued.request_id, marker.request_id);
  await until(() => resultCount(next) >= 1, 'the new conversation answers');
  assert.ok(isRunning(next), 'the new CLI owns the General');
  assert.equal(dbApi.getMission(next)?.status, 'running');
  assert.equal(dbApi.getMission(missionId)?.status, 'terminated', 'the old conversation is closed');
  assert.ok(!isRunning(missionId));
  assert.equal(dbApi.currentMainConversation(null), next, 'the current conversation moved');
  // The new conversation measures from nothing: a small turn asks for nothing.
  assert.equal(await sendToAgent(next, 'small'), 'delivered');
  await settle();
  assert.equal(events(next, 'context_handoff_requested').length, 0);
  assert.equal(launches.length, before + 1);
  killAgent(next, { source: 'test' });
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

test('an automatic compaction during a pending handoff takes the existing path', async () => {
  mode('compact');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => launches.length === before + 1, 'the fresh launch');
  await until(() => events(missionId, 'context_conversation_moved').length === 1, 'the move to a new conversation is recorded');
  const marker = payloadOf(events(missionId, 'context_conversation_moved')[0]!);
  assert.equal(marker.reason, 'auto_compact');
  assert.equal(marker.request_id, undefined);
  assert.match(launches[before]!.message, /Read your handoff first: \/handoffs\/compacted\.md/);
  await settle();
  assert.equal(events(missionId, 'context_handoff_verified').length, 0, 'the request was dropped');
  assert.equal(events(missionId, 'context_handoff_reminder').length, 0);
  assert.equal(launches.length, before + 1, 'one fresh session only');
  missions.push(String(marker.to));
});

test('a worker report queued during the handoff is delivered to the new conversation', async () => {
  mode('slow-write');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => userTexts(missionId).some((t) => t.startsWith('[TIMON-')), 'the request reaches the General');
  // The General is writing its handoff: a worker's report arrives meanwhile.
  assert.equal(await sendToAgent(missionId, 'worker report: tests green', undefined, { kind: 'agent', from: WORKER }), 'delivered');
  await until(() => launches.length === before + 1, 'the fresh launch');
  const fresh = launches[before]!;
  assert.equal(fresh.resume, null);
  assert.match(fresh.message, /\[agent handoffworker\] worker report: tests green/, 'the report reaches the fresh session');
  assert.equal(events(missionId, 'context_conversation_moved').length, 1);
  missions.push(String(payloadOf(events(missionId, 'context_conversation_moved')[0]!).to));
});

test('the same handoff request never starts two new conversations', async () => {
  // The deadline passes while the handoff turn still runs: the turn's end and the late deadline
  // both reach the same request, and only one fresh session may come of it.
  setHandoffForTest({ deadlineMs: 200 });
  mode('slow-write');
  const missionId = await general();
  const before = launches.length;
  assert.equal(await sendToAgent(missionId, 'big'), 'delivered');
  await until(() => launches.length === before + 1, 'the fresh launch');
  await settle(600);
  assert.equal(launches.length, before + 1, 'one fresh launch');
  assert.equal(events(missionId, 'context_conversation_moved').length, 1);
  assert.equal(events(missionId, 'context_handoff_verified').length, 1);
  assert.equal(events(missionId, 'context_handoff_reminder').length, 0, 'the late deadline did not count as a miss');
  missions.push(String(payloadOf(events(missionId, 'context_conversation_moved')[0]!).to));
});
