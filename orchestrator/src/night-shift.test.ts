/**
 * The night shift itself: switch, report night, the order of the nights, time limit, cancel, restart.
 * The conversation is a stand-in; no model is ever asked.
 *
 * `npm test -- src/night-shift.test.ts`
 */
import './test-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = await import('./night-shift-store.js');
const { runNightShift, abortNightShift, recoverNightShiftOnBoot, nightShiftExtraMs } = await import('./night-shift.js');
type Deps = NonNullable<Parameters<typeof runNightShift>[1]>;
type Conversation = Deps['conversation'];

const MIN = 60_000;

let clock = 1_700_000_000_000;
let root: string;
let mode: string;
let started: { missionId: string; prompt: string }[];
let sent: string[];
let stopped: string[];
/** What the stand-in does while the time passes. */
let onSleep: (folder: string) => void;
let busy: () => boolean;
let answer: string;
let trouble: 'quota' | null;
let startError: Error | null;
let lines: Record<string, string>;

const folderOfPrompt = (prompt: string): string => /Night folder: (.+)/.exec(prompt)?.[1]?.trim() ?? '';

function writeResult(folder: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(join(folder, 'idea.md'), 'idea');
  const kind = store.runningNights()[0]!.kind;
  if (kind !== 'proposal') writeFileSync(join(folder, 'film.mp4'), 'film');
  writeFileSync(join(folder, 'ergebnis.json'), JSON.stringify({
    kind, title: `title ${clock}`, summary: 'Short.', state: 'done',
    files: kind === 'proposal' ? ['idea.md'] : ['film.mp4'], sources: ['somewhere, 1:00'], next: '', ...extra,
  }));
}

function conversation(): Conversation {
  return {
    start: async (input) => {
      if (startError) throw startError;
      started.push({ missionId: input.missionId, prompt: input.prompt });
    },
    send: async (_missionId, text) => { sent.push(text); },
    busy: () => busy(),
    stop: (missionId) => { stopped.push(missionId); },
    answer: () => answer,
    trouble: () => trouble,
  };
}

function deps(over: Partial<Deps> = {}): Deps {
  return {
    conversation: conversation(),
    mode: () => mode,
    now: () => clock,
    sleep: async (ms) => {
      clock += Math.max(1, ms);
      const last = started.at(-1);
      if (last) onSleep(folderOfPrompt(last.prompt));
    },
    root: () => root,
    workspace: () => null,
    channelBook: () => '',
    projects: () => [{ slug: 'app', cwd: '/nowhere' }],
    mainLines: async () => ({ ...lines }),
    paused: () => new Set(['frozen']),
    probe: async () => ({ seconds: 20, width: 1080, height: 1920 }),
    ...over,
  };
}

function night(opts: { cancelled?: () => boolean; minutes?: number; probe?: boolean } = {}, over: Partial<Deps> = {}) {
  clock += 24 * 60 * MIN;
  return runNightShift({
    runId: `run-${clock}`,
    deadline: clock + (opts.minutes ?? 120) * MIN,
    stopped: opts.cancelled ?? (() => false),
    probe: opts.probe ?? false,
  }, deps(over));
}

/** A night that hands in a result after a few minutes and ends its turn. */
function handsIn(extra: Record<string, unknown> = {}): void {
  let done = false;
  onSleep = (folder) => { if (!done && folder) { writeResult(folder, extra); done = true; } busy = () => !done; };
}

beforeEach(() => {
  store.resetNightShiftForTest();
  root = mkdtempSync(join(tmpdir(), 'timon-night-root-'));
  mode = 'on';
  started = [];
  sent = [];
  stopped = [];
  onSleep = () => {};
  busy = () => true;
  answer = '';
  trouble = null;
  startError = null;
  lines = { 'refs/heads/main': 'aaa' };
});

test('switch off: nothing happens, no conversation, no record, no extra time', async () => {
  for (const value of ['off', '', 'yes']) {
    mode = value;
    const r = await night();
    assert.equal(r.state, 'skipped');
  }
  assert.equal(started.length, 0);
  assert.equal(readdirSync(root).length, 0);
  assert.equal(store.morningNight(clock), null);
  assert.equal(nightShiftExtraMs(false, 'off'), 0);
  assert.equal(nightShiftExtraMs(false, 'report'), 10 * MIN);
  assert.equal(nightShiftExtraMs(false, 'on'), 120 * MIN);
  assert.equal(nightShiftExtraMs(true, 'on'), 0);
});

test('a trial run of the evening starts no night', async () => {
  assert.equal((await night({ probe: true })).state, 'skipped');
  assert.equal(started.length, 0);
});

test('too little time left: no night is started', async () => {
  assert.equal((await night({ minutes: 10 })).state, 'skipped');
  assert.equal(started.length, 0);
});

test('report mode: it only asks what would be done, moves nothing on and stays report', async () => {
  mode = 'report';
  answer = 'I would make a proposal about X.';
  busy = () => false;
  for (let i = 0; i < 2; i += 1) assert.equal((await night()).state, 'done');
  const row = store.morningNight(clock)!;
  assert.equal(row.state, 'report');
  assert.equal(row.summary, answer);
  assert.equal(store.canDecide(row, clock), false);
  assert.match(started[0]!.prompt, /only read/);
  assert.equal(store.planNight().kind, 'proposal');
  assert.equal(mode, 'report');
  assert.equal(stopped.length, 2);
});

test('a valid result is recorded, the conversation stopped, the next night is the next kind', async () => {
  handsIn();
  const r = await night();
  assert.equal(r.state, 'done');
  const row = store.morningNight(clock)!;
  assert.equal(row.state, 'done');
  assert.equal(row.files.length, 1);
  assert.equal(store.canDecide(row, clock), true);
  assert.deepEqual(stopped, [row.missionId]);
  assert.equal(store.planNight().kind, 'video_idea');
});

test('without a valid result nothing is finished and the order stands', async () => {
  busy = () => false;
  const r = await night();
  assert.equal(r.state, 'failed');
  assert.match(r.detail, /not finished/);
  const row = store.morningNight(clock)!;
  assert.equal(row.state, 'missing');
  assert.equal(store.canDecide(row, clock), false);
  assert.equal(store.planNight().kind, 'proposal');
});

test('an unfinished video is continued once, in its folder, and its old result does not count again', async () => {
  handsIn();
  await night();
  handsIn({ state: 'partial', next: 'render the film' });
  assert.equal((await night()).state, 'failed');
  const half = { folder: folderOfPrompt(started.at(-1)!.prompt) };
  assert.match(started.at(-1)!.prompt, /"kind":"video_idea"/);
  handsIn();
  await night();
  // The continuation ends without writing anything: the old partial result must not be read again.
  onSleep = () => { busy = () => false; };
  await night();
  const second = started.at(-1)!;
  assert.match(second.prompt, /unfinished video/);
  assert.match(second.prompt, /render the film/);
  assert.equal(folderOfPrompt(second.prompt), half.folder);
  assert.equal(existsSync(join(half.folder, 'ergebnis.json')), false);
  assert.ok(readdirSync(half.folder).some((f) => f.startsWith('ergebnis.previous')), 'kept, not deleted');
  assert.equal(store.planNight().continues, null);
});

test('time up: one reminder 15 minutes before, then stopped, and it says timeout', async () => {
  const before = clock;
  const r = await night();
  assert.equal(r.state, 'timeout');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /minutes left/);
  assert.equal(stopped.length, 1);
  assert.ok(clock - before <= 24 * 60 * MIN + 120 * MIN, 'ends within its time');
});

test('a result written before the time ran out counts, even while it is still busy', async () => {
  let done = false;
  onSleep = (folder) => { if (!done) { writeResult(folder); done = true; } };
  assert.equal((await night()).state, 'done');
});

test('a cancel by the person stops the conversation at once', async () => {
  let cancelled = false;
  onSleep = () => {
    cancelled = true;
    abortNightShift('cancelled by the person');
    assert.equal(stopped.length, 1, 'stopped before the loop looks again');
  };
  await night({ cancelled: () => cancelled });
  const row = store.morningNight(clock)!;
  assert.equal(row.state, 'missing');
  assert.match(row.reason, /cancelled/);
});

test('an empty quota ends it with the reason, and the order stands', async () => {
  startError = new Error('usage limit reached');
  const r = await night();
  assert.equal(r.state, 'failed');
  assert.match(r.detail, /usage limit/);
  assert.equal(store.getNightRun(store.morningNight(clock)!.id)!.started, false);
  assert.equal(store.planNight().kind, 'proposal');
});

test('a restart of the daemon in the middle of the night closes it as not finished', async () => {
  const row = store.createNightRun({ runId: 'r', missionId: 'lost', kind: 'proposal', mode: 'on', folder: root, continuedFrom: null, startedAt: clock });
  recoverNightShiftOnBoot({ conversation: conversation(), now: () => clock });
  assert.deepEqual(stopped, ['lost']);
  const after = store.getNightRun(row.id)!;
  assert.equal(after.state, 'missing');
  assert.match(after.reason, /restart/);
  assert.equal(store.planNight().kind, 'proposal');
});

test('the task names the folder, the limits, paused projects and what was refused', async () => {
  handsIn();
  await night();
  const row = store.morningNight(clock)!;
  store.decideNight(row.id, 'no', clock);
  busy = () => true;
  handsIn();
  await night();
  const prompt = started.at(-1)!.prompt;
  assert.ok(prompt.includes(row.title), 'refused title');
  assert.match(prompt, /never again/);
  assert.match(prompt, /frozen/);
  assert.match(prompt, /publish nothing/i);
  assert.match(prompt, /ergebnis\.json/);
  assert.match(prompt, /9:16/);
});

test('a changed main line of a project is reported as an error', async () => {
  handsIn();
  const fill = onSleep;
  onSleep = (folder) => { lines = { 'refs/heads/main': 'bbb' }; fill(folder); };
  const r = await night();
  assert.equal(r.state, 'failed');
  assert.match(r.detail, /main line of app changed/);
  assert.deepEqual(store.morningNight(clock)!.changed, ['app']);
});

test('a paused project is compared too: it is the one that must stay untouched', async () => {
  handsIn();
  const fill = onSleep;
  let frozen = 'aaa';
  onSleep = (folder) => { frozen = 'bbb'; fill(folder); };
  const r = await night({}, {
    projects: () => [{ slug: 'frozen', cwd: '/frozen' }],
    mainLines: async () => ({ 'refs/heads/main': frozen }),
  });
  assert.equal(r.state, 'failed');
  assert.deepEqual(store.morningNight(clock)!.changed, ['frozen']);
});

test('a partly prepared proposal is what was asked for, not a failed step', async () => {
  handsIn({ state: 'partial', next: 'the rest' });
  const r = await night();
  assert.equal(r.state, 'done');
  assert.match(r.detail, /^proposal prepared: /);
  assert.equal(store.canDecide(store.morningNight(clock)!, clock), true);
});

test('the conversation ends minutes before the step must be over, so the result can still be read', async () => {
  const start = clock + 24 * 60 * MIN;
  assert.equal((await night({ minutes: 120 })).state, 'timeout');
  assert.ok(clock - start <= 115 * MIN, `used ${(clock - start) / MIN} min`);
  assert.ok(clock - start >= 114 * MIN);
});

test('the task says where it may write, and names the exceptions of a proposal night only', async () => {
  handsIn();
  await night();
  await night();
  const [proposal, video] = [started[0]!.prompt, started[1]!.prompt];
  for (const prompt of [proposal, video]) {
    assert.match(prompt, /Write only into the night folder/);
    assert.match(prompt, /Delete nothing/);
    assert.match(prompt, /settings\.json/);
  }
  assert.match(proposal, /Two exceptions/);
  assert.match(proposal, /local branch/);
  assert.doesNotMatch(video, /Two exceptions|local branch/);
});
