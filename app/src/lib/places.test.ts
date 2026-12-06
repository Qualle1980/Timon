/**
 * The slot bar's pure rules (`places.ts`): labels, the one-line state of each place, when End
 * asks first, and what the chat offers when the General's slot is taken.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canEnd, endNeedsConfirm, generalSlotOffer, isSlotBusyRefusal, isStalled, machineNotes, minutesSince, parsePlaceBoard, placeLabel, placeStatus,
  type Place, type PlaceBoard, type PlaceMission,
} from './places';

const NOW = 2_000_000_000;
const MIN = 60_000;

const mission = (over: Partial<PlaceMission> = {}): PlaceMission => ({
  id: 'm-old', agent: 'Jarvis', title: 'Plan', project: null, startedAt: NOW - 30 * MIN, lastActivityAt: NOW - 12 * MIN,
  idleSince: NOW - 12 * MIN, waitingOnWork: false, ...over,
});
const place = (over: Partial<Place> = {}): Place => ({
  id: 'g', kind: 'general', state: 'idle', since: NOW - 12 * MIN, lock: null, mission: mission(), hidden: false, ...over,
});
const board = (g: Place): PlaceBoard => ({ mode: 'slots', computedAt: NOW, generalIdleLimitMs: 10 * MIN, places: [g] });

test('labels: G, W1, W2, W3', () => {
  assert.deepEqual((['g', 'w1', 'w2', 'w3'] as const).map(placeLabel), ['G', 'W1', 'W2', 'W3']);
});

test('the state line: free, working, idle with minutes, waiting on workers, locked by cause', () => {
  assert.equal(placeStatus(place({ state: 'free', mission: null }), NOW).key, 'cockpit.places.state.free');
  assert.equal(placeStatus(place({ state: 'working' }), NOW).key, 'cockpit.places.state.working');
  assert.deepEqual(placeStatus(place(), NOW), { key: 'cockpit.places.state.idle', vars: { minutes: 12 } });
  assert.equal(placeStatus(place({ mission: mission({ waitingOnWork: true }) }), NOW).key, 'cockpit.places.state.waiting',
    'wrong variant: a General waiting on its workers reads as merely idle');
  assert.equal(placeStatus(place({ mission: null, since: null }), NOW).key, 'cockpit.places.state.taken');
  assert.equal(placeStatus(place({ state: 'locked', mission: null, lock: { cause: 'over_limit', reason: null } }), NOW).key, 'cockpit.places.lock.over_limit');
  // C1a (App-Test 8): a slot its broker locked names itself and the reason, not just "Locked".
  assert.deepEqual(
    placeStatus(place({ id: 'w3', state: 'locked', mission: null, lock: { cause: 'locked', reason: 'a process ran outside its job' } }), NOW),
    { key: 'cockpit.places.lock.lockedWith', vars: { place: 'W3', reason: 'a process ran outside its job' } },
  );
  assert.equal(placeStatus(place({ state: 'locked', mission: null, lock: { cause: 'locked', reason: null } }), NOW).key, 'cockpit.places.lock.locked');
});

test('a worker silent past the limit reads "silent" with its minutes, and only while working (wrong: shown as working)', () => {
  const silent = place({ id: 'w1', kind: 'worker', state: 'working', mission: mission({ idleSince: null, stalledSince: NOW - 14 * MIN }) });
  assert.equal(isStalled(silent), true);
  assert.deepEqual(placeStatus(silent, NOW), { key: 'cockpit.places.state.silent', vars: { minutes: 14 } });
  const moving = place({ id: 'w1', kind: 'worker', state: 'working', mission: mission({ idleSince: null, stalledSince: null }) });
  assert.equal(isStalled(moving), false);
  assert.equal(placeStatus(moving, NOW).key, 'cockpit.places.state.working');
  // An older daemon sends no field: plain working.
  assert.equal(isStalled(place({ state: 'working' })), false);
  assert.equal(isStalled(place({ state: 'idle', mission: mission({ stalledSince: NOW - 20 * MIN }) })), false);
});

test('minutes are whole and never negative (a browser clock ahead of the daemon)', () => {
  assert.equal(minutesSince(NOW - 90_000, NOW), 1);
  assert.equal(minutesSince(NOW + 5_000, NOW), 0);
  assert.equal(minutesSince(null, NOW), null);
});

test('End asks first while a turn runs or workers are out; a free or hidden place has no End', () => {
  assert.equal(endNeedsConfirm(place({ state: 'working' })), true);
  assert.equal(endNeedsConfirm(place({ mission: mission({ waitingOnWork: true }) })), true);
  assert.equal(endNeedsConfirm(place()), false, 'wrong variant: an idle session with nothing out asks anyway');
  assert.equal(canEnd(place({ state: 'free', mission: null })), false);
  assert.equal(canEnd(place({ mission: null, hidden: true })), false, 'wrong variant: someone else\'s mission can be ended from the bar');
  assert.equal(canEnd(place()), true);
});

test('the General-slot offer: end an idle older session, name a busy one, nothing for our own', () => {
  assert.equal(generalSlotOffer(board(place()), 'm-new')?.kind, 'end_and_retry');
  const working = generalSlotOffer(board(place({ state: 'working' })), 'm-new');
  assert.deepEqual(working && working.kind === 'busy' ? working.working : null, true);
  const waiting = generalSlotOffer(board(place({ mission: mission({ waitingOnWork: true }) })), 'm-new');
  assert.equal(waiting?.kind, 'busy', 'wrong variant: a General waiting on workers is offered to be ended');
  assert.equal(generalSlotOffer(board(place()), 'm-old'), null, 'wrong variant: the conversation is offered to end itself');
  assert.equal(generalSlotOffer(board(place({ state: 'free', mission: null })), 'm-new'), null);
  assert.equal(generalSlotOffer(null, null), null);
});

test('a slot refusal is read from the refusal code, nothing else', () => {
  assert.equal(isSlotBusyRefusal({ error: 'x', code: 'launch_deferred', refusal: 'slot_busy' }), true);
  assert.equal(isSlotBusyRefusal({ error: 'x', code: 'launch_deferred', refusal: 'fence_wrap_failed' }), false);
  assert.equal(isSlotBusyRefusal(null), false);
});

test('a board in an unknown shape is dropped, not half-read', () => {
  assert.equal(parsePlaceBoard({ mode: 'slots', places: [{ id: 'w9', state: 'free' }] }), null);
  assert.equal(parsePlaceBoard({ mode: 'other', places: [] }), null);
  assert.equal(parsePlaceBoard({ mode: 'count', computedAt: NOW, generalIdleLimitMs: 0, places: [place()] })?.places.length, 1);
});

test('the machine notes: Docker window and little free memory (plan 4.6)', () => {
  const board = (machine: unknown) => parsePlaceBoard({ mode: 'slots', computedAt: NOW, generalIdleLimitMs: 0, places: [place()], machine });
  assert.deepEqual(machineNotes(board({ dockerWindow: true, freeRamMb: 8000 })), [{ key: 'cockpit.places.dockerWindow' }]);
  assert.deepEqual(machineNotes(board({ dockerWindow: false, freeRamMb: 1024 })), [{ key: 'cockpit.places.lowMemory', vars: { gb: '1.0' } }]);
  assert.deepEqual(machineNotes(board({ dockerWindow: false, freeRamMb: 4000 })), []);
  // An older daemon, or a block out of shape: no note, the board stays.
  assert.deepEqual(machineNotes(board(undefined)), []);
  assert.equal(board({ dockerWindow: 'yes', freeRamMb: 1 })?.places.length, 1);
  assert.deepEqual(machineNotes(board({ dockerWindow: 'yes', freeRamMb: 1 })), []);
});
