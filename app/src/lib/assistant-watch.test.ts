import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssistantWatch, isNewNotice, type AssistantWatchDeps } from './assistant-watch';
import type { TerminalAssistant } from './terminal-web';

const settle = () => new Promise((resolve) => setImmediate(resolve));
const claude = (id: string | null): TerminalAssistant => ({ name: 'Claude', autoOpen: true, notice: id ? { id, text: 'look' } : null });

function fake() {
  const world = { answer: claude('1') as TerminalAssistant | null, fail: false, visible: true, seen: null as string | null, asked: 0, timers: 0 };
  let tick = () => {};
  let visibility = () => {};
  let elsewhere = () => {};
  const deps: AssistantWatchDeps = {
    fetch: async () => { world.asked += 1; if (world.fail) throw new Error('down'); return world.answer; },
    visible: () => world.visible,
    onVisibility: (l) => { visibility = l; return () => { visibility = () => {}; }; },
    readSeen: () => world.seen,
    writeSeen: (id) => { world.seen = id; },
    onSeenElsewhere: (l) => { elsewhere = l; return () => {}; },
    every: (run) => { world.timers += 1; tick = run; return () => { world.timers -= 1; tick = () => {}; }; },
  };
  return { world, watch: createAssistantWatch(deps), tick: () => tick(), show: () => visibility(), other: () => elsewhere() };
}

test('a notice is new until its id was seen; a removed one is nothing', () => {
  assert.equal(isNewNotice({ id: '1', text: 'a' }, null), true);
  assert.equal(isNewNotice({ id: '1', text: 'a' }, '1'), false);
  assert.equal(isNewNotice({ id: '2', text: 'a' }, '1'), true);
  assert.equal(isNewNotice(null, '1'), false);
  assert.equal(isNewNotice(undefined, null), false);
});

test('several top bars share one timer, which stops with the last of them', async () => {
  const f = fake();
  const a = f.watch.subscribe(() => {});
  const b = f.watch.subscribe(() => {});
  await settle();
  assert.equal(f.world.timers, 1);
  assert.equal(f.world.asked, 1);
  a();
  assert.equal(f.world.timers, 1);
  b();
  assert.equal(f.world.timers, 0);
});

test('a hidden page does not ask, and asks at once when shown again', async () => {
  const f = fake();
  f.watch.subscribe(() => {});
  await settle();
  f.world.visible = false;
  f.show();
  assert.equal(f.world.timers, 0);
  assert.equal(f.world.asked, 1);
  f.world.visible = true;
  f.show();
  await settle();
  assert.equal(f.world.asked, 2);
  assert.equal(f.world.timers, 1);
});

test('new, seen, seen in another window, removed; a failed poll changes nothing', async () => {
  const f = fake();
  let renders = 0;
  f.watch.subscribe(() => { renders += 1; });
  await settle();
  const fresh = () => isNewNotice(f.watch.snapshot().assistant?.notice, f.watch.snapshot().seenId);
  assert.equal(fresh(), true);
  const before = renders;
  f.tick();
  await settle();
  f.world.fail = true;
  f.tick();
  await settle();
  assert.equal(renders, before);
  f.world.fail = false;
  f.watch.markSeen('1');
  assert.equal(fresh(), false);
  f.world.answer = claude('2');
  f.tick();
  await settle();
  assert.equal(fresh(), true);
  f.world.seen = '2';
  f.other();
  assert.equal(fresh(), false);
  f.world.answer = claude(null);
  f.tick();
  await settle();
  assert.equal(fresh(), false);
});
