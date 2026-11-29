/**
 * The runner on a backend with no process (`RemoteDialect`), end to end:
 * `spawnAgent` → `Backend.openRemoteSession` → the in-memory driver of the
 * `examples/plugin-remote-backend` template. Nothing is spawned, nothing goes
 * on the network.
 *
 * What is protected: a remote mission is a mission like the others — its turns
 * end (`turn_complete`, the mission stays running), the stop button, the
 * reaper and the kill API end it, and the session's own end (`host.end`) gives
 * the status a process exit would have given.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { getHost } = await import('./host/index.js');
const {
  spawnAgent, upsertAgent, sendToAgent, respawnWithResume, killAgent, interruptAgent, isRunning, getTurnState, reapStaleMissions,
} = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { missionLastTurnFailed } = await import('./task-close-evidence.js');
const { bus } = await import('./bus.js');
const { recheckCredentials, registerDialect, registerProfile } = await import('./backends/registry.js');
const { invalidateSettingsCache } = await import('./settings.js');
const { memoryDialect } = await import('../tests/helpers/example-dialects.js') as {
  memoryDialect: import('./backends/types.js').RemoteDialect;
};
type EventRow = ReturnType<typeof dbApi.listEvents>[number];
type BusEvent = Parameters<typeof bus.publish>[0];

const AGENT = 'remote-runner-temoin';
const OWNER = 'remote-runner-test';

invalidateSettingsCache();
const disposers = [registerDialect(OWNER, 'memory-remote', memoryDialect)];
/** One profile per behaviour of the fictitious agent (cf. `memory-dialect.js`). */
function profile(id: string, env: Record<string, string> = {}): string {
  disposers.push(registerProfile(OWNER, {
    id, dialect: 'memory-remote', label: id, defaultModel: null, models: [], env,
  }));
  return id;
}
/* A driver that, like many real ones, reports the connection we cut as a
   failure of its own. */
disposers.push(registerDialect(OWNER, 'memory-remote-noisy', {
  ...memoryDialect,
  id: 'memory-remote-noisy',
  openSession: (args) => {
    const inner = memoryDialect.openSession(args);
    return {
      get info() { return inner.info; },
      start: () => inner.start(),
      prompt: (text, images) => inner.prompt(text, images),
      cancel: () => inner.cancel(),
      close: () => {
        args.host.end({ reason: 'failed', message: 'connection reset by the runner' });
        inner.close();
      },
    };
  },
}));
disposers.push(registerProfile(OWNER, {
  id: 'memory-remote-noisy', dialect: 'memory-remote-noisy', label: 'noisy', defaultModel: null, models: [], env: {},
}));
const PLAIN = profile('memory-remote-probe');
const SLOW = profile('memory-remote-slow', { MEMORY_AGENT_DELAY_MS: '60000' });
const MID = profile('memory-remote-mid', { MEMORY_AGENT_DELAY_MS: '400' });
const REFUSES = profile('memory-remote-refuses', { MEMORY_AGENT_FAIL: 'start' });
const DROPS_TURN = profile('memory-remote-drops', { MEMORY_AGENT_FAIL: 'prompt' });
const ENDS = profile('memory-remote-ends', { MEMORY_AGENT_END_AFTER: '1' });
const ENDS_FAILED = profile('memory-remote-ends-failed', { MEMORY_AGENT_END_AFTER: '1', MEMORY_AGENT_END: 'failed' });
const ENDS_CANCELLED = profile('memory-remote-ends-cancelled', { MEMORY_AGENT_END_AFTER: '1', MEMORY_AGENT_END: 'cancelled' });

upsertAgent({
  name: AGENT,
  system_prompt: 'You are a witness.',
  config: { backend: PLAIN, cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

// Nothing may be spawned for a remote backend: any call is a failure.
const host = getHost();
const originalSpawn = host.spawn;
let spawned = 0;
host.spawn = ((..._args: unknown[]) => {
  spawned += 1;
  throw new Error('a remote backend must not spawn a process');
}) as typeof host.spawn;

const published: BusEvent[] = [];
const onBus = (ev: BusEvent): void => { published.push(ev); };
bus.on('event', onBus);

after(() => {
  host.spawn = originalSpawn;
  bus.off('event', onBus);
  for (const dispose of disposers.reverse()) dispose();
});

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for: ${what}`);
    await tick(10);
  }
}

type Persisted = { type: string; payload: Record<string, unknown> };
const events = (missionId: string): Persisted[] => dbApi.listEvents(missionId)
  .map((e: EventRow) => ({ type: e.type, payload: JSON.parse(e.payload) as Record<string, unknown> }));
const results = (missionId: string): Persisted[] => events(missionId).filter((e) => e.type === 'result');
const status = (missionId: string): string | undefined => dbApi.getMission(missionId)?.status;
const ended = (missionId: string): boolean => status(missionId) !== 'running';
const turnCompletes = (missionId: string): number => published
  .filter((ev) => ev.kind === 'turn_complete' && ev.missionId === missionId).length;

function spawnOn(backend: string, message: string, channel?: string): Promise<string> {
  return spawnAgent(AGENT, message, channel ? { channel } : undefined, { explicitResume: null, backendOverride: backend });
}

test('a turn runs with no process: init, reply and result join the persisted stream', async () => {
  const missionId = await spawnOn(PLAIN, 'hello');
  await until(() => results(missionId).length === 1, 'the first result');

  assert.equal(spawned, 0, 'nothing spawned');
  const init = events(missionId).find((e) => e.type === 'system');
  assert.equal(init!.payload.subtype, 'init');
  // The init announces the profile, never the dialect.
  assert.equal(init!.payload.backend, PLAIN);
  const sessionId = dbApi.getMission(missionId)!.session_id;
  assert.match(sessionId ?? '', /^memory-/, 'extractSessionId ran on the init event');
  assert.match(JSON.stringify(events(missionId).filter((e) => e.type === 'assistant')), /Echo: /);

  // End of turn, not end of mission.
  await until(() => turnCompletes(missionId) === 1, 'turn_complete');
  assert.equal(getTurnState(missionId)!.turnActive, false);
  assert.equal(status(missionId), 'running');
  assert.ok(isRunning(missionId));

  // The reaper sees a live session, not an orphan.
  reapStaleMissions();
  await tick();
  assert.equal(status(missionId), 'running');
  assert.ok(isRunning(missionId));

  // A follow-up turn goes through the same session.
  assert.equal(await sendToAgent(missionId, 'again'), 'delivered');
  await until(() => results(missionId).length === 2, 'the second result');
  assert.equal(dbApi.getMission(missionId)!.session_id, sessionId);

  assert.equal(killAgent(missionId, { source: 'test' }), 'killed');
  await until(() => ended(missionId), 'the kill');
  assert.equal(status(missionId), 'terminated');
  assert.equal(dbApi.getMission(missionId)!.interrupted_reason, 'killed');
  assert.equal(isRunning(missionId), false);
  assert.equal(spawned, 0);
});

test('the stop button cancels the remote turn and keeps the conversation', async () => {
  const missionId = await spawnOn(SLOW, 'take your time');
  await until(() => getTurnState(missionId)?.turnActive === true
    && events(missionId).some((e) => e.type === 'system'), 'the turn in flight');

  const outcome = interruptAgent(missionId);
  assert.equal(outcome.status, 'interrupted');
  await until(() => results(missionId).length === 1, 'the cancelled result');
  assert.equal(results(missionId)[0]!.payload.subtype, 'cancelled');
  assert.equal(status(missionId), 'running');
  assert.ok(isRunning(missionId));
  killAgent(missionId, { source: 'test' });
  await until(() => ended(missionId), 'the kill');
});

test('a stop pressed as a turn completes, with the next message queued, stops that message and keeps the conversation (wrong: SIGTERM drops it, or the stop hits the ended turn)', async () => {
  const missionId = await spawnOn(MID, 'first');
  await until(() => getTurnState(missionId)?.turnActive === true
    && events(missionId).some((e) => e.type === 'system'), 'the turn in flight');
  assert.equal(await sendToAgent(missionId, 'second'), 'delivered');
  let outcome: ReturnType<typeof interruptAgent> | undefined;
  // Stop from inside the first turn's `turn_complete`: turnActive is already false, the second message still queued.
  const onDone = (ev: BusEvent): void => {
    if (outcome === undefined && ev.kind === 'turn_complete' && ev.missionId === missionId) outcome = interruptAgent(missionId);
  };
  bus.on('event', onDone);
  try {
    await until(() => results(missionId).length === 2 || ended(missionId), 'the second result');
  } finally {
    bus.off('event', onDone);
  }
  assert.equal(outcome?.status, 'interrupted');
  assert.equal(status(missionId), 'running', 'the session survives the stop');
  assert.ok(isRunning(missionId));
  assert.notEqual(results(missionId)[0]!.payload.subtype, 'cancelled', 'the first turn ended by itself');
  assert.equal(results(missionId)[1]!.payload.subtype, 'cancelled', 'the stop reached the queued message');
  killAgent(missionId, { source: 'test' });
  await until(() => ended(missionId), 'the kill');
});

test('a session that cannot open fails the mission, with the reason in the thread', async () => {
  const missionId = await spawnOn(REFUSES, 'hello');
  await until(() => ended(missionId), 'the failure');
  assert.equal(status(missionId), 'failed');
  const error = results(missionId).find((e) => e.payload.is_error === true);
  assert.match(String(error?.payload.error), /refused the API key/);
  assert.equal(isRunning(missionId), false);
});

test('an allowance withdrawn while the credentials are resolved opens no session', async () => {
  const { BackgroundCallWithdrawnError } = await import('./background-model-calls.js');
  let opened = 0;
  let asked = 0;
  let allowed = true;
  let withdraw = false;
  disposers.push(registerDialect(OWNER, 'memory-remote-guarded', {
    ...memoryDialect, id: 'memory-remote-guarded',
    openSession: (args) => { opened += 1; return memoryDialect.openSession(args); },
  }));
  disposers.push(registerProfile(OWNER, {
    id: 'memory-remote-guarded', dialect: 'memory-remote-guarded', label: 'guarded', defaultModel: null, models: [],
    env: async () => { if (withdraw) allowed = false; return {}; },
  }));
  await recheckCredentials();
  const launch = () => spawnAgent(AGENT, 'hello', undefined, {
    explicitResume: null, backendOverride: 'memory-remote-guarded',
    beforeLaunch: (opts) => {
      if (!allowed) throw new BackgroundCallWithdrawnError('withdrawn');
      if (!opts?.checkOnly) asked += 1;
    },
  });
  const control = await launch();
  await until(() => results(control).length === 1, 'the control turn');
  assert.deepEqual([opened, asked], [1, 1], 'control: one session, counted once');
  killAgent(control, { source: 'test' });
  await until(() => ended(control), 'the kill');

  withdraw = true;
  const missionId = await launch();
  await until(() => ended(missionId) || results(missionId).length > 0, 'the refusal');
  assert.equal(opened, 1, 'no session was opened');
  await until(() => ended(missionId), 'the end of the mission');
  assert.match(String(results(missionId).at(-1)?.payload.error), /withdrawn/);

  // A stored conversation is reopened without the question, and stays usable.
  allowed = true;
  assert.equal(await respawnWithResume(control, 'Is it done?', undefined, undefined, undefined, undefined, {
    beforeLaunch: () => { if (!allowed) throw new BackgroundCallWithdrawnError('withdrawn'); },
  }), true);
  await until(() => ended(control) || getTurnState(control)?.turnActive === false, 'the refusal of the resumed turn');
  assert.equal(status(control), 'running');
  assert.equal(results(control).at(-1)?.payload.timon_not_sent, true);
  assert.equal(await sendToAgent(control, 'a person writes'), 'delivered');
  await until(() => results(control).length === 3, 'the answer');
  killAgent(control, { source: 'test' });
  await until(() => ended(control), 'the second kill');
});

test('a background question never waits behind a message already queued', async () => {
  const missionId = await spawnOn(SLOW, 'take your time');
  await until(() => events(missionId).some((e) => e.type === 'system'), 'the turn in flight');
  let asked = 0;
  const question = () => sendToAgent(missionId, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch: (opts) => { if (!opts?.checkOnly) asked += 1; } });
  assert.equal(await sendToAgent(missionId, 'a follow-up'), 'delivered');
  // Its allowance could be withdrawn while it waits: the end of the follow-up asks again.
  assert.equal(await question(), 'turn_in_flight');
  assert.equal(asked, 0);
  killAgent(missionId, { source: 'test' });
  await until(() => ended(missionId), 'the kill');

  const idle = await spawnOn(PLAIN, 'hello');
  await until(() => results(idle).length === 1 && turnCompletes(idle) === 1, 'the first turn');
  assert.equal(await sendToAgent(idle, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch: (opts) => { if (!opts?.checkOnly) asked += 1; } }), 'delivered');
  assert.equal(asked, 1, 'control: with nothing queued the question is asked and sent');
  await until(() => results(idle).length === 2, 'its answer');
  // Right on the result, before the prompt of that turn has returned.
  let onResult: Promise<string> | undefined;
  const onEvent = (ev: BusEvent): void => {
    if (ev.kind === 'turn_complete' && ev.missionId === idle) {
      onResult ??= sendToAgent(idle, 'And now?', undefined, undefined, undefined, undefined, { beforeLaunch: (opts) => { if (!opts?.checkOnly) asked += 1; } });
    }
  };
  bus.on('event', onEvent);
  assert.equal(await sendToAgent(idle, 'one more'), 'delivered');
  await until(() => onResult !== undefined, 'the question asked on the result');
  bus.off('event', onEvent);
  assert.equal(await onResult, 'delivered', 'control: the turn that just ended is not a queued one');
  killAgent(idle, { source: 'test' });
  await until(() => ended(idle), 'the kill');
});

test('an allowance withdrawn while the session opens sends no first prompt', async () => {
  const { BackgroundCallWithdrawnError } = await import('./background-model-calls.js');
  let allowed = true;
  let withdraw = false;
  const prompts: string[] = [];
  disposers.push(registerDialect(OWNER, 'memory-remote-opening', {
    ...memoryDialect, id: 'memory-remote-opening',
    openSession: (args) => {
      const inner = memoryDialect.openSession(args);
      return {
        get info() { return inner.info; },
        start: async () => { const info = await inner.start(); if (withdraw) allowed = false; return info; },
        prompt: (text, images) => { prompts.push(text); return inner.prompt(text, images); },
        cancel: () => inner.cancel(),
        close: () => inner.close(),
      };
    },
  }));
  disposers.push(registerProfile(OWNER, {
    id: 'memory-remote-opening', dialect: 'memory-remote-opening', label: 'opening', defaultModel: null, models: [], env: {},
  }));
  const beforeLaunch = (): void => { if (!allowed) throw new BackgroundCallWithdrawnError('withdrawn'); };
  const launch = () => spawnAgent(AGENT, 'hello', undefined, {
    explicitResume: null, backendOverride: 'memory-remote-opening', beforeLaunch,
  });
  const control = await launch();
  await until(() => results(control).length === 1, 'the control turn');
  assert.equal(prompts.length, 1, 'control: the first prompt is sent');
  killAgent(control, { source: 'test' });
  await until(() => ended(control), 'the kill');

  withdraw = true;
  const fresh = await launch();
  await until(() => ended(fresh) || results(fresh).length > 0, 'the refusal');
  assert.equal(prompts.length, 1, 'no prompt was sent');
  await until(() => ended(fresh), 'the end of the mission');
  assert.match(String(results(fresh).at(-1)?.payload.error), /withdrawn/);

  // A conversation being reopened is not lost: it stays up, between two turns.
  allowed = true;
  const resumed = control;
  assert.equal(await respawnWithResume(resumed, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch }), true);
  await until(() => prompts.length > 1 || getTurnState(resumed)?.turnActive === false, 'the refusal of the resumed turn');
  assert.equal(prompts.length, 1, 'no prompt was sent');
  assert.equal(status(resumed), 'running');
  // Whoever waits for the turn reads its end from the thread, even after a restart.
  assert.equal(dbApi.missionTurnEnded(resumed), true);
  assert.match(String(results(resumed).at(-1)?.payload.error), /withdrawn/);
  assert.equal(missionLastTurnFailed(resumed), false, 'the work before the question did not fail');
  assert.equal(await sendToAgent(resumed, 'a person writes'), 'delivered');
  await until(() => results(resumed).length === 3, 'the answer');
  assert.deepEqual(prompts.slice(1), ['a person writes']);
  killAgent(resumed, { source: 'test' });
  await until(() => ended(resumed), 'the kill');
});

test('a background turn that waited behind another is asked again right before it is sent', async () => {
  const { BackgroundCallWithdrawnError } = await import('./background-model-calls.js');
  const missionId = await spawnOn(PLAIN, 'hello');
  await until(() => results(missionId).length === 1 && turnCompletes(missionId) === 1, 'the first turn');
  let allowed = true;
  const beforeLaunch = (): void => { if (!allowed) throw new BackgroundCallWithdrawnError('withdrawn'); };
  const question = () => sendToAgent(missionId, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch });
  const echoes = () => JSON.stringify(events(missionId).filter((e) => e.type === 'assistant'));

  // The running turn is no waiting one, so the question queues behind it.
  assert.equal(await sendToAgent(missionId, 'a follow-up'), 'delivered');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(await question(), 'delivered');
  allowed = false;
  await until(() => results(missionId).length >= 2, 'the follow-up');
  await tick(100);
  assert.ok(!echoes().includes('Is it done?'), 'the question was not sent');
  assert.equal(getTurnState(missionId)?.turnActive, false);
  assert.equal(results(missionId).at(-1)?.payload.timon_not_sent, true, 'the thread says it was not sent');
  assert.equal(missionLastTurnFailed(missionId), false);

  // The session took no harm, and a message behind a refused question still goes.
  const late = (opts?: { checkOnly?: boolean }): void => { if (opts?.checkOnly) throw new BackgroundCallWithdrawnError('withdrawn'); };
  const asked = sendToAgent(missionId, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch: late });
  const written = sendToAgent(missionId, 'another one');
  assert.deepEqual(await Promise.all([asked, written]), ['delivered', 'delivered']);
  await until(() => echoes().includes('another one'), 'the message behind it');
  await until(() => getTurnState(missionId)?.turnActive === false, 'its end');
  assert.ok(!echoes().includes('Is it done?'), 'the refused question was not sent');
  assert.equal(results(missionId).filter((r) => r.payload.timon_not_sent === true).length, 1,
    'no end is written behind a message already waiting: it would read as the end of that one');
  assert.equal(status(missionId), 'running');
  allowed = true;
  assert.equal(await question(), 'delivered');
  await until(() => echoes().includes('Is it done?'), 'control: an allowed question is sent');
  killAgent(missionId, { source: 'test' });
  await until(() => ended(missionId), 'the kill');
});

test('a question first in the queue keeps its guard when a message is sent before its turn starts', { timeout: 30_000 }, async () => {
  const { BackgroundCallWithdrawnError } = await import('./background-model-calls.js');
  const { turnRetryPending } = await import('./agent.js');
  process.env.TIMON_TURN_RETRIES = '1';
  process.env.TIMON_TURN_RETRY_BASE_MS = '20';
  invalidateSettingsCache();
  let hold: Promise<void> | null = null;
  let release = (): void => {};
  let drops = 'Is it done?';
  let holdOnly = '';
  const prompts: string[] = [];
  disposers.push(registerDialect(OWNER, 'memory-remote-late', {
    ...memoryDialect, id: 'memory-remote-late',
    openSession: (args) => {
      const inner = memoryDialect.openSession({
        ...args,
        host: {
          ...args.host,
          emit: (ev) => args.host.emit(ev.type === 'result' && (drops === '*' || prompts.at(-1) === drops)
            ? { ...ev, payload: { type: 'result', subtype: 'success', is_error: true, result: 'API Error: Connection error.', duration_ms: 60_000, num_turns: 1 } }
            : ev),
        },
      });
      return {
        get info() { return inner.info; },
        start: () => inner.start(),
        // The result is out before the prompt settles.
        prompt: async (text, images) => {
          prompts.push(text);
          const outcome = await inner.prompt(text, images);
          if (hold && (!holdOnly || text === holdOnly)) await hold;
          return outcome;
        },
        cancel: () => inner.cancel(),
        close: () => inner.close(),
      };
    },
  }));
  disposers.push(registerProfile(OWNER, {
    id: 'memory-remote-late', dialect: 'memory-remote-late', label: 'late', defaultModel: null, models: [], env: { MEMORY_AGENT_DELAY_MS: '100' },
  }));
  await recheckCredentials();
  try {
    const missionId = await spawnOn('memory-remote-late', 'hello', 'routine');
    await until(() => results(missionId).length === 1, 'the first turn');
    let allowed = true;
    const beforeLaunch = (): void => { if (!allowed) throw new BackgroundCallWithdrawnError('withdrawn'); };
    hold = new Promise<void>((resolve) => { release = resolve; });
    assert.equal(await sendToAgent(missionId, 'a follow-up'), 'delivered');
    await until(() => prompts.includes('a follow-up'), 'the running turn');
    assert.equal(await sendToAgent(missionId, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch }), 'delivered');
    await until(() => getTurnState(missionId)?.turnActive === false, 'its result');
    assert.equal(await sendToAgent(missionId, 'one more'), 'delivered');
    hold = null;
    release();
    await until(() => turnRetryPending(missionId), 'control: the question is to be replayed');
    allowed = false;
    await until(() => prompts.includes('one more') && !turnRetryPending(missionId), 'the end of the replay');
    await tick(200);
    assert.equal(prompts.filter((p) => p.includes('automatic retry')).length, 0, 'the replay was not sent');
    killAgent(missionId, { source: 'test' });
    await until(() => ended(missionId), 'the kill');

    // A refused question gives up no replay but its own.
    process.env.TIMON_TURN_RETRY_BASE_MS = '1000';
    invalidateSettingsCache();
    drops = 'some work';
    allowed = true;
    const work = await spawnOn('memory-remote-late', 'hello', 'routine');
    await until(() => results(work).length === 1, 'the first turn');
    hold = new Promise<void>((resolve) => { release = resolve; });
    assert.equal(await sendToAgent(work, 'some work'), 'delivered');
    await until(() => prompts.includes('some work'), 'the work turn');
    assert.equal(await sendToAgent(work, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch }), 'delivered');
    await until(() => turnRetryPending(work), 'control: the work is to be replayed');
    allowed = false;
    hold = null;
    release();
    await tick(100);
    assert.equal(turnRetryPending(work), true, 'the work is still to be replayed');
    assert.equal(events(work).filter((e) => e.type === 'turn_retry_abandoned').length, 0);
    killAgent(work, { source: 'test' });
    await until(() => ended(work), 'the last kill');

    // Two replays in one queue: the refused one takes only itself along.
    process.env.TIMON_TURN_RETRY_BASE_MS = '20';
    process.env.TIMON_TURN_RETRIES = '3';
    invalidateSettingsCache();
    drops = 'Is it done?';
    allowed = true;
    const both = await spawnOn('memory-remote-late', 'hello', 'routine');
    await until(() => results(both).length === 1, 'the first turn');
    const before = prompts.length;
    holdOnly = 'person';
    hold = new Promise<void>((resolve) => { release = resolve; });
    drops = '*';
    assert.equal(await sendToAgent(both, 'Is it done?', undefined, undefined, undefined, undefined, { beforeLaunch }), 'delivered');
    assert.equal(await sendToAgent(both, 'person'), 'delivered');
    await until(() => prompts.slice(before).includes('person'), 'the follow-up');
    await until(() => events(both).filter((e) => e.type === 'user'
      && (e.payload.origin as { turn_retry?: unknown } | undefined)?.turn_retry !== undefined).length >= 2, 'both replays in the queue');
    await tick(150);
    allowed = false;
    hold = null;
    release();
    await until(() => prompts.slice(before).some((p) => p.includes('automatic retry')), 'the replay of the follow-up');
    assert.equal(events(both).filter((e) => e.type === 'turn_retry_abandoned').length, 0);
    killAgent(both, { source: 'test' });
    await until(() => ended(both), 'the very last kill');
  } finally {
    delete process.env.TIMON_TURN_RETRIES;
    delete process.env.TIMON_TURN_RETRY_BASE_MS;
    invalidateSettingsCache();
  }
});

test('a dropped turn fails the mission like a session that died', async () => {
  const missionId = await spawnOn(DROPS_TURN, 'hello');
  await until(() => ended(missionId), 'the failure');
  assert.equal(status(missionId), 'failed');
  assert.match(String(results(missionId).at(-1)?.payload.error), /dropped the turn/);
});

test('the agent ending its session cleanly completes the mission', async () => {
  const missionId = await spawnOn(ENDS, 'one and done');
  await until(() => ended(missionId), 'the session end');
  assert.equal(status(missionId), 'completed');
  assert.equal(dbApi.getMission(missionId)!.interrupted_reason, null);
  assert.equal(results(missionId).length, 1);
});

test('the agent ending its session in error fails the mission, with its words', async () => {
  const missionId = await spawnOn(ENDS_FAILED, 'one and done');
  await until(() => ended(missionId), 'the session end');
  assert.equal(status(missionId), 'failed');
  assert.match(String(results(missionId).at(-1)?.payload.error), /for maintenance/);
});

test('the agent cancelling its session is a deliberate stop, not a failure', async () => {
  const missionId = await spawnOn(ENDS_CANCELLED, 'one and done');
  await until(() => ended(missionId), 'the session end');
  assert.equal(status(missionId), 'terminated');
  // `stopped`: a human gesture, not replayed like a reaper kill.
  assert.equal(dbApi.getMission(missionId)!.interrupted_reason, 'stopped');
});

test('an autonomous remote mission idle past the delay is reaped as a process would be', async () => {
  const missionId = await spawnOn(PLAIN, 'hello', 'dispatcher');
  await until(() => results(missionId).length === 1, 'the result');
  const previous = process.env.TIMON_REAP_IDLE_MS;
  process.env.TIMON_REAP_IDLE_MS = '1';
  invalidateSettingsCache();
  try {
    await tick(10);
    reapStaleMissions();
    await until(() => ended(missionId), 'the reap');
  } finally {
    if (previous === undefined) delete process.env.TIMON_REAP_IDLE_MS;
    else process.env.TIMON_REAP_IDLE_MS = previous;
    invalidateSettingsCache();
  }
  assert.equal(status(missionId), 'terminated');
  assert.equal(dbApi.getMission(missionId)!.interrupted_reason, 'killed');
  assert.equal(spawned, 0);
});

test('a stop of ours is not reported as the agent failing, whatever the driver says while closing', async () => {
  const missionId = await spawnOn('memory-remote-noisy', 'hello');
  await until(() => results(missionId).length === 1, 'the result');
  killAgent(missionId, { source: 'test' });
  await until(() => ended(missionId), 'the kill');
  assert.equal(status(missionId), 'terminated');
  assert.equal(results(missionId).some((e) => e.payload.is_error === true), false, 'no error in the thread');
});
