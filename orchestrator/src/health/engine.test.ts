/** The round of eight checks, the one notification when a check turns red, and the line in the morning briefing. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-health-engine-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
const { createHealthEngine } = await import('./engine.js');
const { HEALTH_RED_KEY, tellRed } = await import('./notify.js');
const { HEALTH_CHECKS } = await import('./types.js');
const { setHealthBriefingSource } = await import('../health-briefing.js');
const { collectBriefing, latestBriefing, refreshBriefingSection, runDailyBriefing, sectionsFor } = await import('../daily-briefing.js');
const { db, dbApi } = await import('../db.js');
type Deps = import('./engine.js').HealthDeps;
type Report = import('./types.js').HealthReport;
type Status = import('./types.js').HealthStatus;
type Id = import('./types.js').HealthCheckId;
test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const GB = 1024 ** 3;
const DAY = 86_400_000;
let clock = new Date(2026, 0, 20, 12).getTime();
const deps = (over: Partial<Deps> = {}): Deps => ({
  now: () => clock, pid: 1, beat: () => undefined,
  journal: async () => [{ e: 'start', t: clock - 3_600_000, pid: 1, boot: 0 }],
  brake: async () => null, watchedSince: () => clock - 3_600_000,
  disk: async () => ({ free: 100 * GB, total: 500 * GB }), freeMemory: () => 4 * GB,
  backup: async () => ({ by: 'night', reachable: true, newest: clock }),
  workday: () => ({ configured: false, runs: [] }),
  signIns: () => [{ id: 'a', name: 'A', main: true, signedIn: true }],
  dot: () => null, held: () => false, ...over,
});
const status = (r: Report): Record<Id, Status> => Object.fromEntries(r.checks.map((c) => [c.id, c.status])) as Record<Id, Status>;

test('a healthy install: eight checks, the beat first, green', async () => {
  const order: string[] = [];
  const engine = createHealthEngine(deps({
    beat: () => { order.push('beat'); },
    journal: async () => { order.push('read'); return [{ e: 'start', t: clock, pid: 1, boot: 0 }]; },
  }));
  assert.equal(engine.latest(), null);
  const [a, b] = await Promise.all([engine.run(), engine.run()]);
  assert.equal(a, b, 'two callers, one look');
  assert.deepEqual(order, ['beat', 'read']);
  assert.deepEqual(a.checks.map((c) => c.id), [...HEALTH_CHECKS]);
  assert.equal(a.worst, 'green');
  assert.equal(engine.latest(), a);
});

test('a check that throws or hangs is unknown, holds up nothing, and is not asked again while it hangs', async (t) => {
  // The engine's time limit does not keep the process alive, and here nothing else does.
  const alive = setInterval(() => undefined, 1_000);
  t.after(() => clearInterval(alive));
  let asked = 0;
  const engine = createHealthEngine(deps({
    limitMs: 50, disk: () => { asked += 1; return new Promise(() => undefined); },
    journal: async () => { throw new Error('unreadable'); }, signIns: () => { throw new Error('no'); },
  }));
  const first = status(await engine.run());
  assert.deepEqual([first.disk, first.restarts, first.stall, first.backup, first.signin, first.memory], ['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'green']);
  await engine.run();
  assert.equal(asked, 1);
  assert.equal(engine.latest()!.worst, 'unknown');
});

test('low memory, a lost sign-in and a silent mailbox need several looks in a row', async () => {
  let signedIn = false;
  let held = false;
  const okAt = clock;
  const engine = createHealthEngine(deps({
    freeMemory: () => GB / 2, signIns: () => [{ id: 'a', name: 'A', main: true, signedIn }],
    dot: () => ({ enabled: true, ready: true, lastOkAt: okAt, stopped: 0 }), held: () => held,
  }));
  const one = status(await engine.run());
  assert.deepEqual([one.memory, one.signin, one.dot], ['unknown', 'unknown', 'green']);
  assert.equal(status(await engine.run()).signin, 'red');
  signedIn = true;
  const three = status(await engine.run());
  assert.deepEqual([three.memory, three.signin], ['yellow', 'green']);
  held = true;
  for (let i = 0; i < 30; i += 1) await engine.run();
  assert.equal(status(engine.latest()!).dot, 'green', 'the mailbox rests during the end-of-day run');
  held = false;
  for (let i = 0; i < 4; i += 1) await engine.run();
  assert.equal(status(engine.latest()!).dot, 'yellow');
});

const report = (over: Partial<Record<Id, Status>>): Report => ({
  at: clock, worst: 'green',
  checks: HEALTH_CHECKS.map((id) => ({ id, status: over[id] ?? 'green', text: `${id} text`, message: { code: `health_${id}_x`, params: {} } })),
});

test('turning red is told once to the operator, and the card goes when it is over', () => {
  tellRed(report({ disk: 'red' }));
  assert.equal(dbApi.getAllSettings()[HEALTH_RED_KEY], undefined, 'nobody to tell yet: nothing is ticked off');
  const admin = dbApi.createUser({ email: 'a@example.com', name: 'A', passwordHash: 'x', source: 'test', isSuperadmin: true }).id;
  const cards = () => db.prepare(`SELECT owner_user_id, body, dismissed_at FROM notifications WHERE anchor LIKE 'health:%'`).all() as Array<{ owner_user_id: string; body: string; dismissed_at: number | null }>;
  const open = () => cards().filter((n) => n.dismissed_at === null).length;
  for (let i = 0; i < 3; i += 1) tellRed(report({ disk: 'red' }));
  assert.equal(cards().length, 1);
  assert.equal(cards()[0]!.owner_user_id, admin);
  assert.equal(cards()[0]!.body, 'disk text');
  tellRed(report({ disk: 'unknown' }));
  assert.equal(open(), 1, 'not measurable is not solved');
  tellRed(report({ disk: 'yellow' }));
  assert.equal(open(), 0);
  tellRed(report({ disk: 'red' }));
  assert.equal(cards().length, 1, 'back on the same day: already told');
  tellRed(report({}));
  clock += DAY;
  tellRed(report({ disk: 'red', backup: 'yellow' }));
  assert.equal(cards().length, 2, 'the next day it is news again; yellow never is');
});

test('the briefing: one line when all is well, details only for what is wrong, nothing when the module is off', async () => {
  const section = async () => (await collectBriefing(clock - DAY, clock)).sections.find((s) => s.key === 'health');
  assert.equal(await section(), undefined);
  setHealthBriefingSource(async () => report({ dot: 'off' }));
  const fine = (await section())!;
  assert.deepEqual([fine.count, fine.items], [0, ['everything is fine (7 checks)']]);
  assert.deepEqual(fine.structuredItems, [{ type: 'health_summary', worst: 'green', measured: 7, wrong: 0, unknown: 0 }]);
  setHealthBriefingSource(async () => report({ stall: 'unknown' }));
  assert.match((await section())!.items[0]!, /1 could not be measured/);
  setHealthBriefingSource(async () => report({ memory: 'yellow', backup: 'red' }));
  const wrong = (await section())!;
  assert.deepEqual(wrong.items, ['2 of 8 checks need a look', 'backup text', 'memory text'], 'the worst first');
  assert.equal(sectionsFor([wrong], 'somebody else').length, 0, 'about the install: only for its operator');
  setHealthBriefingSource(async () => { throw new Error('broken'); });
  assert.equal((await section())!.ok, false);
});

test("a later look brings the section of today's briefing up to date", async () => {
  setHealthBriefingSource(async () => report({}));
  await runDailyBriefing(clock, { force: true });
  setHealthBriefingSource(async () => report({ disk: 'red' }));
  assert.equal(await refreshBriefingSection('health', clock), true);
  assert.equal(latestBriefing()!.sections.find((s) => s.key === 'health')!.count, 1);
  setHealthBriefingSource(null);
});
