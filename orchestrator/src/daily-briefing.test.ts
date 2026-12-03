/**
 * The daily briefing (`daily-briefing.ts`): one per day, a broken source says "not available"
 * instead of "nothing", nothing happens while it is off, and only a person reads it over HTTP.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';

const { dbApi } = await import('./db.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');
const {
  BRIEFING_LATEST_KEY, briefingDue, briefingSummary, briefingWatchList, collectBriefing, latestBriefing, localDay, runDailyBriefing,
} = await import('./daily-briefing.js');
const { recentVaultNotes } = await import('./vault-map.js');
const { registerBriefingRoutes } = await import('./plugins-bundled/general/briefing-routes.js');

type Sources = NonNullable<NonNullable<Parameters<typeof runDailyBriefing>[1]>['sources']>;

function sources(over: Partial<Sources> = {}): Sources {
  const none = async () => ({ count: 0, items: [] });
  return { approvals: none, blocked: none, missions: none, projects: none, upstream: none, vault: none, ...over };
}

function briefingOn(on: boolean): void {
  setSetting('TIMON_BRIEFING', on ? 'true' : 'false');
  invalidateSettingsCache();
}

function reset(): void {
  dbApi.deleteSetting(BRIEFING_LATEST_KEY);
}

/** 10:00 local time on a fixed day, so the morning hour never decides by accident. */
function at(day: number, hour = 10): number {
  return new Date(2026, 11, day, hour, 0, 0).getTime();
}

test('a source that fails reads "not available", never as nothing new', async () => {
  const b = await collectBriefing(at(1) - 1000, at(1), sources({
    blocked: async () => ({ count: 2, items: ['one', 'two'] }),
    vault: async () => { throw new Error('no vault configured'); },
  }));
  const blocked = b.sections.find((s) => s.key === 'blocked');
  const vault = b.sections.find((s) => s.key === 'vault');
  assert.deepEqual(blocked, { key: 'blocked', ok: true, count: 2, items: ['one', 'two'] });
  assert.equal(vault?.ok, false);
  assert.equal(vault?.error, 'no vault configured');
  const summary = briefingSummary(b);
  assert.match(summary, /blocked tasks: 2/);
  assert.match(summary, /new vault notes: not available/);
  assert.doesNotMatch(summary, /new vault notes: 0/);
});

test('two starts on the same day make one briefing, the next day a new one', async () => {
  reset();
  const first = await runDailyBriefing(at(2), { sources: sources() });
  assert.ok(first);
  assert.equal(first.day, localDay(at(2)));
  const second = await runDailyBriefing(at(2, 15), { sources: sources() });
  assert.equal(second, null, 'the second start of the day makes no briefing');
  assert.equal(latestBriefing()?.createdAt, at(2));
  const notes = dbApi.listActiveNotificationsByAnchorPrefix(`briefing:${localDay(at(2))}`, 'report');
  assert.equal(notes.length, 1, 'one notification for the day');
  const next = await runDailyBriefing(at(3), { sources: sources() });
  assert.equal(next?.day, localDay(at(3)));
  assert.equal(next?.since, at(2), 'the next briefing covers the time since the previous one');
});

test('a forced briefing is made even when today\'s exists', async () => {
  reset();
  await runDailyBriefing(at(4), { sources: sources() });
  const forced = await runDailyBriefing(at(4, 12), { force: true, sources: sources() });
  assert.equal(forced?.createdAt, at(4, 12));
});

test('the look back is at most a week, even after a long pause', async () => {
  reset();
  await runDailyBriefing(at(1), { sources: sources() });
  const later = await runDailyBriefing(at(20), { sources: sources() });
  assert.equal(later?.since, at(20) - 7 * 24 * 60 * 60 * 1000);
});

test('the briefing is due only when on, not yet made today, and at start or after the morning hour', async () => {
  reset();
  briefingOn(false);
  assert.equal(briefingDue(at(5), true), false, 'off: never due');
  briefingOn(true);
  try {
    assert.equal(briefingDue(at(5), true), true, 'on, at start');
    assert.equal(briefingDue(at(5, 3), false), false, 'a running daemon waits for the morning');
    assert.equal(briefingDue(at(5, 3), true), true, 'a start at night makes it');
    assert.equal(briefingDue(at(5, 6), false), true, 'a running daemon makes it in the morning');
    await runDailyBriefing(at(5), { sources: sources() });
    assert.equal(briefingDue(at(5, 11), true), false, 'made today: not due again');
  } finally {
    briefingOn(false);
  }
});

test('vault notes changed since the last briefing are listed, newest first', () => {
  const root = mkdtempSync(join(tmpdir(), 'briefing-vault-'));
  mkdirSync(join(root, 'General'));
  writeFileSync(join(root, 'General', 'old.md'), '# Old note\n');
  writeFileSync(join(root, 'General', 'new.md'), '# New note\n');
  writeFileSync(join(root, 'newer.md'), '# Newer note\n');
  const old = new Date(2026, 10, 1);
  utimesSync(join(root, 'General', 'old.md'), old, old);
  const since = new Date(2026, 11, 1).getTime();
  const mid = new Date(2026, 11, 2);
  utimesSync(join(root, 'General', 'new.md'), mid, mid);
  const late = new Date(2026, 11, 3);
  utimesSync(join(root, 'newer.md'), late, late);
  const notes = recentVaultNotes(root, since);
  assert.deepEqual(notes.map((n) => n.path.replace(/\\/g, '/')), ['newer.md', 'General/new.md']);
});

type Who = { kind: 'session' | 'device' | 'api-token' | 'daemon-token' } | null;

async function call(who: Who, method: 'GET' | 'POST', path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (who) {
      (req as unknown as { auth: unknown }).auth = {
        kind: who.kind, user: { id: 'person-1', email: 'person-1@x', role: 'admin' }, isSuperadmin: false,
      };
    }
    next();
  });
  registerBriefingRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((done) => server.once('listening', () => done()));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  } finally {
    server.close();
  }
}

test('only a signed-in person reads the briefing; anonymous and token requests are refused', async () => {
  reset();
  await runDailyBriefing(at(6), { sources: sources() });
  for (const who of [null, { kind: 'daemon-token' as const }, { kind: 'api-token' as const }]) {
    const get = await call(who, 'GET', '/api/briefing');
    assert.equal(get.status, 403, `GET refused for ${who?.kind ?? 'anonymous'}`);
    const run = await call(who, 'POST', '/api/briefing/run');
    assert.equal(run.status, 403, `POST refused for ${who?.kind ?? 'anonymous'}`);
  }
  const ok = await call({ kind: 'session' }, 'GET', '/api/briefing');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.enabled, false);
  assert.equal((ok.body.briefing as { day: string }).day, localDay(at(6)));
});

test('the releases section is left out while nothing is watched, and says not available when GitHub fails', async () => {
  const off = await collectBriefing(at(7) - 1000, at(7), sources({ upstream: async () => null }));
  assert.equal(off.sections.some((s) => s.key === 'upstream'), false, 'no watched repository: no section');
  const failed = await collectBriefing(at(7) - 1000, at(7), sources({ upstream: async () => { throw new Error('GitHub could not be read'); } }));
  const section = failed.sections.find((s) => s.key === 'upstream');
  assert.equal(section?.ok, false);
  assert.match(briefingSummary(failed), /new releases: not available/);
});

test('the watch list keeps valid owner/name entries only, once each, at most ten', () => {
  setSetting('TIMON_BRIEFING_WATCH', 'ai-timon/timon, anthropics/claude-code ai-timon/timon,../x,a/b/c,' + Array.from({ length: 12 }, (_, i) => `o/r${i}`).join(','));
  invalidateSettingsCache();
  try {
    const list = briefingWatchList();
    assert.deepEqual(list.slice(0, 2), ['ai-timon/timon', 'anthropics/claude-code']);
    assert.equal(list.length, 10);
    assert.ok(!list.includes('../x') && !list.includes('a/b/c'));
  } finally {
    setSetting('TIMON_BRIEFING_WATCH', '');
    invalidateSettingsCache();
  }
});
