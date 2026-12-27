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
  BRIEFING_LATEST_KEY, briefingDue, briefingSummary, briefingWatchList, collectBriefing, latestBriefing, localDay, runDailyBriefing, startDailyBriefing,
} = await import('./daily-briefing.js');
const { getBriefingArchiveByDay, listBriefingArchive, markBriefingSeen, unseenBriefingForDay } = await import('./briefings-store.js');
const { releaseBootWork, resetBootWorkForTests } = await import('./deferred-boot.js');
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
  // The live inbox counts what waits: the notification no longer does.
  assert.doesNotMatch(summary, /blocked tasks/);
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

test('BUG 2026-12-27: the first start of the day does not make the briefing before the first view is ready', () => {
  reset();
  resetBootWorkForTests();
  briefingOn(true);
  const runs: number[] = [];
  const run = async (now: number) => { runs.push(now); };
  const stop = startDailyBriefing(run);
  try {
    assert.equal(runs.length, 0, 'the start goes first');
    releaseBootWork();
    assert.equal(runs.length, 1, 'then the briefing, without waiting for the morning hour');
    resetBootWorkForTests();
    startDailyBriefing(run)();
    releaseBootWork();
    assert.equal(runs.length, 1, 'a module stopped meanwhile makes none');
  } finally {
    stop();
    briefingOn(false);
    resetBootWorkForTests();
  }
});

test('the sections are read one after the other and let other work in between', async () => {
  let open = 0;
  let most = 0;
  const order: string[] = [];
  const slow = (name: string) => async () => {
    open += 1;
    most = Math.max(most, open);
    order.push(name);
    await new Promise((done) => setTimeout(done, 5));
    open -= 1;
    return { count: 0, items: [] };
  };
  await collectBriefing(at(1) - 1000, at(1), sources({ approvals: slow('approvals'), blocked: slow('blocked'), vault: slow('vault') }));
  assert.deepEqual(order, ['approvals', 'blocked', 'vault']);
  assert.equal(most, 1);
});

test('vault notes changed since the last briefing are listed, newest first', async () => {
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
  const notes = await recentVaultNotes(root, since);
  assert.deepEqual(notes.map((n) => n.path.replace(/\\/g, '/')), ['newer.md', 'General/new.md']);
  assert.deepEqual(notes.map((n) => n.title), ['Newer note', 'New note']);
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

test('reading the briefing records who reads it and in which language, for the read-aloud made ahead', async () => {
  const { briefingReader } = await import('./briefing-reader.js');
  await call({ kind: 'session' }, 'GET', '/api/briefing?locale=de');
  assert.equal(briefingReader()?.locale, 'de');
  await call({ kind: 'session' }, 'GET', '/api/briefing/unseen?locale=pt-BR');
  assert.equal(briefingReader()?.locale, 'pt-BR');
  await call({ kind: 'session' }, 'GET', '/api/briefing?locale=%3Cx%3E');
  assert.equal(briefingReader()?.locale, 'pt-BR');
});

test('a run writes the archive and archive routes mark seen without deleting', async () => {
  reset();
  const made = await runDailyBriefing(at(9), { sources: sources() });
  assert.ok(made);
  const archived = getBriefingArchiveByDay(made.day);
  assert.ok(archived);
  assert.equal(archived.createdAt, made.createdAt);
  assert.ok(unseenBriefingForDay(made.day));

  const list = await call({ kind: 'session' }, 'GET', '/api/briefing/archive');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.items));
  assert.ok((list.body.items as { day: string }[]).some((i) => i.day === made.day));

  const one = await call({ kind: 'session' }, 'GET', `/api/briefing/archive/${archived.id}`);
  assert.equal(one.status, 200);
  assert.equal((one.body.briefing as { day: string }).day, made.day);
  assert.ok(unseenBriefingForDay(made.day));

  const seen = await call({ kind: 'session' }, 'POST', `/api/briefing/archive/${archived.id}/seen`);
  assert.equal(seen.status, 200);
  assert.equal(unseenBriefingForDay(made.day), null);
  assert.equal(listBriefingArchive({ includeRemoved: true }).some((i) => i.id === archived.id), true);

  markBriefingSeen(archived.id);
  const refused = await call(null, 'GET', '/api/briefing/archive');
  assert.equal(refused.status, 403);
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

test('structured briefing items pass through collectBriefing next to the English prose', async () => {
  const b = await collectBriefing(at(8) - 1000, at(8), sources({
    missions: async () => ({
      count: 10,
      items: ['10 terminated', 'terminated: review iter:2 —'],
      structuredItems: [
        { type: 'mission_status', count: 10, status: 'terminated' },
        { type: 'mission_ended', status: 'terminated', name: 'review iter:2 —' },
      ],
    }),
    projects: async () => ({
      count: 1,
      items: ['demo: 20 commit(s), last "wire briefing"'],
      structuredItems: [
        { type: 'project_activity', slug: 'demo', commits: '20', subject: 'wire briefing' },
      ],
    }),
  }));
  const missions = b.sections.find((s) => s.key === 'missions');
  const projects = b.sections.find((s) => s.key === 'projects');
  assert.deepEqual(missions?.items, ['10 terminated', 'terminated: review iter:2 —']);
  assert.deepEqual(missions?.structuredItems, [
    { type: 'mission_status', count: 10, status: 'terminated' },
    { type: 'mission_ended', status: 'terminated', name: 'review iter:2 —' },
  ]);
  assert.deepEqual(projects?.structuredItems, [
    { type: 'project_activity', slug: 'demo', commits: '20', subject: 'wire briefing' },
  ]);
  assert.equal(projects?.items[0], 'demo: 20 commit(s), last "wire briefing"');
});

test('default mission and project sources emit structured fields beside English prose', async () => {
  const { randomUUID } = await import('node:crypto');
  const { defaultBriefingSources } = await import('./daily-briefing.js');
  const id = randomUUID();
  dbApi.createMission(id, 'briefing.agent', 'review iter:2 —');
  dbApi.setMissionTitle(id, 'review iter:2 —');
  dbApi.finishMission(id, 'failed', 1);
  const since = Date.now() - 60_000;
  const missions = await defaultBriefingSources.missions(since, Date.now());
  assert.ok(missions);
  assert.ok(missions.items.some((line) => line.includes('failed')));
  assert.ok(missions.items.some((line) => line.includes('review iter:2 —')));
  assert.ok(missions.structuredItems?.some((item) => item.type === 'mission_status' && item.status === 'failed'));
  assert.ok(missions.structuredItems?.some((item) => item.type === 'mission_ended' && item.name === 'review iter:2 —'));

  const projects = await defaultBriefingSources.projects(since, Date.now());
  assert.ok(projects);
  // No project cwd in this temp home: empty is fine; shape still carries both fields.
  assert.equal(projects.count, 0);
  assert.deepEqual(projects.items, []);
  assert.deepEqual(projects.structuredItems, []);
});

test('missions: the General\'s chat that ended because Timon was switched off is not a failure; real failures stay', async () => {
  const { randomUUID } = await import('node:crypto');
  const { defaultBriefingSources } = await import('./daily-briefing.js');
  const { setMainAgentName } = await import('./main-agent.js');
  const { upsertAgent } = await import('./agent.js');
  for (const name of ['brief.main', 'brief.worker']) {
    upsertAgent({ name, system_prompt: 'Test agent.', config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  }
  setMainAgentName('brief.main');
  const ended = (agent: string, title: string, tail: Array<[string, object]>): void => {
    const id = randomUUID();
    dbApi.createMission(id, agent, title);
    dbApi.setMissionTitle(id, title);
    dbApi.insertEvent(id, 'user', { type: 'user', message: { role: 'user', content: 'hello' } });
    for (const [type, payload] of tail) dbApi.insertEvent(id, type, payload);
    dbApi.finishMission(id, 'failed', 1, 'crash');
  };
  const good = { type: 'result', subtype: 'success', is_error: false };
  ended('brief.main', 'idle chat', [['assistant', { type: 'assistant' }], ['result', good]]);
  ended('brief.main', 'chat with an error turn', [['result', { type: 'result', subtype: 'error', is_error: true }]]);
  ended('brief.main', 'chat cut in a turn', [['result', good], ['user', { type: 'user', message: { role: 'user', content: 'and more' } }]]);
  ended('brief.worker', 'worker crash after a good turn', [['result', good]]);
  const missions = await defaultBriefingSources.missions(Date.now() - 60_000, Date.now());
  assert.ok(missions);
  const named = (name: string) => missions.structuredItems?.some((i) => i.type === 'mission_ended' && i.name === name);
  assert.equal(named('idle chat'), false, 'switched off between two turns: not a failure');
  assert.equal(named('chat with an error turn'), true);
  assert.equal(named('chat cut in a turn'), true);
  assert.equal(named('worker crash after a good turn'), true, 'only the General\'s chat is read this way');
  assert.ok(!missions.items.some((line) => line.includes('idle chat')));
});
