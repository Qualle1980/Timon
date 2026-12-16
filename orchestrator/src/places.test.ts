/**
 * The place board's rules (`places.ts`): what each of G, W1, W2, W3 shows, from the fence's
 * slots or from the live missions, and when the General's own slot may be given back.
 * Pure: no daemon, no process. Each test names the wrong variant it catches.
 *
 * `npm test -- src/places.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { derivePlaceBoard, generalReleaseDue, generalWorkdayWaitNeeded, type PlaceLive, type PlaceSlot } from './places.js';

const NOW = 1_000_000_000;
const MIN = 60_000;

function live(over: Partial<PlaceLive> & { missionId: string }): PlaceLive {
  return {
    agent: 'coder', slot: null, turnActive: false, turnSince: NOW - MIN, lastActivityAt: NOW - MIN, startedAt: NOW - 5 * MIN,
    general: false, worker: false, stalledSince: null, title: null, project: null, waitingOnWork: false, visible: true, ...over,
  };
}

const slot = (id: string, over: Partial<PlaceSlot> = {}): PlaceSlot => ({ id, inUse: true, phase: 'free', locked: null, ...over });

test('slots: free, working, idle and locked come from the fence slot and the mission bound to it', () => {
  const board = derivePlaceBoard({
    now: NOW, generalSlot: 'wg', workerPlaces: 3, generalIdleLimitMs: 10 * MIN,
    slots: [slot('wg', { phase: 'busy' }), slot('w1', { phase: 'busy' }), slot('w2', { locked: 'out_of_job' }), slot('w3')],
    live: [
      live({ missionId: 'g1', agent: 'Jarvis', slot: 'wg', general: true, turnSince: NOW - 12 * MIN, waitingOnWork: true, title: 'Plan' }),
      live({ missionId: 'k1', slot: 'w1', turnActive: true, worker: true, project: 'timon' }),
    ],
  });
  assert.equal(board.mode, 'slots');
  const [g, w1, w2, w3] = board.places;
  assert.equal(g?.state, 'idle', 'wrong variant: an idle General between turns shows as working or free');
  assert.equal(g?.mission?.idleSince, NOW - 12 * MIN, 'wrong variant: the idle time is not counted from the end of the turn');
  assert.equal(g?.mission?.waitingOnWork, true);
  assert.equal(w1?.state, 'working', 'wrong variant: a turn in a worker slot is not working');
  assert.equal(w1?.mission?.project, 'timon');
  assert.equal(w2?.state, 'locked', 'wrong variant: a slot its broker locked shows as free');
  assert.equal(w2?.lock?.reason, 'out_of_job');
  assert.equal(w3?.state, 'free');
});

test('slots: a slot the daemon does not use is unavailable, a failed one locked, a draining one taken', () => {
  const board = derivePlaceBoard({
    now: NOW, generalSlot: 'wg', workerPlaces: 3, generalIdleLimitMs: 10 * MIN,
    slots: [slot('wg', { phase: 'draining' }), slot('w1', { phase: 'failed' }), slot('w2'), slot('w3', { inUse: false })],
    live: [],
  });
  const [g, w1, w2, w3] = board.places;
  assert.equal(g?.state, 'idle', 'wrong variant: a slot whose job is not confirmed empty shows free');
  assert.equal(w1?.state, 'locked');
  assert.equal(w1?.lock?.cause, 'failed');
  assert.equal(w2?.state, 'free');
  assert.equal(w3?.lock?.cause, 'not_configured', 'wrong variant: w3 not in host.isolation.windows.slots shows as free');
});

test('a mission the viewer may not read keeps its place taken, unnamed', () => {
  const board = derivePlaceBoard({
    now: NOW, generalSlot: 'wg', workerPlaces: 3, generalIdleLimitMs: 0,
    slots: [slot('wg'), slot('w1', { phase: 'busy' }), slot('w2'), slot('w3')],
    live: [live({ missionId: 'other', slot: 'w1', turnActive: true, visible: false, title: 'secret' })],
  });
  const w1 = board.places[1];
  assert.equal(w1?.state, 'working');
  assert.equal(w1?.hidden, true);
  assert.equal(w1?.mission, null, 'wrong variant: another person\'s mission title leaks into the board');
});

test('count (no fence): G is the main agent\'s session, workers fill W1.. in start order, past the ceiling unavailable', () => {
  const board = derivePlaceBoard({
    now: NOW, slots: null, generalSlot: null, workerPlaces: 2, generalIdleLimitMs: 10 * MIN,
    live: [
      live({ missionId: 'g', general: true, turnActive: true }),
      live({ missionId: 'b', worker: true, turnActive: true, startedAt: NOW - MIN }),
      live({ missionId: 'a', worker: true, turnActive: true, startedAt: NOW - 2 * MIN }),
      live({ missionId: 'idle-worker', worker: true, turnActive: false }),
      live({ missionId: 'chat' }),
    ],
  });
  assert.equal(board.mode, 'count');
  assert.deepEqual(board.places.map((p) => [p.id, p.state, p.mission?.id ?? null]), [
    ['g', 'working', 'g'], ['w1', 'working', 'a'], ['w2', 'working', 'b'], ['w3', 'locked', null],
  ], 'wrong variant: an idle session or a person\'s chat takes a worker place off the fence');
  assert.equal(board.places[3]?.lock?.cause, 'over_limit');
});

test('count: nothing live leaves every allowed place free', () => {
  const board = derivePlaceBoard({ now: NOW, slots: null, generalSlot: null, workerPlaces: 3, generalIdleLimitMs: 0, live: [] });
  assert.deepEqual(board.places.map((p) => p.state), ['free', 'free', 'free', 'free']);
});

const idleGeneral = {
  holdsGeneralSlot: true, turnActive: false, busy: false, idleMs: 11 * MIN, limitMs: 10 * MIN,
  liveChildren: 0, openTasks: 0, pendingQuestion: false, helpers: 0, helperCeilingMs: 60 * MIN,
};

test('the General\'s slot is released once idle past the limit with no work out', () => {
  assert.equal(generalReleaseDue(idleGeneral), true);
  assert.equal(generalReleaseDue({ ...idleGeneral, idleMs: 10 * MIN }), true, 'wrong variant: the limit itself is not enough');
});

test('the General keeps its slot while its work is out, however long (wrong: released with workers running)', () => {
  assert.equal(generalReleaseDue({ ...idleGeneral, idleMs: 60 * MIN, liveChildren: 1 }), false);
  assert.equal(generalReleaseDue({ ...idleGeneral, idleMs: 60 * MIN, openTasks: 2 }), false);
  assert.equal(generalReleaseDue({ ...idleGeneral, pendingQuestion: true }), false);
});

test('its own background helpers hold the slot up to the ceiling (wrong: released mid-build, 14/12)', () => {
  assert.equal(generalReleaseDue({ ...idleGeneral, idleMs: 30 * MIN, helpers: 1 }), false,
    'wrong variant: a General whose bauer runs a long test suite is stopped and the bauer with it');
  assert.equal(generalReleaseDue({ ...idleGeneral, idleMs: 60 * MIN, helpers: 1 }), true,
    'wrong variant: a helper whose completion notice was lost holds the slot for good');
  assert.equal(generalReleaseDue({ ...idleGeneral, idleMs: 30 * MIN, helpers: 0 }), true);
});

test('never during a turn, before the limit, while busy, outside wg, or with the setting at 0', () => {
  assert.equal(generalReleaseDue({ ...idleGeneral, turnActive: true }), false, 'wrong variant: a working General is released');
  assert.equal(generalReleaseDue({ ...idleGeneral, idleMs: 9 * MIN }), false);
  assert.equal(generalReleaseDue({ ...idleGeneral, busy: true }), false);
  assert.equal(generalReleaseDue({ ...idleGeneral, holdsGeneralSlot: false }), false, 'wrong variant: a worker slot gets the General rule');
  assert.equal(generalReleaseDue({ ...idleGeneral, limitMs: 0 }), false);
});

test('end-of-workday waits on a General only while it is busy (wrong: an idle open conversation blocks Feierabend)', () => {
  assert.equal(generalWorkdayWaitNeeded({
    turnActive: false, busy: false, pendingQuestion: false, helpers: 0,
  }), false);
  assert.equal(generalWorkdayWaitNeeded({
    turnActive: true, busy: false, pendingQuestion: false, helpers: 0,
  }), true);
  assert.equal(generalWorkdayWaitNeeded({
    turnActive: false, busy: true, pendingQuestion: false, helpers: 0,
  }), true);
  assert.equal(generalWorkdayWaitNeeded({
    turnActive: false, busy: false, pendingQuestion: true, helpers: 0,
  }), true);
  assert.equal(generalWorkdayWaitNeeded({
    turnActive: false, busy: false, pendingQuestion: false, helpers: 2,
  }), true);
});

test('"Running for" counts from the turn running now, not from the chat\'s first start', () => {
  const board = derivePlaceBoard({
    now: NOW, generalSlot: null, workerPlaces: 3, generalIdleLimitMs: 10 * MIN, slots: null,
    live: [
      // A chat first started a day ago, a message sent a minute ago.
      live({ missionId: 'g1', agent: 'Jarvis', general: true, turnActive: true, turnSince: NOW - MIN, startedAt: NOW - 1332 * MIN }),
    ],
  });
  const g = board.places.find((p) => p.kind === 'general');
  assert.equal(g?.mission?.startedAt, NOW - MIN, 'wrong variant: the chat\'s first start (1332 min) is shown');
});

test('between turns the place keeps the mission\'s start, a turn that ended is no running turn', () => {
  const board = derivePlaceBoard({
    now: NOW, generalSlot: null, workerPlaces: 3, generalIdleLimitMs: 10 * MIN, slots: null,
    live: [live({ missionId: 'g1', agent: 'Jarvis', general: true, turnActive: false, turnSince: NOW - 3 * MIN, startedAt: NOW - 90 * MIN })],
  });
  const g = board.places.find((p) => p.kind === 'general');
  assert.equal(g?.mission?.startedAt, NOW - 90 * MIN);
});
