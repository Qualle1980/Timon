import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GeneralStreamSync, answerFromEvents, canDecide, decideView, evidenceOriginKey, evidenceSummary, generalGate,
  isTerminalTurn, newIdemKey, parseStreamFrame, parseTurn, planStateKey, progressText, shadowDecisionViews,
  surfaceFor, wouldCreateItems,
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
