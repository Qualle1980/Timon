import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GeneralStreamSync, answerFromEvents, canDecide, decideView, evidenceOriginKey, evidenceSummary, generalGate,
  isTerminalTurn, newIdemKey, parseStreamFrame, parseTurn, planStateKey, progressText, shadowDecisionViews,
  surfaceFor, wouldCreateItems,
  LEGACY_CHAT_STORAGE_KEY, chatStorageKey, decideAvailability, entrySurface, loadSnapshot, personOfState, restoreChatEntries,
} from './general-view';
import { lookup, readLocaleDictionary, DEFAULT_PATHS } from '../../scripts/build-locales.mjs';
import { join } from 'node:path';

test('progress reads as a percent, a dash while the plan has none', () => {
  assert.equal(progressText(null), '—');
  assert.equal(progressText(undefined), '—');
  assert.equal(progressText(Number.NaN), '—');
  assert.equal(progressText(25), '25 %');
  assert.equal(progressText(100, (n) => `${n}%`), '100%');
});

test('each evidence origin has its own label; an unknown one reads as the model', () => {
  assert.equal(evidenceOriginKey('daemon_search'), 'generalPage.origin.daemonSearch');
  assert.equal(evidenceOriginKey('daemon_check'), 'generalPage.origin.daemonCheck');
  assert.equal(evidenceOriginKey('daemon_failed'), 'generalPage.origin.daemonFailed');
  assert.equal(evidenceOriginKey('model'), 'generalPage.origin.model');
  assert.equal(evidenceOriginKey('daemon_guess'), 'generalPage.origin.model');
  assert.equal(evidenceOriginKey(undefined), 'generalPage.origin.model');
});

test('every label key the view names exists in English, German and French', () => {
  const keys = [
    'generalPage.origin.daemonSearch', 'generalPage.origin.daemonCheck', 'generalPage.origin.daemonFailed', 'generalPage.origin.model',
    ...['draft', 'researched', 'approved', 'running', 'verified', 'done', 'blocked', 'failed', 'unknown'].map((s) => planStateKey(s === 'unknown' ? 'nope' : s)),
  ];
  for (const tag of ['en', 'de', 'fr']) {
    const dictionary = readLocaleDictionary(join(DEFAULT_PATHS.sourceDir, tag));
    for (const key of keys) assert.equal(typeof lookup(dictionary, key), 'string', `${tag}: ${key}`);
  }
});

test('a shadow answer lists what would be created; nothing else is called shadow', () => {
  const body = {
    ok: true, outcome: 'shadow_record', plan: { id: 'p', version: 2, state: 'researched' },
    wouldCreate: [{ stepId: 's1', agentName: 'coder', body: { title: 'Add the route', agent_name: 'coder', project: 'timon' } }],
  };
  assert.deepEqual(decideView(200, body, 'approve'), {
    kind: 'shadow', decision: 'approve', wouldCreate: [{ stepId: 's1', agentName: 'coder', title: 'Add the route', project: 'timon' }],
  });
  assert.deepEqual(decideView(200, { ok: true, outcome: 'shadow_record', plan: {} }, 'reject'), { kind: 'shadow', decision: 'reject', wouldCreate: [] });
  assert.deepEqual(decideView(200, { ok: true, outcome: 'replay', plan: {} }, 'approve'), { kind: 'recorded', outcome: 'replay' });
});

test('a decide refusal reloads the plan when the shown version is no longer current', () => {
  for (const code of ['general_plan_changed', 'general_already_decided', 'general_evidence_stale']) {
    assert.deepEqual(decideView(409, { error: 'x', code }, 'approve'), { kind: 'refused', code, reload: true });
  }
  for (const code of ['general_not_executable', 'general_repo_agent_mismatch', 'general_step_invalid', 'general_busy']) {
    assert.deepEqual(decideView(409, { error: 'x', code }, 'approve'), { kind: 'refused', code, reload: false });
  }
  assert.deepEqual(decideView(502, null, 'approve'), { kind: 'refused', code: null, reload: false });
  // A 2xx without `ok: true` is not a success.
  assert.equal(decideView(200, { outcome: 'shadow_record' }, 'approve').kind, 'refused');
});

test('off and not-a-person are whole-page states, other errors are not', () => {
  assert.equal(generalGate(404, { code: 'general_off' }), 'off');
  assert.equal(generalGate(403, { code: 'general_not_person' }), 'not_person');
  assert.equal(generalGate(404, { code: 'general_plan_not_found' }), null);
  assert.equal(generalGate(500, null), null);
});

test('the approval card shows only for a researched, undecided version with evidence', () => {
  const plan = { state: 'researched', version: 3, evidenceSetId: 'e' } as never;
  assert.equal(canDecide({ plan, decision: null }), true);
  assert.equal(canDecide({ plan, decision: { planVersion: 3, decision: 'approve', at: 1 } }), false);
  assert.equal(canDecide({ plan: { state: 'draft', version: 3, evidenceSetId: 'e' } as never, decision: null }), false);
  assert.equal(canDecide({ plan: { state: 'researched', version: 3, evidenceSetId: null } as never, decision: null }), false);
});

test('shadow rows: the JSON column is read, newest first, broken rows tolerated', () => {
  const rows = [
    { id: 'a', plan_version: 1, decision: 'approve', at: 10, would_create: JSON.stringify([{ stepId: 's1', agentName: 'x', body: { title: 'T1' } }]) },
    { id: 'b', plan_version: 2, decision: 'reject', at: 20, would_create: null },
    { id: 'c', plan_version: 2, decision: 'approve', at: 5, would_create: '{not json' },
    'junk',
  ];
  const views = shadowDecisionViews(rows);
  assert.deepEqual(views.map((v) => v.id), ['b', 'a', 'c']);
  assert.deepEqual(views[1]!.wouldCreate, [{ stepId: 's1', agentName: 'x', title: 'T1', project: null }]);
  assert.deepEqual(views[2]!.wouldCreate, []);
  assert.deepEqual(wouldCreateItems(undefined), []);
  assert.deepEqual(shadowDecisionViews(null), []);
});

test('stream and state: buffered events above the cursor apply once, in order', () => {
  const sync = new GeneralStreamSync();
  const ev = (id: number) => ({ kind: 'general_turn', id, payload: { id: `t${id}` } });
  assert.deepEqual(sync.push(ev(5)), []);
  assert.deepEqual(sync.push(ev(3)), []);
  assert.deepEqual(sync.push(ev(7)), []);
  // The state already holds everything up to 5.
  assert.deepEqual(sync.stateLoaded(5).map((e) => e.id), [7]);
  assert.deepEqual(sync.push(ev(7)), []);
  assert.deepEqual(sync.push(ev(8)).map((e) => e.id), [8]);
  assert.equal(sync.cursor, 8);
  // A reconnect buffers again; the new state decides what is still missing.
  sync.resync();
  assert.equal(sync.isBuffering, true);
  assert.deepEqual(sync.push(ev(9)), []);
  assert.deepEqual(sync.push(ev(10)), []);
  assert.deepEqual(sync.stateLoaded(9).map((e) => e.id), [10]);
});

test('stream frames and turn payloads are read defensively', () => {
  assert.deepEqual(parseStreamFrame('{"kind":"general_turn","id":4,"payload":{"id":"t"}}'), { kind: 'general_turn', id: 4, payload: { id: 't' } });
  assert.equal(parseStreamFrame('{"kind":"general_turn","id":"4"}'), null);
  assert.equal(parseStreamFrame('nope'), null);
  const turn = parseTurn({ id: 't1', state: 'answered', surface: 'mobile', missionId: 'm', userEventId: 10, answerEventId: 14, outcome: 'completed', error: null, mergedInto: null, createdAt: 1, updatedAt: 2 });
  assert.equal(turn?.answerEventId, 14);
  assert.equal(parseTurn({ state: 'answered' }), null);
  assert.equal(isTerminalTurn('answered'), true);
  assert.equal(isTerminalTurn('uncertain'), true);
  assert.equal(isTerminalTurn('delivered'), false);
});

test('the answer is the turn result, else the last assistant text before it', () => {
  const events = [
    { id: 9, type: 'result', payload: { result: 'older answer' } },
    { id: 10, type: 'user', payload: { text: 'question' } },
    { id: 11, type: 'assistant', payload: { message: { content: [{ type: 'text', text: 'Thinking aloud' }] } } },
    { id: 12, type: 'assistant', payload: { message: { content: [{ type: 'tool_use' }, { type: 'text', text: 'Here is the plan.' }] } } },
    { id: 13, type: 'result', payload: { result: '' } },
    { id: 15, type: 'assistant', payload: { text: 'next turn' } },
  ];
  assert.equal(answerFromEvents(events, 10, 13), 'Here is the plan.');
  assert.equal(answerFromEvents([...events, { id: 14, type: 'result', payload: { result: ' Done. ' } }], 10, 14), 'Done.');
  assert.equal(answerFromEvents([], 10, 13), null);
  assert.equal(answerFromEvents(null, 10, 13), null);
});

test('surface and keys', () => {
  assert.equal(surfaceFor(390, true), 'mobile');
  assert.equal(surfaceFor(1400, true), 'mobile');
  assert.equal(surfaceFor(1400, false), 'desktop');
  assert.equal(newIdemKey('msg', () => 'abc'), 'msg-abc');
  const a = newIdemKey('msg');
  assert.ok(a.length >= 8 && a !== newIdemKey('msg'));
});

test('an evidence line is short and from a known field', () => {
  assert.equal(evidenceSummary({ summary: 'Found the route' }), 'Found the route');
  assert.equal(evidenceSummary({ other: 1 }), null);
  assert.equal(evidenceSummary('plain'), 'plain');
  assert.equal(evidenceSummary({ text: 'x'.repeat(300) }, 10), `${'x'.repeat(9)}…`);
});

test('the chat history is kept per account and only for a verified person (p13s7codex1 H1)', () => {
  assert.equal(chatStorageKey(null), null, 'no verified person: nothing is read or written');
  assert.equal(chatStorageKey(''), null);
  assert.equal(chatStorageKey(undefined), null);
  const alice = chatStorageKey('user-alice');
  const bob = chatStorageKey('user-bob');
  assert.ok(alice && bob);
  assert.notEqual(alice, bob);
  assert.notEqual(alice, LEGACY_CHAT_STORAGE_KEY, 'the old origin-wide key is never read again');
  assert.equal(personOfState({ mode: 'shadow', cursor: 0, instance: null, openTurns: [], personId: 'user-alice' }), 'user-alice');
  assert.equal(personOfState({ mode: 'shadow', cursor: 0, instance: null, openTurns: [] }), null);
  assert.equal(personOfState(null), null);
});

test('a restored entry without a receipt can be sent again with its first surface (p13s7codex1 M6)', () => {
  const stored = JSON.stringify([
    { key: 'general-a', text: 'no receipt', at: 1, turn: null, answer: null, answerMissing: false, sending: true, sendError: null, surface: 'desktop' },
    { key: 'general-b', text: 'has receipt', at: 2, turn: { id: 't1', state: 'delivered' }, answer: null, answerMissing: false, sending: false, sendError: null },
    { key: 'general-c', text: 'failed', at: 3, turn: null, answer: null, answerMissing: false, sending: false, sendError: 'boom' },
    { nope: true },
  ]);
  const list = restoreChatEntries(stored);
  assert.equal(list.length, 3, 'a broken row is dropped');
  assert.equal(list[0]!.sending, false);
  assert.equal(list[0]!.unconfirmed, true, 'no receipt and no error: offered a retry, never "sending" forever');
  assert.equal(list[1]!.unconfirmed, false);
  assert.equal(list[2]!.unconfirmed, false, 'an error already offers its retry');
  assert.deepEqual(restoreChatEntries(null), []);
  assert.deepEqual(restoreChatEntries('{bad'), []);
  // The surface of the first try is the surface of every retry: the daemon fingerprints it.
  assert.equal(entrySurface({ surface: 'desktop' }, 'mobile'), 'desktop');
  assert.equal(entrySurface({ voice: true }, 'mobile'), 'voice');
  assert.equal(entrySurface({}, 'mobile'), 'mobile');
  assert.equal(entrySurface({ surface: 'fax' as never }, 'desktop'), 'desktop', 'an unknown stored surface is not sent');
});

test('a failed snapshot keeps the stream buffering until a retry goes through the sync (p13s7codex1 M3)', async () => {
  const sync = new GeneralStreamSync();
  const ev = (id: number) => ({ kind: 'general_turn', id, payload: { id: `t${id}` } });
  sync.resync();
  sync.push(ev(4));
  const applied: number[] = [];
  const failed = await loadSnapshot(sync, async () => null, (e) => applied.push(e.id));
  assert.equal(failed, false);
  assert.equal(sync.isBuffering, true);
  sync.push(ev(6));
  const ok = await loadSnapshot(sync, async () => 3, (e) => applied.push(e.id));
  assert.equal(ok, true);
  assert.equal(sync.isBuffering, false, 'the retry released the buffer');
  assert.deepEqual(applied, [4, 6]);
  assert.deepEqual(sync.push(ev(7)).map((e) => e.id), [7], 'live frames flow again');
  // A page that went away meanwhile applies nothing.
  sync.resync();
  sync.push(ev(8));
  assert.equal(await loadSnapshot(sync, async () => 7, (e) => applied.push(e.id), () => true), false);
  assert.deepEqual(applied, [4, 6]);
});

test('a reconnect resumes after the last cursor and applies what came during the outage (p13s7codex1 M4)', () => {
  const sync = new GeneralStreamSync();
  const ev = (id: number) => ({ kind: 'general_turn', id, payload: { id: `t${id}` } });
  assert.equal(sync.resync(true), null, 'the first connect has no cursor yet: live only');
  sync.stateLoaded(10);
  sync.push(ev(11));
  // The connection drops; events 12 and 13 are written meanwhile.
  assert.equal(sync.resync(true), 11, 'the stream is asked for everything after the last applied id');
  sync.push(ev(12));
  // The new state's cursor (13) is past the replay: the replayed events still apply, once each.
  assert.deepEqual(sync.stateLoaded(13).map((e) => e.id), [12]);
  assert.deepEqual(sync.push(ev(13)).map((e) => e.id), [13]);
  assert.deepEqual(sync.push(ev(13)), []);
  assert.equal(sync.cursor, 13);
  // A reset from the daemon (pruned events) starts again from the state.
  assert.equal(sync.resync(false), null);
  assert.deepEqual(sync.stateLoaded(20), []);
  assert.deepEqual(sync.push(ev(19)), []);
});

test('the approval card says when the daemon cannot execute an approval (p13s7codex1 M7)', () => {
  assert.equal(decideAvailability('shadow'), 'shadow');
  assert.equal(decideAvailability('on'), 'not_executable', 'executable approval comes with S6');
  assert.equal(decideAvailability(null), 'unknown');
  assert.equal(decideAvailability('off'), 'unknown');
});

test('p13s7codex2 M4: a 202 whose body was lost is no receipt; the voice outbox retries with the same key', async () => {
  const { submitOutcome } = await import('./general-view');
  const turn = { id: 't1', state: 'reserved' };
  assert.deepEqual(submitOutcome({ ok: true, status: 202 }, { turn }, true).kind, 'ack');
  assert.equal(submitOutcome({ ok: true, status: 202 }, null, true).kind, 'retry', 'readJson null after 202 headers');
  assert.equal(submitOutcome({ ok: true, status: 202 }, {}, true).kind, 'retry');
  assert.equal(submitOutcome({ ok: true, status: 202 }, null, false).kind, 'unconfirmed', 'typed: shown as unconfirmed, retry offered');
  assert.equal(submitOutcome({ ok: false, status: 503 }, null, true).kind, 'retry');
  assert.equal(submitOutcome({ ok: false, status: 503 }, null, false).kind, 'refused');
  assert.equal(submitOutcome({ ok: false, status: 400 }, { code: 'x' }, true).kind, 'refused');
});

test('p13s7codex3 M3: overlapping snapshots run once; a later state never jumps over the replayed frames', async () => {
  const sync = new GeneralStreamSync();
  const ev = (id: number) => ({ kind: 'general_brief', id, payload: { planId: 'p', version: id, spoken: `v${id}` } });
  sync.resync(true);
  await loadSnapshot(sync, async () => 10, () => undefined);
  sync.push(ev(11));
  // The stream drops after 11 and reconnects; `onopen` and the Retry button both ask for a snapshot.
  assert.equal(sync.resync(true), 11);
  const applied: number[] = [];
  let loads = 0;
  const waiting: ((cursor: number) => void)[] = [];
  const load = () => { loads += 1; return new Promise<number>((resolve) => waiting.push(resolve)); };
  const first = loadSnapshot(sync, load, (e) => applied.push(e.id));
  const second = loadSnapshot(sync, load, (e) => applied.push(e.id));
  assert.equal(loads, 1, 'only one state read while one is running (wrong: the Retry starts a second snapshot)');
  waiting[0]!(11);
  assert.equal(await first, true);
  assert.equal(await second, true, 'the second request shares the running snapshot');
  // A Retry after the snapshot reads a newer state (cursor 13) before frames 12 and 13 came.
  const late = loadSnapshot(sync, async () => 13, (e) => applied.push(e.id));
  assert.equal(await late, true);
  assert.deepEqual(sync.push(ev(12)).map((e) => e.id), [12], 'wrong: the later cursor skips the replayed brief');
  assert.deepEqual(sync.push(ev(13)).map((e) => e.id), [13]);
  assert.deepEqual(applied, []);
  assert.equal(sync.cursor, 13);
});

test('p13s7codex3 M3: a snapshot of an older connection does not release the buffer of a newer one', async () => {
  const sync = new GeneralStreamSync();
  const ev = (id: number) => ({ kind: 'general_turn', id, payload: { id: `t${id}` } });
  sync.resync(true);
  let release: (cursor: number) => void = () => undefined;
  const old = loadSnapshot(sync, () => new Promise<number>((r) => { release = r; }), () => undefined);
  // The connection drops while its state is read; a new one starts buffering.
  sync.resync(true);
  sync.push(ev(5));
  release(9);
  assert.equal(await old, false, 'the old snapshot is stale');
  assert.equal(sync.isBuffering, true, 'the new connection still waits for its own state');
  const applied: number[] = [];
  assert.equal(await loadSnapshot(sync, async () => 4, (e) => applied.push(e.id)), true);
  assert.deepEqual(applied, [5]);
});

test('p13s7codex3 H2: a submit for the previous person is neither a receipt nor dropped; the stream names its person', async () => {
  const { submitOutcome, generalStreamUrl, isPersonChanged } = await import('./general-view');
  const changed = { code: 'general_person_changed' };
  assert.equal(isPersonChanged(409, changed), true);
  assert.equal(isPersonChanged(409, { code: 'general_busy' }), false);
  assert.equal(submitOutcome({ ok: false, status: 409 }, changed, true).kind, 'person_changed',
    "wrong: refused, and the voice outbox drops the previous person's words");
  assert.equal(submitOutcome({ ok: false, status: 409 }, changed, false).kind, 'person_changed');
  const turn = { id: 't1', state: 'reserved' };
  assert.equal(submitOutcome({ ok: true, status: 202 }, { turn, personId: 'bob' }, true, 'alice').kind, 'person_changed',
    'a receipt naming another person is a switch, not an ack');
  assert.equal(submitOutcome({ ok: true, status: 202 }, { turn, personId: 'alice' }, true, 'alice').kind, 'ack');
  assert.equal(submitOutcome({ ok: true, status: 202 }, { turn }, true, 'alice').kind, 'ack', 'an older daemon without personId');
  assert.equal(generalStreamUrl(null, 'u 1'), '/api/ui/general/stream?person=u%201');
  assert.equal(generalStreamUrl(11, 'alice'), '/api/ui/general/stream?after=11&person=alice');
});

test('p13s7codex4 H1/M3/M4: the page stays with the person it started with; any other one reloads it', async () => {
  const { PagePerson } = await import('./general-view');
  const left: string[] = [];
  const page = new PagePerson((how) => left.push(how));
  assert.equal(page.person, null);
  assert.equal(page.accept(200, { personId: 'alice' }), true, 'the first verified person is adopted');
  assert.equal(page.person, 'alice');
  assert.equal(page.accept(200, { personId: 'alice', plans: [] }), true);
  assert.equal(page.accept(200, { plans: [] }), false, 'an answer that names no person is not applied');
  assert.deepEqual(left, []);
  assert.equal(page.accept(200, { personId: 'bob', plans: [{ id: 'p-bob' }] }), false,
    "wrong: Bob's plans are shown on Alice's page");
  assert.deepEqual(left, ['reload']);
  assert.equal(page.accept(200, { personId: 'alice' }), false, 'nothing applies once the page is leaving');
  assert.deepEqual(left, ['reload'], 'it leaves once');

  const errors = (status: number, body: unknown): { ok: boolean; left: string[] } => {
    const out: string[] = [];
    const p = new PagePerson((how) => out.push(how));
    p.accept(200, { personId: 'alice' });
    return { ok: p.accept(status, body), left: out };
  };
  assert.deepEqual(errors(409, { code: 'general_person_changed' }), { ok: false, left: ['reload'] });
  assert.deepEqual(errors(401, { error: 'unauthorized' }), { ok: false, left: ['login'] }, 'signed out: the login');
  assert.deepEqual(errors(403, { code: 'general_not_person' }), { ok: false, left: ['reload'] });
  assert.deepEqual(errors(503, { code: 'general_busy' }), { ok: true, left: [] }, 'an ordinary error is left to the caller');
  const fresh: string[] = [];
  const first = new PagePerson((how) => fresh.push(how));
  assert.equal(first.accept(403, { code: 'general_not_person' }), true, 'before any person: the gate shows');
  assert.deepEqual(fresh, []);
  assert.equal(first.hello({ personId: 'alice' }), true);
  assert.equal(first.hello({ personId: 'bob' }), false, "wrong: Bob's stream feeds Alice's page");
  assert.deepEqual(fresh, ['reload']);
});

test('p13s7codex4 M4: every read names the person the page shows', async () => {
  const { generalApiUrl } = await import('./general-view');
  assert.equal(generalApiUrl('plans', 'u 1'), '/api/ui/general/plans?person=u%201');
  assert.equal(generalApiUrl('state', null), '/api/ui/general/state', 'before a person is known');
  assert.equal(generalApiUrl(`turns/${encodeURIComponent('t/1')}`, 'alice'), '/api/ui/general/turns/t%2F1?person=alice');
});

test('p13s7codex4 M5: signed out is no final refusal for the voice outbox; the utterance stays', async () => {
  const { submitOutcome, deliverResultOf } = await import('./general-view');
  const out = submitOutcome({ ok: false, status: 401 }, { error: 'unauthorized' }, true, 'alice');
  assert.equal(out.kind, 'signed_out');
  assert.equal(deliverResultOf(out, true), 'retry', "wrong: the outbox drops Alice's words on a 401");
  assert.equal(deliverResultOf({ kind: 'person_changed' }, true), 'retry');
  assert.equal(deliverResultOf(out, false), 'refused', 'a typed message shows its error');
  assert.equal(deliverResultOf({ kind: 'refused' }, true), 'refused');
});
