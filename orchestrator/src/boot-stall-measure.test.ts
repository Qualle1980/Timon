/**
 * Synthetic large-home event-loop gap measurement for the post-listen
 * candidates. Never reads a live home. Reports the longest gap per candidate.
 *
 * `npm test -- --test-concurrency=2 src/boot-stall-measure.test.ts`
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const HOME = mkdtempSync(join(tmpdir(), 'timon-boot-stall-'));
process.env.TIMON_HOME = HOME;
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/no-load-gate.js');

const { dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { reconcileOrphanedTasks } = await import('./dispatcher.js');
const { reconcileUnchainedTasks } = await import('./task-chain.js');
const { reconcileLandedIntegrations } = await import('./integration-landing.js');
const { reconcileStaleWorktrees } = await import('./worktree-gc.js');
const { readFirstViewData } = await import('./boot-workspace.js');
const { startEventLoopStallLog } = await import('./event-loop-stall.js');

const MISSIONS = 800;
const EVENTS_PER = 6;
const PAYLOAD = JSON.stringify({
  type: 'text',
  text: 'x'.repeat(8_000),
  blocks: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo '.repeat(200) } }],
});
const PROJECTS = 40;
const NOTES = 400;

function measureGap(name: string, work: () => void | Promise<void>): Promise<{ name: string; maxGapMs: number; workMs: number }> {
  return new Promise((resolve, reject) => {
    let maxGap = 0;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      const gap = now - last;
      last = now;
      if (gap > maxGap) maxGap = gap;
    }, 20);
    const started = Date.now();
    Promise.resolve()
      .then(() => work())
      .then(() => new Promise<void>((r) => setTimeout(r, 60)))
      .then(() => {
        clearInterval(timer);
        resolve({ name, maxGapMs: maxGap, workMs: Date.now() - started });
      })
      .catch((err) => {
        clearInterval(timer);
        reject(err);
      });
  });
}

test('seed a synthetic large home and measure post-listen candidates', async (t) => {
  t.after(() => { try { rmSync(HOME, { recursive: true, force: true }); } catch { /* ignore */ } });

  upsertAgent({
    name: '_main',
    system_prompt: 'General.',
    config: { cwd: HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });

  for (let p = 0; p < PROJECTS; p++) {
    dbApi.upsertProject(`proj-${p}`, { name: `Project ${p}`, color: '#336699' });
  }

  const vault = join(HOME, 'vault');
  mkdirSync(vault, { recursive: true });
  for (let n = 0; n < NOTES; n++) {
    const dir = join(vault, `folder-${n % 20}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `note-${n}.md`), `# Note ${n}\n\n${'paragraph '.repeat(80)}\n`);
  }

  const seedStarted = Date.now();
  for (let i = 0; i < MISSIONS; i++) {
    const id = randomUUID();
    dbApi.createMission(id, '_main', `synthetic mission ${i} ${'brief '.repeat(20)}`, { channel: 'web' });
    for (let e = 0; e < EVENTS_PER; e++) {
      dbApi.insertEvent(id, e % 2 === 0 ? 'user' : 'assistant', JSON.parse(PAYLOAD) as unknown);
    }
    if (i > 0 && i % 100 === 0) await new Promise<void>((r) => setImmediate(r));
  }
  console.log(`[measure] seeded missions=${MISSIONS} events=${MISSIONS * EVENTS_PER} projects=${PROJECTS} notes=${NOTES} seedMs=${Date.now() - seedStarted}`);

  const results: { name: string; maxGapMs: number; workMs: number }[] = [];

  results.push(await measureGap('mission-search:full-with-yields', async () => {
    let guard = 0;
    for (;;) {
      const r = dbApi.reindexMissionSearch(500);
      if (r.done || guard++ > 400) break;
      await new Promise<void>((res) => setTimeout(res, 5));
    }
  }));

  results.push(await measureGap('mission-search:one-batch', () => {
    dbApi.reindexMissionSearch(500);
  }));

  results.push(await measureGap('reconcile:orphaned-tasks', () => reconcileOrphanedTasks(0)));
  results.push(await measureGap('reconcile:unchained-tasks', () => reconcileUnchainedTasks()));
  results.push(await measureGap('reconcile:landed-integrations', () => reconcileLandedIntegrations()));
  results.push(await measureGap('reconcile:stale-worktrees', () => reconcileStaleWorktrees()));
  results.push(await measureGap('first-view:read', () => { readFirstViewData(); }));

  results.push(await measureGap('listTasks:all', () => { dbApi.listTasks(); }));
  results.push(await measureGap('listTasks:IN_PROGRESS', () => { dbApi.listTasks('IN_PROGRESS'); }));

  // Simulate death-signal style reads: last events of many missions with large payloads.
  const missionIds = dbApi.listLatestMissionCandidates('_main', null, 200).map((m) => m.id);
  results.push(await measureGap('detectMissionDeathSignal:200', () => {
    for (const id of missionIds) dbApi.detectMissionDeathSignal(id);
  }));

  // Stall monitor names a marked step during a deliberate busy stretch.
  const named: string[] = [];
  const stall = startEventLoopStallLog({
    thresholdMs: 40,
    intervalMs: 20,
    log: (line) => named.push(line),
  });
  stall.mark('reconcile:orphaned-tasks');
  const busyUntil = Date.now() + 100;
  while (Date.now() < busyUntil) { /* busy */ }
  await new Promise((r) => setTimeout(r, 50));
  stall.stop();
  assert.ok(named.some((l) => l.includes('step=reconcile:orphaned-tasks')), named.join('\n'));

  for (const r of results) {
    console.log(`[measure] ${r.name} maxGapMs=${r.maxGapMs} workMs=${r.workMs}`);
  }
  const worst = results.reduce((a, b) => (a.maxGapMs >= b.maxGapMs ? a : b));
  console.log(`[measure] worst=${worst.name} maxGapMs=${worst.maxGapMs}`);
  assert.ok(results.length >= 5);
});
