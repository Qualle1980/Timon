/**
 * Where a studio or song notice goes: into the conversation that ordered the job (real wake, no new conversation),
 * else into the studio project's newest conversation, else the main one. Wrong variants caught: a notice sent with no
 * target (a new "New message for ..." conversation each time), a target of another account (never delivered), the
 * studio project guessed by name when its folder says otherwise.
 *
 * `npm test -- src/plugins-bundled/video-factory/studio-notice-target.test.ts`
 */
import '../../test-home.js';
import '../../../tests/helpers/paid-license.js';
import '../../../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WAKE_SWEEP_MS = '100';
await import('../../../tests/helpers/claude-provider.js');

const { upsertAgent } = await import('../../agent.js');
const { dbApi } = await import('../../db.js');
const { MAIN_AGENT_KEY } = await import('../../main-agent.js');
const { createProject } = await import('../../projects.js');
const { startWake } = await import('../../wake.js');
const { invalidateSettingsCache, setSetting } = await import('../../settings.js');
const { createTestAccount } = await import('../../../tests/helpers/accounts.js');
const { tellGeneral } = await import('./flow-music-defaults.js');
const { studioNoticeTarget, studioProjectSlugs } = await import('./studio-notice-target.js');

const ada = createTestAccount(dbApi, { email: 'snt-ada@example.test', name: 'Ada', passwordHash: 'x', isSuperadmin: true });
const bob = createTestAccount(dbApi, { email: 'snt-bob@example.test', name: 'Bob', passwordHash: 'x', isSuperadmin: false });

const studioDir = mkdtempSync(join(tmpdir(), 'timon-snt-studio-'));
setSetting('STUDIO_DIR', studioDir);
invalidateSettingsCache();

let counter = 0;
/** A fresh General (the main agent) per test, so that tests do not see each other's conversations. */
function newGeneral(): string {
  const name = `snt-general-${++counter}`;
  upsertAgent({ name, system_prompt: 'Test agent.', config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  dbApi.setSetting(MAIN_AGENT_KEY, name);
  return name;
}

/** A finished, resumable conversation of a person with the General. */
function chat(general: string, owner: string): string {
  const id = randomUUID();
  dbApi.createMission(id, general, 'talk with the person', { channel: 'web' }, owner);
  dbApi.setMissionSession(id, randomUUID());
  dbApi.finishMission(id, 'completed', 0);
  return id;
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Sends the notice and lets the real wake loop deliver it; returns where it went and how many conversations exist. */
async function deliver(general: string, send: () => void): Promise<{ delivered: string[]; before: number; after: number }> {
  const delivered: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    const m = /msg\(s\) delivered into mission ([0-9a-f]{8})/.exec(String(args[0]));
    if (m) delivered.push(m[1]!);
    log(...args);
  };
  // The wake's own bookkeeping mission (channel `system`) appears with the first recap: it is no conversation.
  const count = (): number => dbApi.listMissions(200, [general]).filter((m) => m.source_channel !== 'system').length;
  const before = count();
  const stop = startWake();
  try {
    send();
    await until(() => dbApi.listInbox(general, { status: 'pending', limit: 50 }).length === 0);
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    stop();
    console.log = log;
  }
  return { delivered, before, after: count() };
}

test('the notice lands in the ordering conversation, and no new conversation is opened (real wake)', { timeout: 30000 }, async () => {
  const general = newGeneral();
  const ordering = chat(general, ada.id);
  const result = await deliver(general, () => tellGeneral(general, 'STUDIO-JOB a: finished', 'body', 'a', ordering));
  assert.deepEqual(result.delivered, [ordering.slice(0, 8)]);
  assert.equal(result.after, result.before, 'no new conversation');
});

test('no origin: the notice still goes into an existing conversation, never a new one', { timeout: 30000 }, async () => {
  const general = newGeneral();
  const main = chat(general, ada.id);
  const result = await deliver(general, () => tellGeneral(general, 'STUDIO-JOB b: finished', 'body', 'b', null));
  assert.deepEqual(result.delivered, [main.slice(0, 8)]);
  assert.equal(result.after, result.before);
});

test('an origin conversation that no longer exists: the notice falls back and is still delivered', { timeout: 30000 }, async () => {
  const general = newGeneral();
  const main = chat(general, ada.id);
  const result = await deliver(general, () => tellGeneral(general, 'STUDIO-JOB c: finished', 'body', 'c', randomUUID()));
  assert.deepEqual(result.delivered, [main.slice(0, 8)]);
  assert.equal(result.after, result.before);
});

test('an ordering conversation of another account than the seat: the notice carries that account and is delivered', { timeout: 30000 }, async () => {
  const general = newGeneral();
  const adas = chat(general, ada.id);
  chat(general, bob.id); // the General's latest conversation, so the seat belongs to Bob
  const result = await deliver(general, () => tellGeneral(general, 'STUDIO-JOB d: finished', 'body', 'd', adas));
  assert.deepEqual(result.delivered, [adas.slice(0, 8)]);
  const row = dbApi.listInbox(general, { status: 'picked', limit: 10 }).find((m) => m.payload.includes('STUDIO-JOB d'));
  assert.equal(row?.owner_user_id, ada.id, 'the owner of the target, not of the seat');
  assert.equal(row?.to_mission, adas);
  assert.equal(result.after, result.before);
});

test('no origin: a conversation linked to the studio project (found by its folder) wins over the main one', () => {
  const general = newGeneral();
  const slug = `studio-by-folder-${counter}`;
  createProject(slug, { name: 'Studio', cwd: studioDir });
  const linked = chat(general, ada.id);
  const latest = chat(general, ada.id);
  dbApi.linkProjectConversation(slug, linked, 1000);
  dbApi.setCurrentMainConversation(ada.id, latest);
  assert.ok(studioProjectSlugs(studioDir).includes(slug));
  assert.deepEqual(studioNoticeTarget(general, null, ada.id, studioDir), { missionId: linked, ownerUserId: ada.id });
  // Another account's conversation in the same project is not taken for this seat.
  const bobs = chat(general, bob.id);
  dbApi.linkProjectConversation(slug, bobs, 5000);
  assert.deepEqual(studioNoticeTarget(general, null, ada.id, studioDir), { missionId: linked, ownerUserId: ada.id });
});

test('the studio project is decided by its folder; the name "studio" is only the fallback', () => {
  newGeneral();
  const other = `film-${counter}`;
  createProject(other, { name: 'Film', cwd: studioDir });
  assert.ok(studioProjectSlugs(studioDir).includes(other), 'the folder decides');
  assert.ok(!studioProjectSlugs(studioDir).includes('studio'));
  const named = `studio`;
  createProject(named, { name: 'Studio by name' });
  assert.ok(!studioProjectSlugs(studioDir).includes(named), 'a project with the name but another folder is not taken');
  assert.deepEqual(studioProjectSlugs(join(studioDir, 'nowhere-matching')), ['studio'], 'the name only when no folder matches');
});

test('with no conversation at all there is no target (the wake then opens one, as it always did)', () => {
  const general = newGeneral();
  assert.equal(studioNoticeTarget(general, null, ada.id, studioDir), null);
  assert.equal(studioNoticeTarget(general, randomUUID(), ada.id, studioDir), null);
});
