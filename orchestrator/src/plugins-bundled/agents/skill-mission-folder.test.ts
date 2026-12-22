/**
 * `skill_get` asks `GET /api/skills/:id` without a folder: for a mission the route looks in the mission's
 * own working folder (`.claude/skills`) as well, after Timon's skills. Isolated TIMON_HOME, witness on
 * 127.0.0.1:0.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const SANDBOX = mkdtempSync(join(tmpdir(), 'timon-skill-folder-'));
process.env.TIMON_HOME = join(SANDBOX, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = join(SANDBOX, 'claude');
await import('../../../tests/helpers/paid-license.js');
await import('../../../tests/helpers/claude-provider.js');

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const TOKEN = 'witness-daemon-token';
writeFileSync(join(process.env.TIMON_HOME, 'daemon-token'), TOKEN, { encoding: 'utf8', mode: 0o600 });

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerRoutes: registerAgents } = await import('./routes.js');
const { dbApi } = await import('../../db.js');
const { upsertSkill } = await import('../../skills.js');
const { issueMissionApiToken } = await import('../../users/api-tokens.js');

const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerAgents(app);

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;
const base = `http://127.0.0.1:${port}`;
test.after(() => { server.close(); });

async function get(path: string, bearer?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {});
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { json = { text }; }
  return { status: res.status, json };
}

function folderSkill(folder: string, id: string, body: string): void {
  const dir = join(folder, '.claude', 'skills', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${body}\n---\n\n${body}\n`);
}

const WITH_SKILL = join(SANDBOX, 'with-skill');
const WITHOUT_SKILL = join(SANDBOX, 'without-skill');
folderSkill(WITH_SKILL, 'folder-video', 'FOLDER VIDEO');
folderSkill(WITH_SKILL, 'shared-name', 'FROM THE FOLDER');
mkdirSync(WITHOUT_SKILL, { recursive: true });
upsertSkill('shared-name', '---\nname: shared-name\ndescription: Timon.\n---\n\nFROM TIMON\n');

const setup = await fetch(`${base}/api/auth/setup`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'admin@example.com', name: 'Admin', password: 'admin-secret' }),
});
assert.equal(setup.status, 201);
const owner = dbApi.listUsers()[0]!.id;

function missionIn(folder: string): string {
  const id = randomUUID();
  dbApi.createMission(id, 'reader.agent', 'work', undefined, owner);
  dbApi.setMissionCwdOverride(id, folder);
  return issueMissionApiToken(id);
}
const inside = missionIn(WITH_SKILL);
const elsewhere = missionIn(WITHOUT_SKILL);

test('a mission reads a skill of its own working folder without naming the folder', async () => {
  const r = await get('/api/skills/folder-video', inside);
  assert.equal(r.status, 200);
  assert.match(String(r.json.content), /FOLDER VIDEO/);
  assert.equal(r.json.source, 'project');
});

test('a mission of another folder does not find it', async () => {
  assert.equal((await get('/api/skills/folder-video', elsewhere)).status, 404);
});

test('an anonymous caller is still refused', async () => {
  const r = await get('/api/skills/folder-video');
  assert.equal(r.status, 401);
  assert.ok(!JSON.stringify(r.json).includes('FOLDER VIDEO'));
});

test('a caller that is no mission gets no folder by itself', async () => {
  assert.equal((await get('/api/skills/folder-video', TOKEN)).status, 404);
});

test('a skill of Timon comes before a folder skill of the same name', async () => {
  const r = await get('/api/skills/shared-name', inside);
  assert.equal(r.status, 200);
  assert.match(String(r.json.content), /FROM TIMON/);
});

test('the list of a mission holds its folder skills, the Timon one not shadowed', async () => {
  const r = await get('/api/skills', inside);
  const skills = r.json.skills as Array<{ id: string; source: string; shadowed?: boolean }>;
  assert.ok(skills.some((s) => s.id === 'folder-video' && !s.shadowed));
  assert.deepEqual(skills.filter((s) => s.id === 'shared-name').map((s) => [s.source, !!s.shadowed]).sort(), [['project', true], ['timon', false]]);
});

test('a folder named by the caller keeps its precedence, as in the app', async () => {
  const r = await get(`/api/skills/shared-name?cwd=${encodeURIComponent(WITH_SKILL)}`, inside);
  assert.match(String(r.json.content), /FROM THE FOLDER/);
});
