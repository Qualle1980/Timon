/**
 * P09: idle machines make no model call nobody asked for.
 *
 * Drives the real timers and call sites with a fake clock and a counting
 * host.spawn — never a mock of backgroundCallAllowed. PATH has no provider
 * CLIs; host.spawn stays locked for the whole file.
 */
import './test-home.js';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_DENIED_BACKENDS = '';
// Keep one-shot kill timers short so a stray handle cannot pin the file for
// the default 300 s TIMON_SUMMARY_TIMEOUT_MS.
process.env.TIMON_SUMMARY_TIMEOUT_MS = '2000';
delete process.env.TIMON_BACKGROUND_MODEL_CALLS;

// No real provider CLI on PATH for this whole file.
const pathParts = (process.env.PATH ?? '').split(/[;:]/).filter((p) => {
  const lower = p.toLowerCase();
  return !/codex|claude|grok|opencode|hermes/.test(lower);
});
process.env.PATH = pathParts.join(process.platform === 'win32' ? ';' : ':');

const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');
await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/claude-provider.js');

const { getHost } = await import('./host/index.js');
const host = getHost();
const originalSpawn = host.spawn;
let spawnCount = 0;
host.spawn = ((..._args: Parameters<typeof host.spawn>) => {
  spawnCount += 1;
  const child = new EventEmitter() as ReturnType<typeof originalSpawn>;
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: (enc: BufferEncoding) => void };
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: (enc: BufferEncoding) => void };
  stdout.setEncoding = () => { /* stream-compatible stub */ };
  stderr.setEncoding = () => { /* stream-compatible stub */ };
  Object.assign(child, {
    pid: 90_000 + spawnCount,
    stdin: { write() { return true; }, end() { /* */ }, destroyed: false },
    stdout,
    stderr,
    kill() { return true; },
    exitCode: null,
  });
  queueMicrotask(() => {
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
  });
  return child;
}) as typeof host.spawn;

after(() => {
  // Never put the real spawn back while something may still replay.
  host.spawn = ((..._args: Parameters<typeof host.spawn>) => {
    throw new Error('host.spawn stays locked after background-model-calls.test.ts');
  }) as typeof host.spawn;
});

const {
  BACKGROUND_MODEL_REASONS,
  parseBackgroundModelCalls,
  backgroundCallAllowed,
  backgroundCallMade,
  backgroundCallUnknown,
  listBackgroundModelCallCounts,
  recordOneShotProviderMove,
  listOneShotProviderMoves,
  backgroundCallDay,
} = await import('./background-model-calls.js');
const { invalidateSettingsCache, setSetting, resolve } = await import('./settings.js');
const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { registerRoutes: registerSettingsRoutes } = await import('./plugins-bundled/settings/routes.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { hashSessionToken, SESSION_COOKIE } = await import('./users/session.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { registerRoutes: registerMemoryRoutes } = await import('./plugins-bundled/memory/routes.js');
const { registerRoutes: registerDreamRoutes } = await import('./plugins-bundled/dreams/routes.js');

function allow(raw: string | null): void {
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', raw);
  invalidateSettingsCache();
}

beforeEach(() => {
  spawnCount = 0;
  allow('');
  setSetting('TIMON_DREAM_ENABLED', '1');
  setSetting('TIMON_SCORE_ENABLED', '1');
  setSetting('TIMON_MEMORY_SYNTH_ENABLED', '1');
  setSetting('TIMON_FACT_CAPTURE_ENABLED', '1');
  setSetting('TIMON_DREAM_SPACING_MS', '0');
  setSetting('TIMON_SCORE_SPACING_MS', '0');
  setSetting('TIMON_MEMORY_SYNTH_SPACING_MS', '0');
  setSetting('TIMON_DREAM_HOUR', '0');
  setSetting('TIMON_DREAM_WINDOW_H', '24');
  setSetting('TIMON_SCORE_HOUR', '0');
  setSetting('TIMON_SCORE_WINDOW_H', '24');
  setSetting('TIMON_MEMORY_SYNTH_HOUR', '0');
  setSetting('TIMON_MEMORY_SYNTH_WINDOW_H', '24');
  setSetting('TIMON_SUMMARY_TIMEOUT_MS', '2000');
  invalidateSettingsCache();
});

test('parse: empty and unreadable allow none', () => {
  assert.equal(parseBackgroundModelCalls('').size, 0);
  assert.equal(parseBackgroundModelCalls('   ').size, 0);
  assert.equal(parseBackgroundModelCalls(' , , ').size, 0);
  assert.equal(parseBackgroundModelCalls(null).size, 0);
  assert.equal(parseBackgroundModelCalls(undefined).size, 0);
  assert.equal(parseBackgroundModelCalls(42).size, 0);
  assert.equal(parseBackgroundModelCalls({}).size, 0);
});

test('parse: known reasons only; default setting is empty', () => {
  assert.deepEqual([...parseBackgroundModelCalls('dream_improve, mission_title, nope')].sort(), [
    'dream_improve', 'mission_title',
  ]);
  assert.equal(resolve('TIMON_BACKGROUND_MODEL_CALLS')?.def.default, '');
  assert.equal(resolve('TIMON_BACKGROUND_MODEL_CALLS')?.value, '');
});

test('unreadable resolved value allows none', () => {
  allow('@@@');
  const now = Date.parse('2099-01-02T00:00:00.000Z');
  assert.equal(backgroundCallAllowed('dream_improve', now), false);
  const row = listBackgroundModelCallCounts(backgroundCallDay(now)).find((r) => r.reason === 'dream_improve');
  assert.ok(row);
  assert.equal(row!.refused, 1);
  assert.equal(row!.allowed, 0);
});

test('each reason alone allowed makes only its allow bump', () => {
  for (const reason of BACKGROUND_MODEL_REASONS) {
    allow(reason);
    for (const other of BACKGROUND_MODEL_REASONS) {
      const ok = backgroundCallAllowed(other);
      assert.equal(ok, other === reason, `${reason} vs ${other}`);
    }
  }
});

test('refusals log once per reason and day; unknown is separate from made', () => {
  allow('');
  // Isolated calendar day so earlier tests' bumps do not accumulate here.
  const now = Date.parse('2099-06-15T12:00:00.000Z');
  const day = backgroundCallDay(now);
  const warns: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(' '));
  };
  try {
    assert.equal(backgroundCallAllowed('librarian', now), false);
    assert.equal(backgroundCallAllowed('librarian', now), false);
    const row = listBackgroundModelCallCounts(day).find((r) => r.reason === 'librarian');
    assert.equal(row?.refused, 2);
    assert.equal(
      warns.filter((w) => w.includes('refused librarian') && w.includes(day)).length,
      1,
      'refusal is logged once per reason and day',
    );
    backgroundCallUnknown('librarian', now);
    backgroundCallMade('fact_capture', now);
    const again = listBackgroundModelCallCounts(day);
    assert.equal(again.find((r) => r.reason === 'librarian')?.unknown, 1);
    assert.equal(again.find((r) => r.reason === 'librarian')?.made ?? 0, 0);
    assert.equal(again.find((r) => r.reason === 'fact_capture')?.made, 1);
  } finally {
    console.warn = originalWarn;
  }
});

test('one-shot provider move is recorded with from/to', () => {
  recordOneShotProviderMove('summary-remote', 'claude', 'acme.agent');
  const moves = listOneShotProviderMoves(5);
  assert.ok(moves.some((m) => m.from_backend === 'summary-remote' && m.to_backend === 'claude'));
});

test('a person-requested summary still works without the allow list', async () => {
  allow('');
  const { summarizeMission } = await import('./summary.js');
  const id = 'bg-summary-person-0001';
  dbApi.createMission(id, 'witness', 'Please summarize the release plan for Q3.');
  dbApi.insertEvent(id, 'user', { message: { content: 'Please summarize the release plan for Q3.' } });
  dbApi.insertEvent(id, 'assistant', { message: { content: 'We ship in September.' } });
  // Without a working provider the one-shot fails — but it must be *attempted*
  // (spawn counted), proving the person path is not gated.
  const before = spawnCount;
  await assert.rejects(() => summarizeMission(id, { force: true }));
  assert.ok(spawnCount > before, 'person summary reached the provider path');
});

test('agent token cannot change TIMON_BACKGROUND_MODEL_CALLS', async () => {
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: 'test-daemon', required: true }));
  app.use(express.json());
  registerSettingsRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    allow('');
    const admin = createTestAccount(dbApi, {
      email: 'bg-admin@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true,
    });
    dbApi.createSession({
      userId: admin.id, tokenHash: hashSessionToken('bg-admin-session'), expiresAt: Date.now() + 60_000,
    });
    const person = await fetch(`${base}/api/settings/TIMON_BACKGROUND_MODEL_CALLS`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=bg-admin-session` },
      body: JSON.stringify({ value: 'dream_improve' }),
    });
    assert.equal(person.status, 200);
    invalidateSettingsCache();
    assert.equal(resolve('TIMON_BACKGROUND_MODEL_CALLS')?.value, 'dream_improve');

    allow('');
    dbApi.createMission('mission-bg-lift-0001', 'witness', 'try lift', undefined, admin.id);
    const raw = issueMissionApiToken('mission-bg-lift-0001');
    const agent = await fetch(`${base}/api/settings/TIMON_BACKGROUND_MODEL_CALLS`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}` },
      body: JSON.stringify({ value: 'dream_improve' }),
    });
    assert.equal(agent.status, 403);
    invalidateSettingsCache();
    assert.equal(resolve('TIMON_BACKGROUND_MODEL_CALLS')?.value, '');

    const daemon = await fetch(`${base}/api/settings/TIMON_BACKGROUND_MODEL_CALLS`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer test-daemon' },
      body: JSON.stringify({ value: 'librarian' }),
    });
    assert.equal(daemon.status, 403);
  } finally {
    server.close();
  }
});

test('route lists today counters', async () => {
  allow('');
  backgroundCallAllowed('mission_title');
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: 'test-daemon', required: true }));
  app.use(express.json());
  registerMemoryRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const admin = createTestAccount(dbApi, {
      email: 'bg-stats@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true,
    });
    dbApi.createSession({
      userId: admin.id, tokenHash: hashSessionToken('bg-stats-session'), expiresAt: Date.now() + 60_000,
    });
    const res = await fetch(`${base}/api/background-model-calls`, {
      headers: { cookie: `${SESSION_COOKIE}=bg-stats-session` },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as {
      day: string;
      counts: Array<{ reason: string; refused: number }>;
      moves: unknown[];
    };
    assert.equal(body.day, backgroundCallDay());
    assert.ok(body.counts.some((c) => c.reason === 'mission_title' && c.refused >= 1));
    assert.ok(Array.isArray(body.moves));
  } finally {
    server.close();
  }
});

test('a mission starts none of the passes a person asks for, and reads no provider move', async () => {
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: 'test-daemon', required: true }));
  app.use(express.json());
  registerMemoryRoutes(app);
  registerDreamRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const admin = createTestAccount(dbApi, {
      email: 'bg-pass@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true,
    });
    const launcher = createTestAccount(dbApi, { email: 'bg-launcher@example.com', name: 'Launcher', passwordHash: 'unused' });
    grantTestPermissions(dbApi, launcher.id, ['agents:manage', 'agents:read']);
    for (const [id, owner] of [['mission-bg-pass-admin', admin.id], ['mission-bg-pass-user', launcher.id], ['mission-bg-pass-none', undefined]] as const) {
      dbApi.createMission(id, 'witness', 'try a pass', undefined, owner);
      const authorization = `Bearer ${issueMissionApiToken(id)}`;
      for (const path of ['/api/projects/score', '/api/dreams/run', '/api/memory/backfill', '/api/memory/synthesize']) {
        const res = await fetch(`${base}${path}`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization }, body: JSON.stringify({ project: 'none', dryRun: true }),
        });
        assert.equal(res.status, 403, `${id} ${path}`);
      }
    }
    assert.equal(spawnCount, 0);
    recordOneShotProviderMove('claude', 'grok', 'another.agent');
    dbApi.createSession({ userId: launcher.id, tokenHash: hashSessionToken('bg-launcher-session'), expiresAt: Date.now() + 60_000 });
    const moves = async (headers: Record<string, string>) =>
      (await (await fetch(`${base}/api/background-model-calls`, { headers })).json() as { moves: unknown[] }).moves.length;
    assert.equal(await moves({ cookie: `${SESSION_COOKIE}=bg-launcher-session` }), 0);
    assert.ok(await moves({ authorization: 'Bearer test-daemon' }) > 0);
    const started = await fetch(`${base}/api/memory/synthesize`, { method: 'POST', headers: { authorization: 'Bearer test-daemon' } });
    assert.equal(started.status, 403, 'the daemon token is held by agents: no person asked');
    const person = await fetch(`${base}/api/memory/synthesize`, { method: 'POST', headers: { cookie: `${SESSION_COOKIE}=bg-launcher-session` } });
    assert.equal(person.status, 200, 'a signed-in person still starts a pass');
  } finally {
    server.close();
  }
});

test('simulated 24 h idle with every timer fired makes 0 provider calls', async () => {
  allow('');
  const { startDreamer } = await import('./dreaming.js');
  const { startProjectScorer } = await import('./memory-score.js');
  const { startMemorySynthesizer } = await import('./memory-synthesize.js');
  const { startMemoryCapture } = await import('./memory-capture.js');
  const { startLibrarian } = await import('./librarian.js');
  const { startMissionTitles } = await import('./mission-titles.js');
  const { askUnclosedTaskMission } = await import('./wake.js');

  let nowMs = Date.parse('2026-06-01T00:30:00.000Z');
  const timers: Array<{ ms: number; fn: () => void }> = [];
  const deps = {
    now: () => new Date(nowMs),
    setInterval: (fn: () => void, ms: number) => {
      timers.push({ ms, fn });
      return timers.length as unknown as ReturnType<typeof setInterval>;
    },
    clearInterval: (_id: ReturnType<typeof setInterval>) => { /* */ },
    tickMs: 30 * 60_000,
  };

  // Drive nightly jobs with the fake clock only. Do not startWake(): its real
  // setInterval would keep the process alive; closure is exercised directly.
  const stops = [
    startDreamer(deps),
    startProjectScorer(deps),
    startMemorySynthesizer(deps),
    startMemoryCapture(),
    startLibrarian(),
    startMissionTitles().stop,
  ];

  try {
    // Seed work that would fire model calls if the guard were absent.
    dbApi.upsertProject('idle-proj', { kind: 'product', status: 'active', speech: 'ship' });

    const before = spawnCount;
    // Advance 24 h in 30-minute steps; fire every registered timer each step.
    for (let step = 0; step < 48; step++) {
      nowMs += 30 * 60_000;
      for (const t of timers) t.fn();
    }
    // Event-driven hooks that would otherwise call a model.
    bus.emit('event', { kind: 'mission_complete', missionId: 'missing-idle', status: 'completed' });
    bus.emit('event', { kind: 'turn_complete', missionId: 'missing-idle', outcome: 'completed' });
    await askUnclosedTaskMission('missing-idle', async () => 'delivered');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(spawnCount, before, 'idle 24 h must not spawn a provider');
  } finally {
    for (const stop of stops) stop();
  }
});

test('every production oneShotPrompt / librarian / closure caller is guarded or explicitly non-background', () => {
  const srcRoot = dirname(fileURLToPath(import.meta.url));
  const files: string[] = [];
  function walk(dir: string): void {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.isDirectory()) {
        if (name.name === 'node_modules' || name.name === 'dist') continue;
        walk(p);
      } else if (name.name.endsWith('.ts') && !name.name.endsWith('.test.ts')) {
        files.push(p);
      }
    }
  }
  walk(srcRoot);

  /** Call sites that are person/task steps and must not use the background gate. */
  const nonBackground = new Set([
    join(srcRoot, 'summary.ts'), // oneShotPrompt definition + summarizeMission / switch
    join(srcRoot, 'memory-backfill.ts'), // HTTP person backfill only
    join(srcRoot, 'forge-conflicts.ts'), // POST .../forge-conflicts/:id/suggest, asked by a person
  ]);

  const backgroundFiles = new Set([
    join(srcRoot, 'dreaming.ts'),
    join(srcRoot, 'upstream-news.ts'),
    join(srcRoot, 'evaluation-judge.ts'),
    join(srcRoot, 'memory-capture.ts'),
    join(srcRoot, 'lessons.ts'),
    join(srcRoot, 'memory-score.ts'),
    join(srcRoot, 'memory-synthesize.ts'),
    join(srcRoot, 'mission-titles.ts'),
    join(srcRoot, 'librarian.ts'),
    join(srcRoot, 'wake.ts'),
    join(srcRoot, 'plugins-bundled', 'jobs', 'match.ts'),
    join(srcRoot, 'plugins-bundled', 'mail', 'triage.ts'),
  ]);

  const missing: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const callsOneShot = /\boneShotPrompt\s*\(/.test(text);
    const callsSpawnLibrarian = file.endsWith('librarian.ts') && /\bspawnAgent\s*\(/.test(text);
    const callsClosure = file.endsWith('wake.ts') && /\baskUnclosedTaskMission\b/.test(text);
    if (!callsOneShot && !callsSpawnLibrarian && !callsClosure) continue;
    if (nonBackground.has(file)) continue;
    if (backgroundFiles.has(file)) {
      if (!/\bbackgroundCallAllowed\s*\(/.test(text)) missing.push(file);
      continue;
    }
    // A new production file that calls oneShotPrompt must opt into the table.
    if (callsOneShot) missing.push(file);
  }
  assert.deepEqual(missing, [], `unguarded background callers:\n${missing.join('\n')}`);
});
