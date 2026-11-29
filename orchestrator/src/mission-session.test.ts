/**
 * The runner's part of a session-driven backend, on a scripted driver (no
 * process, no database): turn ordering, what a failed session reports, and the
 * permission bridge's fail-closed rule.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MissionSession, permissionHost, questionHost } from './mission-session.js';
import type { NormalizedEvent, SessionDriver, TurnOutcome } from './backends/index.js';

type Script = {
  start?: () => Promise<void>;
  prompt?: (text: string) => Promise<TurnOutcome>;
};

function fakeDriver(script: Script = {}): SessionDriver & { log: string[]; closed: number } {
  const log: string[] = [];
  const driver = {
    log,
    closed: 0,
    info: null,
    async start() {
      log.push('start');
      await script.start?.();
      return { sessionId: 's', capabilities: { loadSession: false, resume: false, mcp: true, image: false }, resumed: false };
    },
    async prompt(text: string) {
      log.push(`prompt:${text}`);
      return script.prompt ? script.prompt(text) : { stopReason: 'end_turn' };
    },
    async cancel() { log.push('cancel'); },
    close() { driver.closed += 1; },
  };
  return driver as SessionDriver & { log: string[]; closed: number };
}

function deps() {
  const emitted: NormalizedEvent[] = [];
  const failures: string[] = [];
  let turns = 0;
  return {
    emitted, failures,
    get turns() { return turns; },
    d: {
      emit: (ev: NormalizedEvent) => { emitted.push(ev); },
      onTurnStart: () => { turns += 1; },
      onFailed: (m: string) => { failures.push(m); },
      requestPermission: async () => ({ allow: true }),
    },
  };
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

test('the handshake comes first, then turns one at a time in the order they were sent', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ prompt: async (t) => { if (t === 'first') await gate; return { stopReason: 'end_turn' }; } });
  const h = deps();
  const session = new MissionSession(driver, h.d);
  session.begin('first');
  session.send('second');
  session.send('third');
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:first'], 'the others wait for the running turn');
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:first', 'prompt:second', 'prompt:third']);
  assert.equal(h.turns, 3);
  assert.deepEqual(h.failures, []);
});

test('a handshake that fails reports once, and no turn is sent after it', async () => {
  const driver = fakeDriver({ start: async () => { throw new Error('the agent needs you to sign in first'); } });
  const h = deps();
  const session = new MissionSession(driver, h.d);
  session.begin('hello');
  session.send('again');
  await settle();
  assert.deepEqual(h.failures, ['the agent needs you to sign in first']);
  assert.deepEqual(driver.log, ['start']);
  assert.equal(h.turns, 0);
});

test('a turn that throws (process gone, session stuck) ends the session: nothing else is sent', async () => {
  const driver = fakeDriver({ prompt: async (t) => { if (t === 'boom') throw new Error('the agent stopped'); return { stopReason: 'end_turn' }; } });
  const h = deps();
  const session = new MissionSession(driver, h.d);
  session.begin('boom');
  session.send('after');
  await settle();
  assert.deepEqual(h.failures, ['the agent stopped']);
  assert.deepEqual(driver.log, ['start', 'prompt:boom']);
});

test('F4a: stopReason error is not a handoff (ACP rejected the prompt while alive)', async () => {
  // Wrong variant: any resolved prompt() counts as handoff — exposure would fire
  // after ACP catches session/prompt rejection and resolves { stopReason: 'error' }.
  const handed: string[] = [];
  const driver = fakeDriver({
    prompt: async () => ({ stopReason: 'error' }),
  });
  const session = new MissionSession(driver, {
    emit: () => undefined,
    onTurnStart: () => undefined,
    onPromptHandedOff: () => { handed.push('handed'); },
    onFailed: () => undefined,
    requestPermission: async () => ({ allow: true }),
  });
  session.begin('rejected');
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:rejected']);
  assert.deepEqual(handed, [], 'stopReason error must not call onPromptHandedOff');
  session.send('again');
  await settle();
  assert.deepEqual(handed, [], 'a later error turn still is not a handoff');
  assert.equal(session.hasQueuedTurn, false);
});

test('close() lets go of the driver and silences what is still queued', async () => {
  const driver = fakeDriver({ prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const h = deps();
  const session = new MissionSession(driver, h.d);
  session.begin('hang');
  await settle();
  session.close();
  session.send('late');
  await settle();
  assert.equal(driver.closed, 1);
  assert.deepEqual(h.failures, []);
});

test('cancel() reaches the driver, and never throws on a session that is gone', async () => {
  const driver = fakeDriver();
  driver.cancel = async () => { throw new Error('gone'); };
  const session = new MissionSession(driver, deps().d);
  await session.cancel();
});

test('a stop pressed while the handshake is still open reaches the driver right after the prompt (wrong: cancel to a driver with nothing running, then the turn runs to its end)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate, prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  session.begin('long');
  await settle();
  await session.cancel();
  assert.deepEqual(driver.log, ['start'], 'nothing reaches the driver before its prompt');
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:long', 'cancel']);
});

test('a stop held for a turn the guard refuses does not stop the next turn (wrong: the second message is cancelled)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate });
  const refused: string[] = [];
  const session = new MissionSession(driver, { ...deps().d, onTurnRefused: (m: string) => { refused.push(m); } });
  session.begin('first', undefined, { ask: () => { throw new Error('over budget'); } });
  await settle();
  await session.cancel();
  release();
  await settle();
  session.send('second');
  await settle();
  assert.deepEqual(refused, ['over budget']);
  assert.deepEqual(driver.log, ['start', 'prompt:second']);
});

test('reattach: a stop pressed before the driver reopened is sent once it has (wrong: the remote turn keeps running)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate });
  const session = new MissionSession(driver, deps().d);
  session.reattach(true);
  await session.cancel();
  assert.deepEqual(driver.log, ['start']);
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'cancel']);
  session.observeResult();
  session.send('next');
  await settle();
  assert.deepEqual(driver.log, ['start', 'cancel', 'prompt:next'], 'the stop is spent, the next turn runs');
});

test('reattach: a driver that ends the turn inside cancel() does not leave later turns stuck (wrong: the result goes by before the waiter is set)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate });
  const session = new MissionSession(driver, deps().d);
  driver.cancel = async () => { driver.log.push('cancel'); session.observeResult(); };
  session.reattach(true);
  await session.cancel();
  release();
  await settle();
  session.send('next');
  await settle();
  assert.deepEqual(driver.log, ['start', 'cancel', 'prompt:next']);
});

test('reattach without a running turn: a stop pressed for the message queued meanwhile stops that message (wrong: acknowledged, then the prompt runs)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate, prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  session.reattach(false);
  session.send('queued');
  await session.cancel();
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:queued', 'cancel']);
});

test('reattach: when the old turn\'s result is replayed during start, a stop for the message queued meanwhile stops that message (wrong: dropped, the message runs)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate, prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  session.reattach(true);
  await settle(); // the handshake is now blocked inside start()
  session.observeResult();
  session.send('queued');
  await session.cancel();
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:queued', 'cancel']);
});

test('reattach: a stop held for the old turn ends with that turn\'s replayed result and never cancels the message queued after it (wrong: B is cancelled)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate, prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  session.reattach(true);
  await settle();
  await session.cancel(); // meant for the old turn A
  session.observeResult(); // A's result replays while start() is pending
  session.send('B');
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:B']);
});

test('close() during reattach holds nothing: a later cancel reaches the driver path, not a latch', async () => {
  const driver = fakeDriver({ start: () => new Promise<void>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  session.reattach(true);
  session.close();
  await session.cancel();
  assert.deepEqual(driver.log.filter((l) => l === 'cancel'), ['cancel']);
});

test('a stop after the running turn\'s result but before the queued message started stops that message (wrong: cancel to an ended turn, the message runs)', async () => {
  let finishA!: () => void;
  const aDone = new Promise<TurnOutcome>((r) => { finishA = () => r({ stopReason: 'end_turn' }); });
  const driver = fakeDriver({ prompt: (t) => (t === 'A' ? aDone : new Promise<TurnOutcome>(() => undefined)) });
  const session = new MissionSession(driver, deps().d);
  session.begin('A');
  await settle();
  session.send('B');
  session.observeResult(); // A's result goes by, its prompt has not resolved yet
  await session.cancel();
  assert.deepEqual(driver.log, ['start', 'prompt:A'], 'nothing is sent to the ended turn');
  finishA();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:A', 'prompt:B', 'cancel']);
});

test('a stop while a turn runs and another waits stops the running one, not the next (wrong: held for B)', async () => {
  const driver = fakeDriver({ prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  session.begin('A');
  await settle();
  session.send('B');
  await session.cancel();
  assert.deepEqual(driver.log, ['start', 'prompt:A', 'cancel']);
});

test('a driver that emits the result inside prompt(): a stop pressed on that result stops the queued message, not the ended turn (wrong: spent on A, B runs)', async () => {
  let session!: MissionSession;
  const driver = fakeDriver({
    prompt: (t) => {
      if (t === 'A') { session.observeResult(); void session.cancel(); return Promise.resolve({ stopReason: 'end_turn' }); }
      return new Promise<TurnOutcome>(() => undefined);
    },
  });
  session = new MissionSession(driver, deps().d);
  session.begin('A');
  session.send('B');
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:A', 'prompt:B', 'cancel']);
});

test('a stop held during the handshake for A ends with A\'s result emitted inside prompt(), and never cancels the queued B (wrong: B is cancelled)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let session!: MissionSession;
  const driver = fakeDriver({
    start: () => gate,
    prompt: (t) => {
      if (t === 'A') { session.observeResult(); return Promise.resolve({ stopReason: 'end_turn' }); }
      return new Promise<TurnOutcome>(() => undefined);
    },
  });
  session = new MissionSession(driver, deps().d);
  session.begin('A');
  session.send('B');
  await settle();
  await session.cancel(); // meant for A, still in its handshake
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:A', 'prompt:B']);
});

test('a stop pressed on a result emitted inside prompt() with nothing queued is spent, even if a message is queued right after (wrong: B inherits it)', async () => {
  let session!: MissionSession;
  const driver = fakeDriver({
    prompt: (t) => {
      if (t === 'A') { session.observeResult(); void session.cancel(); session.send('B'); return Promise.resolve({ stopReason: 'end_turn' }); }
      return new Promise<TurnOutcome>(() => undefined);
    },
  });
  session = new MissionSession(driver, deps().d);
  session.begin('A');
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:A', 'prompt:B']);
});

test('a stop pressed from a refusal\'s own event, with B queued, stops B (wrong: dropped with the refused turn)', async () => {
  let session!: MissionSession;
  const driver = fakeDriver({ prompt: () => new Promise<TurnOutcome>(() => undefined) });
  session = new MissionSession(driver, { ...deps().d, onTurnRefused: () => { void session.cancel(); } });
  session.begin('A', undefined, { ask: () => { throw new Error('over budget'); } });
  session.send('B');
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:B', 'cancel']);
});

test('reattach: a stop after the replayed result with nothing queued is spent, a message sent later runs (wrong: B inherits it)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate, prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  session.reattach(true);
  await settle();
  session.observeResult(); // A's result replays while start() is pending
  await session.cancel(); // nothing queued: nothing to stop
  await settle();
  session.send('B');
  release();
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:B']);
});

test('busy: true from queue to result, also while a turn is starting with nothing queued (wrong: the interrupt route kills a starting turn)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate, prompt: () => new Promise<TurnOutcome>(() => undefined) });
  const session = new MissionSession(driver, deps().d);
  assert.equal(session.busy, false);
  session.begin('A');
  assert.equal(session.busy, true, 'queued');
  await settle();
  assert.equal(session.hasQueuedTurn, false);
  assert.equal(session.busy, true, 'starting: left the queue, prompt not out');
  release();
  await settle();
  assert.equal(session.busy, true, 'prompt out, no result yet');
  session.observeResult();
  assert.equal(session.busy, false, 'result seen, nothing queued');
  session.close();
  assert.equal(session.busy, false);
});

test('reattach without a running turn and nothing queued: a stop is spent, the next message runs (wrong: it is cancelled)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const driver = fakeDriver({ start: () => gate });
  const session = new MissionSession(driver, deps().d);
  session.reattach(false);
  await session.cancel();
  release();
  await settle();
  session.send('later');
  await settle();
  assert.deepEqual(driver.log, ['start', 'prompt:later']);
});

test('permission bridge: allow and deny map through, a card without an id gets its own', async () => {
  const seen: Array<{ tool_use_id: string; tool_name: string; mission_id: string }> = [];
  const decide = permissionHost('m1', 'agent-a', async (input) => {
    seen.push(input);
    return { behavior: input.tool_name === 'rm' ? 'deny' : 'allow' };
  });
  assert.deepEqual(await decide({ toolCallId: 'c1', tool: 'ls', title: null, input: {} }), { allow: true });
  assert.deepEqual(await decide({ toolCallId: null, tool: 'rm', title: null, input: {} }), { allow: false });
  assert.deepEqual(await decide({ toolCallId: null, tool: 'rm', title: null, input: {} }), { allow: false });
  assert.equal(seen[0]!.tool_use_id, 'c1');
  assert.equal(seen[0]!.mission_id, 'm1');
  assert.notEqual(seen[1]!.tool_use_id, seen[2]!.tool_use_id);
});

test('permission bridge: the driver\'s abort signal reaches the gate, which then retires the card at once', async () => {
  const seen: Array<{ signal?: AbortSignal; retireAtOnce?: boolean }> = [];
  const decide = permissionHost('m1', 'agent-a', async (input) => { seen.push(input); return { behavior: 'deny' }; });
  const stop = new AbortController();
  await decide({ toolCallId: 'c1', tool: 'Bash', title: null, input: {} }, { signal: stop.signal });
  await decide({ toolCallId: 'c2', tool: 'Bash', title: null, input: {} });
  assert.equal(seen[0]!.signal, stop.signal);
  assert.equal(seen[0]!.retireAtOnce, true);
  assert.equal('signal' in seen[1]!, false, 'no signal, the card keeps its usual life');
  assert.equal('retireAtOnce' in seen[1]!, false);
});

test('permission bridge: a scope travels only when the request offered it, and only with an allow', async () => {
  const offered: Array<readonly string[] | undefined> = [];
  const answer = (scope: 'session' | 'always' | undefined, behavior: 'allow' | 'deny' = 'allow') =>
    permissionHost('m1', 'agent-a', async (input) => {
      offered.push(input.scopes);
      return behavior === 'allow' ? { behavior, ...(scope ? { scope } : {}) } : { behavior };
    });
  const base = { toolCallId: 'c', tool: 'ls', title: null, input: {} };
  assert.deepEqual(await answer('session')({ ...base, scopes: ['session', 'always'] }), { allow: true, scope: 'session' });
  assert.deepEqual(offered[0], ['session', 'always']);
  // Not offered: the scope is dropped, the allow stays a plain "once".
  assert.deepEqual(await answer('always')({ ...base, scopes: ['session'] }), { allow: true });
  assert.deepEqual(await answer('always')(base), { allow: true });
  assert.deepEqual(await answer(undefined, 'deny')({ ...base, scopes: ['session', 'always'] }), { allow: false });
});

test('permission bridge: a card that cannot be raised is a refusal, never an allowance', async () => {
  const decide = permissionHost('m1', 'agent-a', async () => { throw new Error('db down'); });
  assert.deepEqual(await decide({ toolCallId: 'c', tool: 'ls', title: null, input: {} }), { allow: false });
});

test('steer: a driver without it is not_sent, one that throws is unknown (never an exception), one that takes it is sent', async () => {
  // Wrong variant (P13 S2a-fix1 Nr. 4): a throw after the send began collapses to the same answer as "nothing sent".
  const plain = new MissionSession(fakeDriver(), deps().d);
  assert.equal(plain.canSteer, false);
  assert.equal(await plain.steer('go left'), 'not_sent');

  const sent: string[] = [];
  const steerable = new MissionSession({ ...fakeDriver(), steer: async (text: string) => { sent.push(text); return true; } }, deps().d);
  assert.equal(steerable.canSteer, true);
  assert.equal(await steerable.steer('go left'), 'sent');
  assert.deepEqual(sent, ['go left']);

  const nothing = new MissionSession({ ...fakeDriver(), steer: async () => false }, deps().d);
  assert.equal(await nothing.steer('go left'), 'not_sent');

  const failing = new MissionSession({ ...fakeDriver(), steer: async () => { throw new Error('gateway down'); } }, deps().d);
  assert.equal(await failing.steer('go left'), 'unknown');
});

test('question bridge: the card is the `question` form, its answers come back per question, labels and text apart', async () => {
  const seen: Array<{ tool_name: string; input: unknown; tool_use_id: string; signal?: AbortSignal; retireAtOnce?: boolean }> = [];
  const ask = questionHost('m1', 'agent-a', async (input) => {
    seen.push(input);
    return {
      behavior: 'allow',
      updatedInput: { answers: { 'Which mode?': { choice: 'Plan', text: 'but keep it short' }, 'Name it?': 'atlas' } },
    };
  });
  const stop = new AbortController();
  const outcome = await ask({
    id: 'call_1',
    questions: [
      { question: 'Which mode?', header: 'Mode', options: [{ label: 'Agent' }, { label: 'Plan', description: 'plan first' }] },
      { question: 'Name it?', placeholder: 'a name' },
    ],
  }, { signal: stop.signal });
  assert.deepEqual(outcome, {
    answered: true,
    answers: { 'Which mode?': { picked: ['Plan'], text: 'but keep it short' }, 'Name it?': { picked: [], text: 'atlas' } },
  });
  assert.equal(seen[0]!.tool_name, 'ask_user');
  assert.equal(seen[0]!.tool_use_id, 'call_1');
  assert.equal(seen[0]!.signal, stop.signal);
  assert.equal(seen[0]!.retireAtOnce, true);
  assert.deepEqual(seen[0]!.input, {
    questions: [
      { question: 'Which mode?', header: 'Mode', options: [{ label: 'Agent' }, { label: 'Plan', description: 'plan first' }] },
      { question: 'Name it?', placeholder: 'a name' },
    ],
  });
});

test('question bridge: a refusal carries its reason to the agent, a card that cannot be shown never reaches the gate', async () => {
  let calls = 0;
  const refuse = questionHost('m1', 'agent-a', async () => { calls += 1; return { behavior: 'deny', message: 'This mission runs unattended: decide yourself.' }; });
  assert.deepEqual(await refuse({ id: null, questions: [{ question: 'Go?' }] }), { answered: false, reason: 'This mission runs unattended: decide yourself.' });
  const bad = await refuse({ id: null, questions: [{ question: 'Pick', options: [{ label: 'A' }, { label: 'A' }] }] });
  assert.equal(bad.answered, false);
  assert.match(!bad.answered ? bad.reason : '', /cannot be shown: question 1, option 2: the same label/);
  assert.equal(calls, 1);
  const broken = questionHost('m1', 'agent-a', async () => { throw new Error('db down'); });
  assert.deepEqual(await broken({ id: null, questions: [{ question: 'Go?' }] }), { answered: false, reason: 'the question could not be asked' });
});
