/**
 * Fresh General session on a new project / first plan: the due rule and the
 * once-per-project pending queue. Delivery at end of turn is wired in agent.ts.
 *
 * `npm test -- src/general-fresh-on-project.test.ts`
 */
import './test-home.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from './settings.js';
import {
  GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT,
  GENERAL_FRESH_ON_PROJECT_MIN_SETTING,
  belongsToAnotherProject,
  clearFreshOnProjectForTest,
  freshOnProjectDue,
  generalFreshOnProjectMinTokens,
  idleFreshOnProjectDue,
  markProjectFreshFired,
  notePendingFreshOnProject,
  peekPendingFreshOnProject,
  freshOnProjectHeldBack,
  pendingFreshOnProjectSince,
  FRESH_ON_PROJECT_HOLD_MAX_MS,
  projectFreshAlreadyFired,
  takePendingFreshOnProject,
} from './general-fresh-on-project.js';

beforeEach(() => {
  clearFreshOnProjectForTest();
});

test('the setting is registered with default 30000 and 0 allowed (off)', () => {
  const def = resolve(GENERAL_FRESH_ON_PROJECT_MIN_SETTING)?.def;
  assert.ok(def, 'setting registered');
  assert.equal(def.default, GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT);
  assert.equal(def.min, 0);
  assert.equal(generalFreshOnProjectMinTokens(), GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT);
});

test('generalFreshOnProjectMinTokens clamps negatives and NaN to the default', () => {
  assert.equal(generalFreshOnProjectMinTokens(() => -1), GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT);
  assert.equal(generalFreshOnProjectMinTokens(() => Number.NaN), GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT);
  assert.equal(generalFreshOnProjectMinTokens(() => 45_000.6), 45_001);
  assert.equal(generalFreshOnProjectMinTokens(() => 0), 0);
  assert.equal(generalFreshOnProjectMinTokens(() => { throw new Error('down'); }), GENERAL_FRESH_ON_PROJECT_MIN_DEFAULT);
});

test('freshOnProjectDue: only above the minimum, with a session, once, and never while a handoff is pending', () => {
  const base = {
    tokens: 40_000,
    minTokens: 30_000,
    hasSession: true,
    alreadyFiredForProject: false,
    handoffPending: false,
  };
  assert.equal(freshOnProjectDue(base), true);
  assert.equal(freshOnProjectDue({ ...base, tokens: 30_000 }), true);
  assert.equal(freshOnProjectDue({ ...base, tokens: 29_999 }), false, 'below minimum');
  assert.equal(freshOnProjectDue({ ...base, minTokens: 0 }), false, '0 turns it off');
  assert.equal(freshOnProjectDue({ ...base, hasSession: false }), false, 'no session yet');
  assert.equal(freshOnProjectDue({ ...base, alreadyFiredForProject: true }), false, 'once per project');
  assert.equal(freshOnProjectDue({ ...base, handoffPending: true }), false, 'never mid handoff');
  assert.equal(freshOnProjectDue({ ...base, tokens: null }), false);
  assert.equal(freshOnProjectDue({ ...base, tokens: undefined }), false);
});

test('freshOnProjectDue counts growth since the session started, never the fresh base (wrong: a fresh General with 45k of rules handed off at every new project)', () => {
  const base = { minTokens: 30_000, hasSession: true, alreadyFiredForProject: false, handoffPending: false };
  assert.equal(freshOnProjectDue({ ...base, tokens: 50_000, sessionStartTokens: 45_000 }), false, 'just started: only 5k grown');
  assert.equal(freshOnProjectDue({ ...base, tokens: 75_000, sessionStartTokens: 45_000 }), true, '30k grown');
  assert.equal(freshOnProjectDue({ ...base, tokens: 74_999, sessionStartTokens: 45_000 }), false);
  assert.equal(freshOnProjectDue({ ...base, tokens: 40_000, sessionStartTokens: null }), true, 'start unknown: absolute as before');
});

test('pending queue is once per project and taken at most once per mission', () => {
  assert.equal(projectFreshAlreadyFired('shop'), false);
  notePendingFreshOnProject('m1', 'shop');
  assert.equal(projectFreshAlreadyFired('shop'), true);
  assert.equal(peekPendingFreshOnProject('m1'), 'shop');
  assert.equal(takePendingFreshOnProject('m1'), 'shop');
  assert.equal(takePendingFreshOnProject('m1'), null);
  assert.equal(peekPendingFreshOnProject('m1'), null);

  markProjectFreshFired('other');
  assert.equal(projectFreshAlreadyFired('other'), true);
  assert.equal(freshOnProjectDue({
    tokens: 99_000, minTokens: 30_000, hasSession: true,
    alreadyFiredForProject: projectFreshAlreadyFired('other'), handoffPending: false,
  }), false);
});

test('idleFreshOnProjectDue: when the General is released or idle, arm before the next message (wrong: the old conversation is resumed)', () => {
  assert.equal(idleFreshOnProjectDue({ minTokens: 30_000, hasLiveGeneral: false, alreadyFiredForProject: false }), true);
  assert.equal(idleFreshOnProjectDue({ minTokens: 30_000, hasLiveGeneral: true, alreadyFiredForProject: false }), false, 'live: end-of-turn handoff path');
  assert.equal(idleFreshOnProjectDue({ minTokens: 0, hasLiveGeneral: false, alreadyFiredForProject: false }), false, '0 turns it off');
  assert.equal(idleFreshOnProjectDue({ minTokens: 30_000, hasLiveGeneral: false, alreadyFiredForProject: true }), false, 'once per project');
});

test('freshOnProjectHeldBack: a running background helper holds the handoff back, but never longer than 45 minutes', () => {
  assert.equal(FRESH_ON_PROJECT_HOLD_MAX_MS, 45 * 60_000);
  const t0 = 1_000_000;
  assert.equal(freshOnProjectHeldBack({ pendingSince: t0, now: t0 + 1000, backgroundHelpers: 4 }), true);
  assert.equal(freshOnProjectHeldBack({ pendingSince: t0, now: t0 + 1000, backgroundHelpers: 0 }), false);
  assert.equal(freshOnProjectHeldBack({ pendingSince: t0, now: t0 + FRESH_ON_PROJECT_HOLD_MAX_MS - 1, backgroundHelpers: 1 }), true);
  // A lost notification: the helper looks alive for ever, the handoff goes ahead after the cap.
  assert.equal(freshOnProjectHeldBack({ pendingSince: t0, now: t0 + FRESH_ON_PROJECT_HOLD_MAX_MS, backgroundHelpers: 1 }), false);
  assert.equal(freshOnProjectHeldBack({ pendingSince: null, now: t0, backgroundHelpers: 1 }), false);
});

test('pending request remembers when it was queued', () => {
  notePendingFreshOnProject('m-since', 'shop', 5_000);
  assert.equal(pendingFreshOnProjectSince('m-since'), 5_000);
  assert.equal(pendingFreshOnProjectSince('nobody'), null);
});

test('belongsToAnotherProject: the project that is starting never counts against its own conversation', () => {
  assert.equal(belongsToAnotherProject([], 'shop'), false, 'no project yet');
  assert.equal(belongsToAnotherProject(['shop'], 'shop'), false, 'the route linked it just before asking');
  assert.equal(belongsToAnotherProject(['salon'], 'shop'), true);
  assert.equal(belongsToAnotherProject(['shop', 'salon'], 'shop'), true);
});
