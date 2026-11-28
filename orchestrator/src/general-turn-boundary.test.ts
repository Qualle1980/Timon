/**
 * P13 S2a — the shared turn boundary in agent.ts (design §2 steps 8-10, §2.2; decisions S0-3 Nr. 12,
 * S0-fix1 Nr. 2, S1 Nr. 5). No real provider CLI runs: `host.spawn` is a fake child (as in
 * `engine-runner-parity.test.ts`) and a protocol session is a fake `openSession`.
 * Each test names the wrong variant it catches.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { waitUntil } from '../tests/helpers/wait-until.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { getHost } = await import('./host/index.js');
const { spawnAgent, upsertAgent, sendToAgent, steerMission, respawnWithResume, killAgent, isRunning, interruptAgent, liveMissionCount } = await import('./agent.js');
const { db, dbApi, generalStore } = await import('./db.js');
const { bus } = await import('./bus.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');
const { missionFenced } = await import('./mission-fence-state.js');
const { GeneralNoDirectWorkError } = await import('./general/store.js');
const { turnEndOf, durableTurnEnd, receiptOf } = await import('./general-turn.js');
const { reduceTurn } = await import('./general/turn-state.js');
type BusEvent = import('./bus.js').BusEvent;

type Fake = { args: string[]; written: string[]; line: (event: unknown) => void; exit: (code: number) => void; err: (text: string) => void };
const children: Fake[] = [];
let onSpawn: (() => void) | null = null;
const host = getHost();
host.spawn = ((_cmd: string, args: string[]) => {
  onSpawn?.();
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 5000 + children.length; child.exitCode = null; child.signalCode = null;
  const written: string[] = [];
  const write = child.stdin.write.bind(child.stdin) as (chunk: unknown, ...rest: unknown[]) => boolean;
  child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return write(chunk, ...rest); }) as typeof child.stdin.write;
  child.stdin.resume();
  const exit = (code: number) => { child.exitCode = code; child.emit('exit', code); child.emit('close', code); };
  child.kill = (() => { setImmediate(() => exit(143)); return true; }) as typeof child.kill;
  children.push({ args: [...(args ?? [])], written, exit, err: (text) => { child.stderr.emit('data', Buffer.from(text)); }, line: (event) => { child.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`)); } });
  return child;
}) as typeof host.spawn;

{
  const { mountOfficialProviders, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
  await mountOfficialProviders();
  await stubCodexSignIn();
}

const AGENT = 's2a-general';
upsertAgent({
  name: AGENT, system_prompt: 'witness — does nothing.',
  config: { cwd: tmpdir(), backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const now = (): number => Date.now();
const OWNER = 'u-s2a';
const GENERAL_ID = 'g-s2a';
generalStore.ensureInstance({ id: GENERAL_ID, ownerUserId: OWNER, agentName: AGENT, now: now() });

const missions: string[] = [];
after(() => { for (const id of missions) killAgent(id, { source: 'test' }); });
// Each test ends the missions it left live: kept until the end of the file they reach the spawn
// circuit breaker's ceiling (2x the soft cap, 4 by day) and refuse the later tests' launches.
afterEach(async () => {
  for (const row of dbApi.listRunningMissions()) killAgent(row.id, { source: 'test' });
  await waitUntil(() => liveMissionCount() === 0, 'every mission of the test ended');
});

const SUCCESS = { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } };

function reserve(text: string): string {
  const id = randomUUID();
  const r = generalStore.reserveTurn({
    id, generalId: GENERAL_ID, ownerUserId: OWNER, kind: 'person', idemKey: randomUUID(), fingerprint: `fp-${id}`,
    surface: 'desktop', mode: null, inputText: text, now: now(),
  });
  assert.equal(r.kind, 'reserved');
  return id;
}
function link(turnId: string, missionId: string): void {
  assert.equal(generalStore.updateTurn(turnId, 'reserved', { state: 'linked', missionId }, now()), 'ok');
}
const key = (turnId: string) => ({ turnId, surface: 'desktop' as const, kind: 'person' as const });

type UserPayload = { message: { content: unknown }; origin?: unknown; general?: { turnId: string; surface: string | null; kind: string } };
const userEvents = (missionId: string) => dbApi.listEvents(missionId)
  .filter((e) => e.type === 'user')
  .map((e) => ({ id: e.id, payload: JSON.parse(e.payload) as UserPayload }));
const systemTurns = () => generalStore.listInbox(GENERAL_ID).filter((t) => t.kind === 'system');

/** A General mission spawned through the boundary with its first person turn, in a fresh session (as the port does). */
async function generalMission(first = 'first question', agent = AGENT): Promise<{ missionId: string; first: string; fake: Fake }> {
  const missionId = randomUUID();
  generalStore.linkGeneralMission({ generalId: GENERAL_ID, missionId, now: now() });
  const turn = reserve(first);
  link(turn, missionId);
  await spawnAgent(agent, first, undefined, { missionId, general: key(turn), explicitResume: null });
  missions.push(missionId);
  const fake = children.at(-1)!;
  fake.line({ type: 'system', subtype: 'init', session_id: `sess-${missionId.slice(0, 6)}` });
  return { missionId, first: turn, fake };
}

type TurnComplete = Extract<BusEvent, { kind: 'turn_complete' }>;
function turnCompletes(): { ids: (missionId: string) => (string | undefined)[]; all: (missionId: string) => TurnComplete[]; stop: () => void } {
  const seen: BusEvent[] = [];
  const on = (ev: BusEvent): void => { seen.push(ev); };
  bus.on('event', on);
  const all = (id: string): TurnComplete[] => seen.flatMap((ev) => (ev.kind === 'turn_complete' && ev.missionId === id ? [ev] : []));
  return {
    ids: (id) => all(id).map((ev) => ev.generalTurnId),
    all,
    stop: () => { bus.off('event', on); },
  };
}

// --- step 8: the user event carries `general` in the same transaction ---

test('spawn: the first text writes general {turnId, surface, kind} on its user event and delivers the receipt', async () => {
  // Wrong variant: the field is missing at spawn, or the receipt is not moved to delivered with the event id.
  const { missionId, first } = await generalMission('hello general');
  const [ev] = userEvents(missionId);
  assert.deepEqual(ev!.payload.general, { turnId: first, surface: 'desktop', kind: 'person' });
  assert.equal(ev!.payload.origin, undefined, 'origin unchanged: the bubble stays the person\'s');
  const receipt = generalStore.getTurn(first)!;
  assert.equal(receipt.state, 'delivered');
  assert.equal(receipt.userEventId, ev!.id);
});

test('send: rollback of the user-event transaction leaves neither the event nor the receipt change', async () => {
  // Wrong variant: the receipt is written in its own transaction after the event (the event survives).
  const { missionId, first, fake } = await generalMission();
  fake.line(SUCCESS);
  await waitUntil(() => generalStore.getTurn(first)!.state === 'delivered', 'first turn delivered');
  const next = reserve('second');
  link(next, missionId);
  const before = userEvents(missionId).length;
  const written = fake.written.length;
  const original = generalStore.updateTurn;
  generalStore.updateTurn = (() => { throw new Error('injected receipt write failure'); }) as typeof original;
  try {
    await assert.rejects(sendToAgent(missionId, 'second', undefined, null, null, undefined, { general: key(next) }), /injected/);
  } finally {
    generalStore.updateTurn = original;
  }
  assert.equal(userEvents(missionId).length, before, 'no user event');
  assert.equal(generalStore.getTurn(next)!.state, 'linked');
  assert.equal(generalStore.getTurn(next)!.userEventId, null);
  assert.equal(fake.written.length, written, 'nothing reached the backend');
});

test('send: a receipt that cannot take a user event (already answered) is refused, nothing written', async () => {
  // Wrong variant: any turn key is accepted and its event written, whatever the receipt says.
  const { missionId, fake } = await generalMission();
  fake.line(SUCCESS);
  const done = reserve('done already');
  link(done, missionId);
  assert.equal(generalStore.updateTurn(done, 'linked', { state: 'answered' }, now()), 'ok');
  const before = userEvents(missionId).length;
  await assert.rejects(sendToAgent(missionId, 'again', undefined, null, null, undefined, { general: key(done) }));
  assert.equal(userEvents(missionId).length, before);
});

// --- step 10: other callers on a General mission are queued as system receipts ---

test('a late question answer / wake without a turn key on a General mission is queued as a system receipt, not delivered', async () => {
  // Wrong variant: the old send path still delivers into the General mission (a second turn in flight).
  const { missionId, fake } = await generalMission();
  fake.line(SUCCESS);
  const before = userEvents(missionId).length;
  const written = fake.written.length;
  const queuedBefore = systemTurns().length;
  // permissions.ts late answer and wake.ts both go through sendToAgent (then respawnWithResume).
  assert.equal(await sendToAgent(missionId, 'late answer: yes', undefined, { kind: 'system', from: 'orchestrator' }), 'delivered');
  assert.equal(userEvents(missionId).length, before, 'no user event');
  assert.equal(fake.written.length, written, 'nothing written to the process');
  const queued = systemTurns().slice(queuedBefore);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.inputText, 'late answer: yes');
  assert.equal(queued[0]!.state, 'reserved');
  assert.equal(queued[0]!.ownerUserId, OWNER);
});

test('respawnWithResume (wake) without a turn key on a General mission queues too, and launches nothing', async () => {
  // Wrong variant: a dead General mission is resumed by the wake loop outside the queue.
  const { missionId, fake } = await generalMission();
  fake.line(SUCCESS);
  await killAgent(missionId, { source: 'test' });
  await waitUntil(() => !isRunning(missionId), 'the process to leave');
  const spawned = children.length;
  const queuedBefore = systemTurns().length;
  assert.equal(await respawnWithResume(missionId, 'wake: your child finished'), true);
  assert.equal(children.length, spawned, 'no process launched');
  assert.equal(systemTurns().length, queuedBefore + 1);
});

test('steer without a turn key on a General mission is queued as a system receipt', async () => {
  // Wrong variant: the steer route redirects the General's running turn directly.
  const { missionId, fake } = await generalMission();
  const written = fake.written.length;
  const queuedBefore = systemTurns().length;
  const res = await steerMission(missionId, 'go left');
  assert.deepEqual(res, { outcome: 'steered', general: 'queued' });
  assert.equal(fake.written.length, written);
  assert.equal(systemTurns().length, queuedBefore + 1);
});

test('a mission NOT in general_missions keeps the old send (no receipt, no general field)', async () => {
  // Wrong variant: the boundary queues or tags every mission.
  const missionId = await spawnAgent(AGENT, 'plain mission');
  missions.push(missionId);
  const fake = children.at(-1)!;
  fake.line({ type: 'system', subtype: 'init', session_id: 'plain' });
  fake.line(SUCCESS);
  const queuedBefore = systemTurns().length;
  assert.equal(await sendToAgent(missionId, 'plain follow-up', undefined, { kind: 'system', from: 'orchestrator' }), 'delivered');
  const evs = userEvents(missionId);
  assert.equal(evs.length, 2);
  assert.equal(evs[1]!.payload.general, undefined);
  assert.equal(systemTurns().length, queuedBefore);
});

test('a permission change on an idle legacy General never relaunches it on an inherited session (wrong: the stored id goes straight to spawnTurn)', async () => {
  // A General conversation begun before fresh starts: it carries on an ordinary chat's session.
  const inherited = `sess-inh-${randomUUID().slice(0, 6)}`;
  const missionId = await spawnAgent(AGENT, 'old chat', undefined, { explicitResume: null });
  missions.push(missionId);
  const fake = children.at(-1)!;
  fake.line({ type: 'system', subtype: 'init', session_id: inherited });
  fake.line(SUCCESS);
  await waitUntil(() => dbApi.getMission(missionId)?.session_id === inherited, 'inherited session stored');
  generalStore.linkGeneralMission({ generalId: GENERAL_ID, missionId, now: now() });
  dbApi.setMissionPermissionModeOverride(missionId, 'plan');
  const turn = reserve('in plan now');
  link(turn, missionId);
  const spawned = children.length;
  assert.equal(await sendToAgent(missionId, 'in plan now', undefined, undefined, undefined, undefined, { general: key(turn) }), 'delivered');
  assert.equal(children.slice(spawned).some((c) => c.args.includes(inherited)), false, 'the inherited session is not resumed');
});

test('an idle unfenced General relaunch under the live gate carries its turn key (wrong: receipt stays linked)', async () => {
  // Person started while isolation was off; a fence becomes ready; an unattended
  // worker report must relaunch through the fence AND keep the General turn key
  // (neighbouring permission-mode relaunch already passes turn.general).
  const { missionId, first, fake } = await generalMission('start while unfenced');
  fake.line(SUCCESS);
  await waitUntil(() => dbApi.listEvents(missionId).some((e) => e.type === 'result'), 'first turn ended');
  assert.equal(missionFenced(missionId), false, 'live process runs unfenced');

  const previousFence = host.fence;
  host.fence = {
    mechanism: 'landlock',
    probe: () => ({ available: true, abi: 6 }),
    wrap: (_policy, cmd, args) => ({ cmd, args: [...args] }),
    witness: async () => ({ ran: true as const, status: 0, stderr: '' }),
  };
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'block'), { ok: true });
  invalidateSettingsCache();
  try {
    const report = reserve('worker report');
    link(report, missionId);
    const spawned = children.length;
    assert.equal(
      await sendToAgent(missionId, 'worker report', undefined, { kind: 'system', from: 'worker' }, null, undefined, { general: key(report) }),
      'delivered',
    );
    assert.ok(children.length > spawned, 'unfenced live process was relaunched');
    const receipt = generalStore.getTurn(report)!;
    assert.equal(receipt.state, 'delivered', 'relaunch carried the General turn key');
    assert.ok(receipt.userEventId, 'receipt closed with its user event id');
    const ev = userEvents(missionId).find((e) => e.payload.general?.turnId === report);
    assert.ok(ev, 'user event carries general {turnId, surface, kind}');
  } finally {
    host.fence = previousFence;
    setSetting('TIMON_WINDOWS_UNATTENDED', null);
    invalidateSettingsCache();
  }
});

// --- step 9: end of a turn ---

test('turnEndOf: a retry pending is not the end; no outcome = answered; cancelled / failed map through', () => {
  // Wrong variant: a transient failure with timon_retry pending is taken for the answer; or no outcome reads as failed.
  assert.equal(turnEndOf({ outcome: 'failed', ended: true }, true), null);
  assert.equal(turnEndOf({}, true), null);
  assert.deepEqual(turnEndOf({}, false), { state: 'answered', outcome: 'completed' });
  assert.deepEqual(turnEndOf({ outcome: 'completed' }, false), { state: 'answered', outcome: 'completed' });
  assert.deepEqual(turnEndOf({ outcome: 'cancelled' }, false), { state: 'cancelled', outcome: 'cancelled' });
  assert.deepEqual(turnEndOf({ outcome: 'failed', ended: true }, false), { state: 'failed', outcome: 'failed' });
});

test('durableTurnEnd: first result without timon_retry after the turn\'s user event, readable after a restart', () => {
  // Wrong variant: the retried failure (timon_retry) or a result before the user event is read as the answer.
  const missionId = randomUUID();
  dbApi.createMission(missionId, AGENT, 'durable read');
  dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false });
  const user = dbApi.insertEvent(missionId, 'user', { type: 'user', message: { role: 'user', content: 'q' } });
  assert.equal(durableTurnEnd(missionId, user.id), null, 'no result yet');
  dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'error', is_error: true, timon_retry: { attempt: 1, max: 2, delay_ms: 10 } });
  assert.equal(durableTurnEnd(missionId, user.id), null, 'a retried failure is not the end');
  const answer = dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false });
  dbApi.insertEvent(missionId, 'result', { type: 'result', subtype: 'success', is_error: false });
  assert.deepEqual(durableTurnEnd(missionId, user.id), { eventId: answer.id, state: 'answered', outcome: 'completed' });
});

// --- step 10: turn_complete is matched by the receipt id ---

test("fix1 Nr. 1: a queued steer is not written to stdin while A runs; after A ends and a restart, B is not answered with A's result", async () => {
  // Wrong variant: B's user event and text go to stdin while A runs, so A's result is the first result
  // after B's user event and a restart (durableTurnEnd) marks B answered with A's answer.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A');
    const written = fake.written.length;
    const userBefore = userEvents(missionId).length;
    const b = reserve('then B');
    const res = await steerMission(missionId, 'then B', null, undefined, null, key(b));
    assert.deepEqual(res, { outcome: 'steered', general: 'queued' });
    assert.equal(fake.written.length, written, 'nothing written to stdin while A runs');
    assert.equal(userEvents(missionId).length, userBefore, 'no user event for B yet');
    const held = generalStore.getTurn(b)!;
    assert.equal(held.state, 'reserved', 'B waits its turn (steer_queued -> wait)');
    assert.equal(held.steerMethod, 'queued');
    assert.equal(held.userEventId, null);
    fake.line(SUCCESS);
    await waitUntil(() => ends.ids(missionId).length === 1, 'end of A');
    assert.deepEqual(ends.ids(missionId), [first], "A's end carries A's id");
    // Daemon restart before B ran: the stored receipt as the S0 reducer reads it.
    const stored = generalStore.getTurn(b)!;
    assert.equal(stored.userEventId, null, "no user event of B: no result can be read as B's");
    const r = reduceTurn(receiptOf(stored), { type: 'restart' });
    assert.equal(r.receipt.state, 'reserved');
    assert.equal(r.action, 'deliver', 'B is still to be delivered as its own turn');
  } finally { ends.stop(); }
});

test("fix1 Nr. 2: a process that dies mid-turn closes A as failed (process_ended); the resume's answer goes to B", async () => {
  // Wrong variant: the exit publishes only mission_complete and A stays open, so B's result is shifted onto A.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A');
    await waitUntil(() => generalStore.getTurn(first)!.state === 'delivered', 'A delivered');
    fake.exit(1);
    await waitUntil(() => !isRunning(missionId), 'the process to leave');
    await waitUntil(() => ends.ids(missionId).includes(first), 'A closed');
    const endA = ends.all(missionId).find((ev) => ev.generalTurnId === first)!;
    assert.equal(endA.outcome, 'failed');
    assert.equal(endA.reason, 'process_ended');
    const b = reserve('B after the crash');
    link(b, missionId);
    const spawned = children.length;
    assert.equal(await respawnWithResume(missionId, 'B after the crash', undefined, null, undefined, undefined, { general: key(b) }), true);
    await waitUntil(() => children.length > spawned, 'the resumed process');
    await waitUntil(() => generalStore.getTurn(b)!.state === 'delivered', 'B delivered');
    children.at(-1)!.line(SUCCESS);
    await waitUntil(() => ends.ids(missionId).includes(b), 'end of B');
    assert.deepEqual(ends.ids(missionId).filter((id) => id !== undefined), [first, b], 'A failed once, B gets its own completion');
  } finally { ends.stop(); }
});

// --- step 5 / 2.2: launch_started before the launch, steer marker before a native steer ---

test('launch_started is recorded on the receipt BEFORE launchMissionProcess', async () => {
  // Wrong variant: recorded after the process started (a crash in between reads as "text reached no backend").
  const missionId = randomUUID();
  generalStore.linkGeneralMission({ generalId: GENERAL_ID, missionId, now: now() });
  const turn = reserve('launch me');
  link(turn, missionId);
  let atSpawn: number | null | undefined;
  onSpawn = () => { atSpawn = generalStore.getTurn(turn)?.launchStartedAt; };
  try {
    await spawnAgent(AGENT, 'launch me', undefined, { missionId, general: key(turn), explicitResume: null });
  } finally { onSpawn = null; }
  missions.push(missionId);
  assert.equal(typeof atSpawn, 'number', 'launch_started_at set when the process is spawned');
});

test('native steer: steer_send_started is written before the send, the steer says native and merges the receipt', async (t) => {
  // Wrong variant: the marker is written after the send (a crash in between would resend), or the method is not returned.
  const { getBackend } = await import('./backends/index.js');
  const backend = getBackend('claude');
  const openSession = backend.openSession;
  t.after(() => { backend.openSession = openSession; });
  let markerAtSend: string | null | undefined = 'unset';
  let steerTurn = '';
  backend.openSession = () => {
    const info = { sessionId: 'native-steer', resumed: false, capabilities: { loadSession: false, resume: false, mcp: false, image: false } };
    return {
      info,
      start: async () => info,
      prompt: () => new Promise(() => {}),
      steer: async () => { markerAtSend = generalStore.getTurn(steerTurn)?.steerMethod; return true; },
      cancel: async () => {},
      close: () => {},
    };
  };
  const missionId = randomUUID();
  generalStore.linkGeneralMission({ generalId: GENERAL_ID, missionId, now: now() });
  const a = reserve('long work');
  link(a, missionId);
  await spawnAgent(AGENT, 'long work', undefined, { missionId, general: key(a), explicitResume: null });
  missions.push(missionId);
  await waitUntil(() => generalStore.getTurn(a)!.state === 'delivered', 'A delivered');
  steerTurn = reserve('change course');
  const res = await steerMission(missionId, 'change course', null, undefined, null, key(steerTurn));
  assert.deepEqual(res, { outcome: 'steered', method: 'live', general: 'native' });
  assert.equal(markerAtSend, 'native', 'the marker stood before the send');
  const b = generalStore.getTurn(steerTurn)!;
  assert.equal(b.state, 'merged');
  assert.equal(b.mergedInto, a);
  assert.ok(b.userEventId, 'the steer text is logged with its turn id');
});

/** A protocol session whose `steer` the test writes; `finish()` ends the running prompt with a result. */
async function nativeSteerMission(
  t: { after: (fn: () => void) => void },
  steer: (api: { finish: () => void }) => Promise<boolean>,
): Promise<{ missionId: string; a: string; prompts: string[]; steers: () => number }> {
  const { getBackend } = await import('./backends/index.js');
  const backend = getBackend('claude');
  const openSession = backend.openSession;
  t.after(() => { backend.openSession = openSession; });
  const prompts: string[] = [];
  let steers = 0;
  let finish = (): void => {};
  backend.openSession = ({ host: sessionHost }) => {
    const info = { sessionId: `native-${randomUUID().slice(0, 6)}`, resumed: false, capabilities: { loadSession: false, resume: false, mcp: false, image: false } };
    return {
      info,
      start: async () => info,
      prompt: (text: string) => new Promise((resolve) => {
        prompts.push(text);
        finish = () => { sessionHost.emit({ type: 'result', payload: SUCCESS }); resolve({ stopReason: 'end_turn' }); };
      }),
      steer: async () => { steers += 1; return steer({ finish: () => finish() }); },
      cancel: async () => {},
      close: () => {},
    };
  };
  const missionId = randomUUID();
  generalStore.linkGeneralMission({ generalId: GENERAL_ID, missionId, now: now() });
  const a = reserve('long work');
  link(a, missionId);
  await spawnAgent(AGENT, 'long work', undefined, { missionId, general: key(a), explicitResume: null });
  missions.push(missionId);
  await waitUntil(() => generalStore.getTurn(a)!.state === 'delivered', 'A delivered');
  return { missionId, a, prompts, steers: () => steers };
}

test('fix1 Nr. 3: A ends on the run stream before the steer ack -> B merged with mergedInto = A', async (t) => {
  // Wrong variant: the parent is read from the open-turn FIFO after the ack, when A's end already removed it (mergedInto = null).
  const ends = turnCompletes();
  try {
    let aId = '';
    const { missionId, a } = await nativeSteerMission(t, async ({ finish }) => {
      finish();
      await waitUntil(() => ends.ids(missionId).includes(aId), 'A ended before the ack');
      return true;
    });
    aId = a;
    const b = reserve('change course');
    const res = await steerMission(missionId, 'change course', null, undefined, null, key(b));
    assert.deepEqual(res, { outcome: 'steered', method: 'live', general: 'native' });
    const row = generalStore.getTurn(b)!;
    assert.equal(row.state, 'merged');
    assert.equal(row.mergedInto, a);
  } finally { ends.stop(); }
});

test('fix1 Nr. 4: a native steer whose ack is lost keeps the marker; a restart reads uncertain, nothing is sent again', async (t) => {
  // Wrong variant: MissionSession turns the throw into false, steerMission clears the marker, and a restart redelivers B.
  const { missionId, prompts, steers } = await nativeSteerMission(t, async () => { throw new Error('connection reset after the request left'); });
  const b = reserve('change course');
  const res = await steerMission(missionId, 'change course', null, undefined, null, key(b));
  assert.equal(res.general, 'uncertain');
  assert.notEqual(res.outcome, 'no_turn', 'the caller must not send B again as a normal message');
  const row = generalStore.getTurn(b)!;
  assert.equal(row.state, 'reserved');
  assert.equal(row.steerMethod, 'native', 'the send marker stays');
  const r = reduceTurn(receiptOf(row), { type: 'restart' });
  assert.equal(r.receipt.state, 'uncertain');
  assert.equal(r.action, 'mark_uncertain');
  assert.equal(steers(), 1, 'one send only');
  assert.ok(!prompts.includes('change course'), 'never sent again as a prompt');
});

// --- S1 Nr. 5: spawn with parentMissionId of a General mission ---

test('spawnAgent with opts.parentMissionId of a General mission is refused like createMission', async () => {
  // Wrong variant: a workflow-node spawn with only parentMissionId bypasses the General creator lock.
  const { missionId } = await generalMission();
  const count = (db.prepare('SELECT COUNT(*) AS n FROM missions').get() as { n: number }).n;
  await assert.rejects(spawnAgent(AGENT, 'child work', undefined, { parentMissionId: missionId }), GeneralNoDirectWorkError);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM missions').get() as { n: number }).n, count, 'no mission row');
});

// --- S2a-fix2 (Codex p13s2acodex2): every exit path closes the open General turn as process_ended ---

const { registerDialect, registerProfile, allowOnlyMissionMcpDialectForTest } = await import('./backends/registry.js');
type Dialect = import('./backends/types.js').Dialect;
type NormalizedEvent = import('./backends/types.js').NormalizedEvent;
const ONE_SHOT = 's2a-one-shot';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir(), 's2a-witness');
const oneShot: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'none', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) { return { cmd: WITNESS_CLI, args: [], cwd: opts.cfg.cwd, initialStdin: null }; },
  writeUserInput() {},
  parseLine(line) {
    const raw = JSON.parse(line) as { type: string };
    return [{ type: raw.type, payload: raw } as NormalizedEvent];
  },
  extractSessionId(event) { return (event.payload as { session_id?: string }).session_id ?? null; },
  isSessionNotFoundError(stderr) { return stderr.includes('No conversation found'); },
};
registerDialect(`${ONE_SHOT}-test`, ONE_SHOT, oneShot);
// The witness CLI loads no MCP server at all: a General mission may run on it (Codex p13s4codex2 Nr. 1).
allowOnlyMissionMcpDialectForTest(ONE_SHOT);
registerProfile(`${ONE_SHOT}-test`, {
  id: ONE_SHOT, dialect: ONE_SHOT, label: 'One shot', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
upsertAgent({
  name: `${AGENT}-one-shot`, system_prompt: 'witness — does nothing.',
  config: { cwd: tmpdir(), backend: ONE_SHOT, skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

test('fix2 Nr. 2: a one-shot exit 0 without a result closes A as failed (process_ended), not as completed', async () => {
  // Wrong variant: the generic clean-exit turn_complete takes the id of A and reports it completed.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A', `${AGENT}-one-shot`);
    await waitUntil(() => generalStore.getTurn(first)!.state === 'delivered', 'A delivered');
    fake.exit(0);
    await waitUntil(() => ends.ids(missionId).includes(first), 'A closed');
    const endA = ends.all(missionId).filter((ev) => ev.generalTurnId === first);
    assert.equal(endA.length, 1, 'A closed once');
    assert.equal(endA[0]!.outcome, 'failed');
    assert.equal(endA[0]!.reason, 'process_ended');
  } finally { ends.stop(); }
});

test('fix2 Nr. 1: a fresh fallback that fails closes B before the mission ends', async () => {
  // Wrong variant: the catch publishes only mission_complete and B stays open (a later turn would take its end).
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A', `${AGENT}-one-shot`);
    fake.line(SUCCESS);
    await waitUntil(() => ends.ids(missionId).includes(first), 'A answered');
    fake.exit(0);
    await waitUntil(() => !isRunning(missionId), 'the first process to leave');
    const b = reserve('B on a lost session');
    link(b, missionId);
    let spawns = 0;
    onSpawn = () => { spawns++; if (spawns === 2) throw new Error('fresh launch refused'); };
    const order: string[] = [];
    const onOrder = (ev: BusEvent): void => {
      if (ev.missionId !== missionId) return;
      if (ev.kind === 'mission_complete') order.push('mission_complete');
      else if (ev.kind === 'turn_complete' && ev.generalTurnId) order.push(`turn:${ev.generalTurnId}`);
    };
    bus.on('event', onOrder);
    try {
      assert.equal(await respawnWithResume(missionId, 'B on a lost session', undefined, null, undefined, undefined, { general: key(b) }), true);
      await waitUntil(() => spawns === 1, 'the resume process');
      await waitUntil(() => generalStore.getTurn(b)!.state === 'delivered', 'B delivered');
      const resumed = children.at(-1)!;
      resumed.err('No conversation found with session ID sess-x');
      resumed.exit(1);
      await waitUntil(() => order.includes('mission_complete'), 'the mission to end');
    } finally { onSpawn = null; bus.off('event', onOrder); }
    // The fallback was really attempted (wrong: a broken not-found detection takes the crash path).
    assert.equal(spawns, 2, 'the fresh launch was attempted');
    const endB = ends.all(missionId).filter((ev) => ev.generalTurnId === b);
    assert.equal(endB.length, 1, 'B closed once');
    assert.equal(endB[0]!.outcome, 'failed');
    assert.ok(order.indexOf(`turn:${b}`) >= 0 && order.indexOf(`turn:${b}`) < order.indexOf('mission_complete'), 'B closed before mission_complete');
  } finally { ends.stop(); }
});

test('fix4 Nr. 1: a result that acknowledges a cancel closes A as cancelled, not answered', async () => {
  // Wrong variant: a session/cancel acknowledged as subtype cancelled without is_error reads as success.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A');
    await waitUntil(() => generalStore.getTurn(first)!.state === 'delivered', 'A delivered');
    fake.line({ type: 'result', subtype: 'cancelled', is_error: false, stop_reason: 'cancelled', usage: { input_tokens: 1, output_tokens: 1 } });
    await waitUntil(() => ends.ids(missionId).includes(first), 'A closed');
    assert.equal(ends.all(missionId).find((ev) => ev.generalTurnId === first)!.outcome, 'cancelled');
  } finally { ends.stop(); }
});

test('fix4 Nr. 2: an interrupt during the fallback replay closes B as cancelled and launches nothing', async () => {
  // Wrong variant: interruptAgent answers not_running and the replay launches the interrupted turn.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A', `${AGENT}-one-shot`);
    fake.line(SUCCESS);
    await waitUntil(() => ends.ids(missionId).includes(first), 'A answered');
    fake.exit(0);
    await waitUntil(() => !isRunning(missionId), 'the first process to leave');
    const b = reserve('B on a lost session');
    link(b, missionId);
    const spawned = children.length;
    assert.equal(await respawnWithResume(missionId, 'B on a lost session', undefined, null, undefined, undefined, { general: key(b) }), true);
    await waitUntil(() => children.length > spawned, 'the resume process');
    await waitUntil(() => generalStore.getTurn(b)!.state === 'delivered', 'B delivered');
    const resumed = children.at(-1)!;
    resumed.err('No conversation found with session ID sess-x');
    resumed.exit(1);
    assert.equal(interruptAgent(missionId).status, 'interrupted');
    await waitUntil(() => ends.ids(missionId).includes(b), 'B closed');
    assert.equal(ends.all(missionId).find((ev) => ev.generalTurnId === b)!.outcome, 'cancelled');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(children.length, spawned + 1, 'no replay launched');
  } finally { ends.stop(); }
});

test('fix3: a stop during the fresh fallback closes B (cancelled) before mission_complete', async () => {
  // Wrong variant: killAgent takes the no-process branch, publishes only mission_complete, B stays queued.
  const seen: BusEvent[] = [];
  const on = (ev: BusEvent): void => { seen.push(ev); };
  bus.on('event', on);
  try {
    const { missionId, first, fake } = await generalMission('work A', `${AGENT}-one-shot`);
    fake.line(SUCCESS);
    await waitUntil(() => seen.some((ev) => ev.kind === 'turn_complete' && ev.generalTurnId === first), 'A answered');
    fake.exit(0);
    await waitUntil(() => !isRunning(missionId), 'the first process to leave');
    const b = reserve('B on a lost session');
    link(b, missionId);
    const spawned = children.length;
    assert.equal(await respawnWithResume(missionId, 'B on a lost session', undefined, null, undefined, undefined, { general: key(b) }), true);
    await waitUntil(() => children.length > spawned, 'the resume process');
    await waitUntil(() => generalStore.getTurn(b)!.state === 'delivered', 'B delivered');
    const resumed = children.at(-1)!;
    resumed.err('No conversation found with session ID sess-x');
    resumed.exit(1);
    // The fallback now replays the context with no process registered: the person stops here.
    assert.notEqual(killAgent(missionId, { source: 'test: person stop', reason: 'user_stop' }), 'not_found');
    await waitUntil(() => seen.some((ev) => ev.kind === 'mission_complete' && ev.missionId === missionId), 'mission ended');
    const mine = seen.filter((ev) => ev.missionId === missionId);
    const endB = mine.findIndex((ev) => ev.kind === 'turn_complete' && ev.generalTurnId === b);
    const done = mine.findIndex((ev) => ev.kind === 'mission_complete');
    assert.ok(endB >= 0, 'B closed');
    assert.ok(endB < done, 'B closed before mission_complete');
    assert.equal((mine[endB] as TurnComplete).outcome, 'cancelled');
  } finally { bus.off('event', on); }
});

test('fix5 Nr. 1: an interrupt while the fresh launch is prepared cuts the new process and cancels B', async () => {
  // Wrong variant: the flag is only read before spawnTurn, the replay runs on unstopped.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A', `${AGENT}-one-shot`);
    fake.line(SUCCESS);
    await waitUntil(() => ends.ids(missionId).includes(first), 'A answered');
    fake.exit(0);
    await waitUntil(() => !isRunning(missionId), 'the first process to leave');
    const b = reserve('B on a lost session');
    link(b, missionId);
    let spawns = 0;
    let answer: string | null = null;
    // The second spawn is the fresh launch: the person interrupts in that very moment.
    onSpawn = () => { spawns++; if (spawns === 2) answer = interruptAgent(missionId).status; };
    try {
      assert.equal(await respawnWithResume(missionId, 'B on a lost session', undefined, null, undefined, undefined, { general: key(b) }), true);
      await waitUntil(() => spawns === 1, 'the resume process');
      await waitUntil(() => generalStore.getTurn(b)!.state === 'delivered', 'B delivered');
      const resumed = children.at(-1)!;
      resumed.err('No conversation found with session ID sess-x');
      resumed.exit(1);
      await waitUntil(() => spawns === 2, 'the fresh launch');
      await waitUntil(() => ends.ids(missionId).includes(b), 'B closed');
    } finally { onSpawn = null; }
    assert.equal(answer, 'interrupted');
    assert.equal(ends.all(missionId).find((ev) => ev.generalTurnId === b)!.outcome, 'cancelled');
    await waitUntil(() => !isRunning(missionId), 'the fresh process cut');
  } finally { ends.stop(); }
});

test('fix5 Nr. 3/5: a mission NOT in general_missions keeps a clean end on a cancel ack and not_running during a replay', async () => {
  // Wrong variant: the General rules leak into wake/task missions (inbox stalls, task left running).
  const seen: BusEvent[] = [];
  const on = (ev: BusEvent): void => { seen.push(ev); };
  bus.on('event', on);
  try {
    const missionId = randomUUID();
    await spawnAgent(`${AGENT}-one-shot`, 'plain work', undefined, { missionId });
    missions.push(missionId);
    const fake = children.at(-1)!;
    fake.line({ type: 'system', subtype: 'init', session_id: `sess-${missionId.slice(0, 6)}` });
    fake.line({ type: 'result', subtype: 'cancelled', is_error: false, usage: { input_tokens: 1, output_tokens: 1 } });
    await waitUntil(() => seen.some((ev) => ev.kind === 'turn_complete' && ev.missionId === missionId), 'the turn end');
    const end = seen.find((ev) => ev.kind === 'turn_complete' && ev.missionId === missionId) as TurnComplete;
    assert.equal(end.outcome, undefined, 'clean end as before');
    fake.exit(0);
    await waitUntil(() => !isRunning(missionId), 'the process to leave');
    const spawned = children.length;
    assert.equal(await respawnWithResume(missionId, 'next'), true);
    await waitUntil(() => children.length > spawned, 'the resume process');
    const resumed = children.at(-1)!;
    resumed.err('No conversation found with session ID sess-x');
    resumed.exit(1);
    assert.equal(interruptAgent(missionId).status, 'not_running');
  } finally { bus.off('event', on); }
});

// Last in the file: a rate limit sidelines the backend for the rest of the process.
test('fix4 Nr. 2: an interrupt beats a rate limit seen before the exit: A cancelled, mission ended', async () => {
  // Wrong variant: the rate-limit branch closes A as failed and leaves the mission running.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A', `${AGENT}-one-shot`);
    await waitUntil(() => generalStore.getTurn(first)!.state === 'delivered', 'A delivered');
    fake.line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    assert.equal(interruptAgent(missionId).status, 'interrupted');
    await waitUntil(() => ends.ids(missionId).includes(first), 'A closed');
    assert.equal(ends.all(missionId).find((ev) => ev.generalTurnId === first)!.outcome, 'cancelled');
    await waitUntil(() => dbApi.getMission(missionId)?.status !== 'running', 'the mission to end');
  } finally { ends.stop(); }
});

test('fix2 Nr. 2: a rate-limited exit closes A with reason process_ended', async () => {
  // Wrong variant: the generic rate-limit turn_complete takes the id of A without reason.
  const ends = turnCompletes();
  try {
    const { missionId, first, fake } = await generalMission('work A');
    await waitUntil(() => generalStore.getTurn(first)!.state === 'delivered', 'A delivered');
    fake.line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    fake.exit(1);
    await waitUntil(() => ends.ids(missionId).includes(first), 'A closed');
    const endA = ends.all(missionId).filter((ev) => ev.generalTurnId === first);
    assert.equal(endA.length, 1, 'A closed once');
    assert.equal(endA[0]!.outcome, 'failed');
    assert.equal(endA[0]!.reason, 'process_ended');
  } finally { ends.stop(); }
});
