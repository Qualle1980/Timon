/**
 * The limits of the night conversation that the code holds: what its token may write, and how its
 * CLI is launched. Real `spawnAgent` with a recording host: the arguments checked are the ones the
 * CLI would start with.
 *
 * `npm test -- src/night-shift-guard.test.ts`
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Request, Response } from 'express';
import { waitUntil } from '../tests/helpers/wait-until.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_HARD_MAX_LIVE_MISSIONS ??= '50';
const BIN = mkdtempSync(join(tmpdir(), 'timon-night-bin-'));
for (const name of ['claude', 'codex']) writeFileSync(join(BIN, process.platform === 'win32' ? `${name}.cmd` : name), '', { mode: 0o755 });
process.env.PATH = `${BIN}${delimiter}${process.env.PATH ?? ''}`;
const PROJECT = mkdtempSync(join(tmpdir(), 'timon-night-project-'));
process.on('exit', () => { for (const dir of [BIN, PROJECT]) rmSync(dir, { recursive: true, force: true }); });

const { mountOfficialProviders, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
await stubCodexSignIn();
const { getHost } = await import('./host/index.js');
const { spawnAgent, upsertAgent, killAgent, liveMissionCount, missionNeedsWorkdayWait } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { nightConversation } = await import('./night-shift-conversation.js');
const { dbApi } = await import('./db.js');
const { invalidateSettingsCache } = await import('./settings.js');
const store = await import('./night-shift-store.js');
const { rejectNightRoute, nightRouteAllowed, nightBrowserRefusalOf } = await import('./night-shift-guard.js');
const { BROWSER_SNAPSHOT_SCRIPT } = await import('./browser-snapshot-script.js');
await mountOfficialProviders();

for (const backend of ['claude', 'codex']) {
  upsertAgent({
    name: `${backend}.night`,
    system_prompt: 'main agent.',
    config: { backend, role: 'orchestrator', cwd: PROJECT, skills: [], mcp_servers: ['app-github'], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
  });
}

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

function nightRow(missionId: string, mode: 'on' | 'report'): void {
  store.createNightRun({ runId: 'r', missionId, kind: 'proposal', mode, folder: PROJECT, continuedFrom: null, startedAt: Date.now() });
}

async function launch(agent: string, mode: 'on' | 'report' | null): Promise<{ args: string[]; spawned: boolean; error?: Error }> {
  const host = getHost();
  const original = host.spawn;
  const seen = { args: [] as string[], spawned: false };
  host.spawn = ((_cmd: string, args: string[]) => { seen.spawned = true; seen.args = args; return fakeChild(); }) as typeof host.spawn;
  const missionId = randomUUID();
  if (mode) nightRow(missionId, mode);
  try {
    await spawnAgent(agent, 'work', { channel: 'night-shift' }, { missionId, explicitResume: null });
    missions.push(missionId);
    return seen;
  } catch (error) {
    return { ...seen, error: error as Error };
  } finally {
    host.spawn = original;
  }
}

/** Runs `work` with the host's spawn replaced by a child that answers nothing by itself. */
async function withRecordingHost(work: () => Promise<void>, onChild?: (child: ChildProcessWithoutNullStreams) => void): Promise<{ spawned: boolean }> {
  const host = getHost();
  const original = host.spawn;
  const seen = { spawned: false };
  host.spawn = (() => { seen.spawned = true; const child = fakeChild(); onChild?.(child); return child; }) as typeof host.spawn;
  try {
    await work();
    return seen;
  } finally {
    host.spawn = original;
  }
}

const denied = (args: string[]): string[] => {
  const at = args.indexOf('--disallowedTools');
  return at >= 0 ? args[at + 1]!.split(',') : [];
};

test('the night conversation starts without foreign servers and connectors, and with the publishing commands denied', async () => {
  const run = await launch('claude.night', 'on');
  assert.equal(run.error, undefined);
  assert.ok(run.args.includes('--strict-mcp-config'), 'no server of the CLI\'s own configuration, no account connector');
  const list = denied(run.args);
  const { NIGHT_DENIED_PATTERNS } = await import('./night-shift-guard.js');
  assert.ok(NIGHT_DENIED_PATTERNS.length >= 7);
  for (const pattern of NIGHT_DENIED_PATTERNS) {
    assert.ok(list.includes(`Bash(${pattern})`), `Bash ${pattern}`);
    assert.ok(list.includes(`PowerShell(${pattern})`), `PowerShell ${pattern}`);
  }
  assert.equal(list.includes('Write'), false, 'a video night writes files');
});

/** A rule's wildcard as Claude Code documents it: `*` is any text; a lone trailing ` *` also matches the bare command. */
function matches(pattern: string, command: string): boolean {
  const stars = pattern.split('*').length - 1;
  if (stars === 1 && pattern.endsWith(' *') && command === pattern.slice(0, -2)) return true;
  const source = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*');
  return new RegExp(`^${source}$`).test(command);
}

test('publishing and merging are refused also with git options before them; everyday git stays free', async () => {
  const { NIGHT_DENIED_PATTERNS } = await import('./night-shift-guard.js');
  const refused = (command: string): boolean => NIGHT_DENIED_PATTERNS.some((p) => matches(p, command));
  for (const command of [
    'git push', 'git push origin fix/x', 'git merge main', 'git send-pack x y',
    'git -C D:/work/x push origin fix/x', 'git -C "D:/work/x y" push', 'git -C x merge topic', 'git -C x merge',
    'git -c push.default=current push', 'git --git-dir=x/.git send-pack u', 'git --no-pager -C x push -u origin y',
    'gh pr create', 'kaggle kernels push',
  ]) assert.equal(refused(command), true, command);
  for (const command of [
    'git log --oneline -5', 'git log --merges', 'git status', 'git status --short', 'git commit -m "add the merger notes"',
    'git commit -m "do not push this yet"', 'git -C D:/work/x log --oneline', 'git -C x status', 'git -C x commit -m "wip"',
    'git -C x merge-base main HEAD', 'git -C x diff', 'git add .',
  ]) assert.equal(refused(command), false, command);
});

test('the night\'s task is filed as coming from Timon, its session is never resumed by day', async () => {
  setMainAgentName('claude.night');
  const missionId = randomUUID();
  const run = await withRecordingHost(async () => {
    nightRow(missionId, 'on');
    await nightConversation.start({ missionId, prompt: 'night task', title: 'Night', deadline: Date.now() + 60_000, aborted: () => false });
    missions.push(missionId);
  });
  assert.equal(run.spawned, true);
  const first = dbApi.listEvents(missionId).find((e) => e.type === 'user')!;
  assert.deepEqual((JSON.parse(first.payload) as { origin?: unknown }).origin, { kind: 'system', from: 'timon' });
  const before = dbApi.getLatestSessionForAgent('claude.night');
  dbApi.setMissionSession(missionId, 'session-of-the-night');
  assert.equal(dbApi.getLatestSessionForAgent('claude.night'), before);
  assert.equal(dbApi.getLatestSessionForAgent('claude.night', null), before);
});

/** A conversation of the person with the main agent, at rest or in the middle of a turn. */
async function chat(rest: boolean): Promise<string> {
  const id = randomUUID();
  let child!: ChildProcessWithoutNullStreams;
  await withRecordingHost(async () => { await spawnAgent('claude.night', 'hello', undefined, { missionId: id, explicitResume: null }); }, (c) => { child = c; });
  missions.push(id);
  if (rest) {
    child.stdout.push(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: `s-${id}`, result: 'ok', duration_ms: 1, num_turns: 1 })}\n`);
    await waitUntil(() => !missionNeedsWorkdayWait(id), 'the chat is at rest');
  }
  return id;
}

test('a resting General conversation makes room for the night, a working one is never ended', async () => {
  setMainAgentName('claude.night');
  for (const rest of [true, false]) {
    const id = await chat(rest);
    const missionId = randomUUID();
    await withRecordingHost(async () => {
      nightRow(missionId, 'on');
      await nightConversation.start({ missionId, prompt: 'night task', title: 'Night', deadline: Date.now() + 60_000, aborted: () => false });
      missions.push(missionId);
    });
    assert.equal(dbApi.getMission(id)!.status, rest ? 'terminated' : 'running', rest ? 'resting' : 'working');
    for (const other of missions.splice(0)) killAgent(other, { source: 'test' });
    await waitUntil(() => liveMissionCount() === 0, 'ended');
  }
});

test('a report night only reads: no shell, no writing, no helpers', async () => {
  const run = await launch('claude.night', 'report');
  assert.equal(run.error, undefined);
  const list = denied(run.args);
  for (const tool of ['Bash', 'PowerShell', 'Write', 'Edit', 'NotebookEdit', 'Agent']) assert.ok(list.includes(tool), tool);
});

test('an ordinary conversation of the main agent is left as it was', async () => {
  const run = await launch('claude.night', null);
  assert.equal(run.error, undefined);
  assert.equal(denied(run.args).some((rule) => rule.startsWith('Bash(gh ')), false);
});

test('a backend that cannot hold these limits does not run a night', async () => {
  const run = await launch('codex.night', 'on');
  assert.equal(run.spawned, false);
  assert.match(run.error?.message ?? '', /night shift/);
});

function ask(missionId: string | null, method: string, path: string): number {
  let status = 0;
  const res = { status(code: number) { status = code; return this; }, json() { return this; } } as unknown as Response;
  const auth = missionId ? { kind: 'api-token', missionId, user: null } : { kind: 'session', user: { id: 'u' } };
  const refused = rejectNightRoute({ auth, method, path, headers: {}, socket: {}, get: () => undefined } as unknown as Request, res);
  assert.equal(refused, status === 403);
  return status;
}

test('its token reads, and writes nothing: no start of work, no mail, upload, merge or Kaggle job', () => {
  const missionId = randomUUID();
  nightRow(missionId, 'on');
  assert.equal(ask(missionId, 'GET', '/api/tasks'), 0);
  for (const path of [
    '/api/agents/spawn', '/api/agents/ephemeral', '/api/tasks', '/api/general/plans/submit', '/api/mail/draft', '/api/mail/send',
    '/api/tasks/abc/integrate', '/api/video-factory/studio-jobs', '/api/google/calendar/create', '/api/permissions/request',
    '/api/gemini-live/speech-files', '/api/missions/x/message',
  ]) assert.equal(ask(missionId, 'POST', path), 403, path);
  assert.equal(ask(missionId, 'DELETE', '/api/missions/x'), 403);
  assert.equal(ask(randomUUID(), 'POST', '/api/agents/spawn'), 0, 'another mission is not touched');
  assert.equal(ask(null, 'POST', '/api/tasks'), 0, 'the person is not touched');
});

test('the narrator voice is opened by its setting only, and never in a report night', () => {
  assert.equal(nightRouteAllowed('on', 'POST', '/api/gemini-live/speech-files'), false);
  process.env.TIMON_NIGHT_SHIFT_SPEECH = 'on';
  invalidateSettingsCache();
  assert.equal(nightRouteAllowed('on', 'POST', '/api/gemini-live/speech-files'), true);
  assert.equal(nightRouteAllowed('report', 'POST', '/api/gemini-live/speech-files'), false);
  delete process.env.TIMON_NIGHT_SHIFT_SPEECH;
  invalidateSettingsCache();
});

test('the browser comes back by its setting only, never in a report night', async () => {
  const path = '/api/native-browser/mission/command';
  const hasBrowser = (args: string[]): boolean => args.some((arg) => arg.includes('timon-browser'));
  assert.equal(nightRouteAllowed('on', 'POST', path), false);
  assert.equal(hasBrowser((await launch('claude.night', 'on')).args), false);
  process.env.TIMON_NIGHT_SHIFT_BROWSER = 'on';
  invalidateSettingsCache();
  try {
    assert.equal(nightRouteAllowed('on', 'POST', path), true);
    assert.equal(nightRouteAllowed('report', 'POST', path), false);
    assert.equal(nightRouteAllowed('on', 'POST', '/api/native-browser/profile/command'), false);
    assert.equal(hasBrowser((await launch('claude.night', 'on')).args), true);
    assert.equal(hasBrowser((await launch('claude.night', 'report')).args), false);
  } finally {
    delete process.env.TIMON_NIGHT_SHIFT_BROWSER;
    invalidateSettingsCache();
  }
});

test('at night the browser looks: nothing that acts in a page gets through', () => {
  const missionId = randomUUID();
  nightRow(missionId, 'on');
  for (const body of [
    { action: 'start' }, { action: 'status' }, { action: 'navigate', url: 'https://www.youtube.com/watch?v=x' }, { action: 'newTab', url: 'about:blank' },
    { action: 'screenshot' }, { action: 'evaluate', expression: BROWSER_SNAPSHOT_SCRIPT }, { action: 'input', event: { type: 'wheel', deltaY: 400 } },
  ]) assert.equal(nightBrowserRefusalOf(missionId, body), null, JSON.stringify(body));
  const acting = [
    { action: 'input', event: { type: 'click', x: 1, y: 1 } }, { action: 'input', event: { type: 'text', text: 'x' } }, { action: 'input', event: { type: 'key', key: 'Enter' } },
    { action: 'input' }, { action: 'evaluate', expression: 'document.forms[0].submit()' }, { action: 'evaluate' }, { action: 'fillCredential', credentialId: 'x' },
    { action: 'listCredentials' }, { action: 'fileUploadBegin' }, { action: 'downloadRead' }, { action: 'dialogRespond', accept: true }, { action: 'networkGet', reqid: 1 },
    { action: 'navigate', url: 'javascript:alert(1)' }, { action: 'navigate', url: 'file:///c:/x' }, { action: 'newTab', url: 5 }, {}, null,
  ];
  for (const body of acting) assert.match(nightBrowserRefusalOf(missionId, body) ?? '', /night conversation/, JSON.stringify(body));
  assert.equal(nightBrowserRefusalOf(randomUUID(), acting[0]), null, 'another mission is not touched');
  assert.equal(nightBrowserRefusalOf(null, acting[0]), null, 'the person is not touched');
});
