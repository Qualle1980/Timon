import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  GENERAL_TURN_GAP_MS, GeneralVoiceCore, VerbatimReader, isRetryableStatus, parseBrief, retryDelay, speechChunks, speechText,
  type DeliverResult, type DeviceVoice, type VoiceStore, type VoiceUtterance,
} from './general-voice';

/** A daemon that dedups by idempotency key, as `submit` does (design 2.2). */
function fakeDaemon() {
  const turns = new Map<string, string>();
  const calls: VoiceUtterance[] = [];
  /** Per call: what the network does with it. */
  const script: Array<'ok' | 'lost' | 'down'> = [];
  return {
    turns,
    calls,
    script,
    deliver: async (u: VoiceUtterance): Promise<DeliverResult> => {
      calls.push(u);
      const fate = script.shift() ?? 'ok';
      if (fate === 'down') return 'retry';
      if (!turns.has(u.key)) turns.set(u.key, u.text);
      // Accepted, but the answer never reached the client.
      return fate === 'lost' ? 'retry' : 'ack';
    },
  };
}

function memoryStore(): VoiceStore & { value: string | null } {
  return {
    value: null,
    read() { return this.value; },
    write(value) { this.value = value; },
  };
}

function rig(opts: { store?: VoiceStore; daemon?: ReturnType<typeof fakeDaemon> } = {}) {
  let now = 1_000_000;
  let seq = 0;
  const daemon = opts.daemon ?? fakeDaemon();
  const shown: VoiceUtterance[] = [];
  const core = new GeneralVoiceCore({
    deliver: daemon.deliver,
    onUtterance: (u) => shown.push(u),
    store: opts.store,
    clock: () => now,
    newKey: () => `voice-${++seq}`,
  });
  return {
    core,
    daemon,
    shown,
    advance(ms: number) { now += ms; },
    /** Lets the clock run in ticks, as the hook's interval does. */
    async wait(ms: number) {
      for (let left = ms; left > 0; left -= 300) {
        now += Math.min(300, left);
        core.tick();
        await settle();
      }
    },
  };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A session event as the data channel carries it. */
const heard = (delta: string, at: number) => JSON.stringify({ type: 'session.input_transcript.delta', delta, start_ms: at, end_ms: at + 200 });

test('(27) one utterance in three fragments is one submit', async () => {
  const r = rig();
  assert.equal(r.core.message(JSON.stringify({ type: 'session.started' })), 'started');
  r.core.message(heard('Plan the ', 0));
  r.advance(300);
  r.core.message(heard('login page ', 300));
  r.advance(300);
  r.core.message(heard('for the app.', 600));
  assert.equal(r.core.hearing, 'Plan the login page for the app.');
  assert.equal(r.daemon.calls.length, 0, 'nothing goes out while the person still speaks');
  await r.wait(GENERAL_TURN_GAP_MS + 300);
  assert.deepEqual(r.daemon.calls.map((c) => c.text), ['Plan the login page for the app.']);
  assert.equal(r.shown.length, 1);
  assert.equal(r.shown[0]!.key, r.daemon.calls[0]!.key);
  assert.equal(r.daemon.turns.size, 1);
  assert.equal(r.core.pending, 0);
});

test('(28) a 1 s pause stays one utterance, a 2 s pause makes two', async () => {
  const one = rig();
  one.core.message(heard('Change step two', 0));
  await one.wait(1000);
  one.core.message(heard(' to use the new API.', 1000));
  await one.wait(GENERAL_TURN_GAP_MS + 300);
  assert.deepEqual(one.daemon.calls.map((c) => c.text), ['Change step two to use the new API.']);

  const two = rig();
  two.core.message(heard('Change step two.', 0));
  await two.wait(2000);
  two.core.message(heard('And show me the plan.', 2000));
  await two.wait(GENERAL_TURN_GAP_MS + 300);
  assert.deepEqual(two.daemon.calls.map((c) => c.text), ['Change step two.', 'And show me the plan.']);
  assert.notEqual(two.daemon.calls[0]!.key, two.daemon.calls[1]!.key);
});

test('(29) a drop and a reconnect before sending: one submit with the same id', async () => {
  const store = memoryStore();
  const daemon = fakeDaemon();
  const before = rig({ store, daemon });
  before.core.message(heard('Research the payment ', 0));
  before.core.message(heard('providers', 200));
  const saved = JSON.parse(store.value!) as { open: { key: string } };
  assert.equal(saved.open.key, 'voice-1', 'the id is born with the first fragment and kept');
  assert.equal(daemon.calls.length, 0);

  // The page is gone (tab killed, reload) before the utterance was sent: a new adapter on the same storage.
  const after = rig({ store, daemon });
  after.core.restore();
  await settle();
  assert.deepEqual(daemon.calls.map((c) => [c.key, c.text]), [['voice-1', 'Research the payment providers']]);
  assert.equal(after.shown[0]!.key, 'voice-1', 'the chat gets the restored utterance under its id');
  assert.equal(store.value, null, 'nothing left once the receipt is known');

  // A second restore (another reload) sends nothing more.
  rig({ store, daemon }).core.restore();
  await settle();
  assert.equal(daemon.calls.length, 1);
});

test('(29) a session that ends mid-utterance sends it at once, never left hanging', async () => {
  const r = rig();
  r.core.message(heard('Stop the deploy', 0));
  assert.equal(r.core.message(JSON.stringify({ type: 'session.closed' })), 'closed');
  await settle();
  assert.deepEqual(r.daemon.calls.map((c) => c.text), ['Stop the deploy']);
});

test('(31) the receipt is lost: retries keep the key until it is known, one turn', async () => {
  const r = rig();
  r.daemon.script.push('lost', 'down');
  r.core.message(heard('Approve nothing yet, just list the plans.', 0));
  await r.wait(GENERAL_TURN_GAP_MS + 300);
  assert.equal(r.daemon.calls.length, 1);
  assert.equal(r.core.pending, 1, 'not "sent" without a receipt');
  await r.wait(1000);
  assert.equal(r.daemon.calls.length, 2, 'first retry after 1 s');
  await r.wait(1900);
  assert.equal(r.daemon.calls.length, 2, 'second retry waits 2 s');
  await r.wait(300);
  assert.equal(r.daemon.calls.length, 3);
  assert.equal(new Set(r.daemon.calls.map((c) => c.key)).size, 1, 'always the same key');
  assert.equal(r.daemon.turns.size, 1, 'one turn');
  assert.equal(r.core.pending, 0);
});

test('a refused utterance is not repeated by itself', async () => {
  const r = rig({ daemon: { ...fakeDaemon(), deliver: async () => 'refused' as const } as ReturnType<typeof fakeDaemon> });
  r.core.message(heard('hello', 0));
  r.core.endSession();
  await settle();
  assert.equal(r.core.pending, 0);
});

test('GPT-Live answers nothing here: its own words and delegations do not reach the General', async () => {
  const r = rig();
  r.core.message(heard('Change step two.', 0));
  r.core.message(JSON.stringify({ type: 'session.output_transcript.delta', delta: 'Sure, I changed step two for you.' }));
  r.core.message(JSON.stringify({ type: 'session.delegation.created', delegation: { id: 'd1' } }));
  await r.wait(GENERAL_TURN_GAP_MS + 300);
  assert.deepEqual(r.daemon.calls.map((c) => c.text), ['Change step two.']);
  assert.equal(r.core.message('not json'), null);
});

test('while the device reads aloud, what the microphone hears is not sent', async () => {
  const r = rig();
  r.core.message(heard('What is the plan?', 0));
  r.core.setPaused(true);
  await settle();
  assert.deepEqual(r.daemon.calls.map((c) => c.text), ['What is the plan?'], 'the open utterance went out first');
  r.core.message(heard('Version 3: the plan has two steps.', 500));
  await r.wait(GENERAL_TURN_GAP_MS + 300);
  assert.equal(r.daemon.calls.length, 1);
  r.core.setPaused(false);
  r.core.message(heard('Thanks.', 4000));
  r.core.endSession();
  await settle();
  assert.equal(r.daemon.calls.length, 2);
});

test('retry pauses double up to a minute; only unknown outcomes are repeated', () => {
  assert.deepEqual([1, 2, 3, 4, 7, 20].map(retryDelay), [1000, 2000, 4000, 8000, 60_000, 60_000]);
  assert.equal(isRetryableStatus(503), true);
  assert.equal(isRetryableStatus(502), true);
  assert.equal(isRetryableStatus(429), true);
  assert.equal(isRetryableStatus(400), false);
  assert.equal(isRetryableStatus(404), false);
  assert.equal(isRetryableStatus(403), false);
});

/** A device voice that records what it was given and finishes on demand. */
function fakeVoice(available = true) {
  const spoken: string[] = [];
  let pending: (() => void) | null = null;
  let cancels = 0;
  const voice: DeviceVoice = {
    available,
    speak(chunks, done) { spoken.push(chunks.join(' ')); pending = done; },
    cancel() { cancels += 1; pending = null; },
  };
  return {
    voice,
    spoken,
    get cancels() { return cancels; },
    finish() { const done = pending; pending = null; done?.(); },
  };
}

const reader = (voice: DeviceVoice) => new VerbatimReader({ voice, versionPrefix: (n) => `Fassung ${n}:`, codeNote: '(code in the app)' });

test('(30) version 4 arrives while version 3 is read: it stops, version 4 is read word for word', () => {
  const v = fakeVoice();
  const r = reader(v.voice);
  const three = 'Ziel: Login. Zwei Schritte. Schritt eins: Formular, fertig wenn der Test grün ist.'; // french-ok: the General speaks German to the person
  const four = 'Ziel: Login. Drei Schritte. Schritt zwei geändert: neue API, fertig wenn der Aufruf antwortet.'; // french-ok: the General speaks German to the person
  r.brief({ planId: 'p1', version: 3, spoken: three });
  assert.equal(v.spoken[0], `Fassung 3: ${three}`);
  r.brief({ planId: 'p1', version: 4, spoken: four });
  assert.equal(v.cancels, 1, 'version 3 stops');
  assert.equal(v.spoken[1], `Fassung 4: ${four}`);
  assert.deepEqual(r.reading, { kind: 'brief', planId: 'p1', version: 4, text: four });
  // A late or repeated older version is never read.
  assert.equal(r.brief({ planId: 'p1', version: 3, spoken: three }), false);
  assert.equal(r.brief({ planId: 'p1', version: 4, spoken: four }), false);
  v.finish();
  assert.equal(r.reading, null);
  assert.equal(v.spoken.length, 2);
});

test('answers are read once each, in order, and wait while the person talks', () => {
  const v = fakeVoice();
  const r = reader(v.voice);
  r.setHeld(true);
  r.answer('k1', 'First answer.');
  r.answer('k2', 'Second answer.');
  r.answer('k1', 'First answer.');
  assert.equal(v.spoken.length, 0, 'nothing starts while the person speaks');
  r.setHeld(false);
  assert.deepEqual(v.spoken, ['First answer.']);
  v.finish();
  assert.deepEqual(v.spoken, ['First answer.', 'Second answer.']);
  v.finish();
  r.skip(['k3']);
  assert.equal(r.answer('k3', 'Old answer.'), false);
  r.answer('k4', 'Third.');
  r.stop();
  assert.equal(r.reading, null);
});

test('a device without a voice only shows the text', () => {
  const v = fakeVoice(false);
  const r = reader(v.voice);
  r.brief({ planId: 'p1', version: 2, spoken: 'Two steps.' });
  assert.equal(v.spoken.length, 0);
  assert.equal(r.reading, null);
  assert.equal(r.spokenText(r.last!), 'Fassung 2: Two steps.');
});

test('the stored text is read as it stands: only markdown marks and code blocks go', () => {
  assert.equal(
    speechText('## Plan\n- **Step one**: build `login`.\n```ts\nconst x = 1;\n```\nSee [the docs](https://x.y).', '(code in the app)'),
    'Plan Step one: build login. (code in the app) See the docs.',
  );
  const long = `${'Word '.repeat(80).trim()}. Short end.`;
  const chunks = speechChunks(long, 100);
  assert.ok(chunks.every((c) => c.length <= 100));
  assert.equal(chunks.join(' '), long, 'chunking loses no word');
});

test('a brief needs a plan id, a positive version and spoken text', () => {
  assert.deepEqual(parseBrief({ planId: 'p1', version: 3, spoken: 'Hi' }), { planId: 'p1', version: 3, spoken: 'Hi' });
  assert.equal(parseBrief({ planId: 'p1', version: 0, spoken: 'Hi' }), null);
  assert.equal(parseBrief({ planId: 'p1', version: 2, spoken: ' ' }), null);
  assert.equal(parseBrief(null), null);
  assert.equal(parseBrief(['p1']), null);
});

test('p13s7codex2 H2: a late receipt of a core that was left behind does not erase a newer utterance from storage', async () => {
  const store = memoryStore();
  let now = 2_000_000;
  let release: (r: DeliverResult) => void = () => undefined;
  const oldCore = new GeneralVoiceCore({
    deliver: () => new Promise<DeliverResult>((resolve) => { release = resolve; }),
    onUtterance: () => undefined,
    store,
    clock: () => now,
    newKey: () => 'voice-a',
  });
  oldCore.message(heard('Plan A.', 0));
  oldCore.endSession(); // A goes out; its submit hangs; the page is left.

  const newCore = new GeneralVoiceCore({
    deliver: () => new Promise<DeliverResult>(() => undefined),
    onUtterance: () => undefined,
    store,
    clock: () => now,
    newKey: () => 'voice-b',
  });
  newCore.restore(); // back on the page: A again, same key
  now += 100;
  newCore.message(heard('Now plan B', 100)); // B is still being said

  release('ack'); // the old request for A succeeds; the unmounted core writes
  await settle();
  const saved = JSON.parse(store.value ?? '{}') as { open: { key: string; text: string } | null; outbox: { key: string }[] };
  assert.equal(saved.open?.key, 'voice-b', 'B survives in storage (wrong: the old snapshot overwrites it)');
  assert.equal(saved.open?.text, 'Now plan B');

  // B finished, then the old core writes once more (another late answer): B stays.
  newCore.endSession();
  oldCore.tick();
  const again = JSON.parse(store.value ?? '{}') as { outbox: { key: string }[] };
  assert.ok(again.outbox.some((x) => x.key === 'voice-b'), 'B is still unconfirmed in storage');
});
