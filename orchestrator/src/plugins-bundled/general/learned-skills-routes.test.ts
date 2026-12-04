/**
 * /api/lessons/skills: anonymous is the middleware's 401, a daemon or mission token is 403 on every
 * verb (an agent never approves what it learned), and a signed-in person lists, rewrites, approves
 * against the digest and revokes.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const home = mkdtempSync(join(tmpdir(), 'timon-learned-skills-routes-'));
process.env.TIMON_HOME = home;
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
writeFileSync(join(home, 'timon.config.json'), JSON.stringify({
  daemon: { listen: { host: '127.0.0.1', port: 3100 }, auth: 'auto' },
  app: { enabled: true, listen: { host: '127.0.0.1', port: 3101 } },
}));

const { removeHomeOnExit } = await import('../../../tests/helpers/test-home.js');
removeHomeOnExit(home);

const { authIsRequired, createDaemonAuthMiddleware } = await import('../http/auth.js');
const { config } = await import('../../config/load.js');
const { db, dbApi } = await import('../../db.js');
const { createTestAccount } = await import('../../../tests/helpers/accounts.js');
const { hashSessionToken, issueSessionToken, SESSION_COOKIE } = await import('../../users/session.js');
const { ensureLearnedSkillSchema, learnedSkillDigest, loadApprovedLearnedSkill } = await import('../../learned-skills.js');
const { registerLessonRoutes } = await import('./lessons-routes.js');

const TOKEN = 'witness-daemon-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: authIsRequired(config()) }));
app.use(express.json());
registerLessonRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

type Body = Record<string, unknown>;

async function call(
  method: string, path: string, headers: Record<string, string> = {}, body?: unknown,
): Promise<{ status: number; body: Body }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Body };
}

const DRAFT = '# Learned draft\n\nRead the failing job first.\n';
const ID = 'learned-0123456789ab';
ensureLearnedSkillSchema();
db.prepare(
  `INSERT INTO learned_skill_candidates (id, group_key, task_type, project, family, sources, content, created_at, updated_at)
   VALUES (?, '["code","p","fix(ci)"]', 'code', 'p', 'fix(ci)', '[]', ?, 1, 1)`,
).run(ID, DRAFT);

const verbs: Array<[string, string, unknown?]> = [
  ['GET', '/api/lessons/skills'],
  ['PUT', `/api/lessons/skills/${ID}`, { content: DRAFT }],
  ['POST', `/api/lessons/skills/${ID}/approve`, { digest: learnedSkillDigest(DRAFT) }],
  ['POST', `/api/lessons/skills/${ID}/revoke`, {}],
];

test('an anonymous caller is refused on every verb', async () => {
  createTestAccount(dbApi, { email: 'skills-routes@example.test', name: 'Skills', passwordHash: 'x', isSuperadmin: true, status: 'active' });
  for (const [method, path, body] of verbs) {
    const res = await call(method, path, {}, body);
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.deepEqual(res.body, { error: 'unauthorized' });
  }
});

test('a daemon token and a mission token are refused on every verb', async () => {
  const raw = 'mission-token-for-learned-skills';
  dbApi.createApiToken({ tokenHash: hashSessionToken(raw), userId: dbApi.getActiveSuperadmin()!.id, scope: 'mission', label: 'test' });
  for (const token of [TOKEN, raw]) {
    for (const [method, path, body] of verbs) {
      const res = await call(method, path, { authorization: `Bearer ${token}` }, body);
      assert.equal(res.status, 403, `${method} ${path}`);
      assert.equal(res.body.code, 'lessons_not_person');
    }
  }
  assert.equal(loadApprovedLearnedSkill(ID), null, 'no token approved anything');
});

test('a signed-in person lists, approves by digest, rewrites and revokes', async () => {
  const person = dbApi.getActiveSuperadmin()!;
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: person.id, expiresAt: Date.now() + 600_000 });
  const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };

  const list = await call('GET', '/api/lessons/skills', headers);
  assert.equal(list.status, 200);
  const skills = list.body.skills as Array<Record<string, unknown>>;
  assert.equal(skills.length, 1);
  assert.equal(skills[0]!.id, ID);
  assert.equal(skills[0]!.approved, false);
  assert.equal(skills[0]!.digest, learnedSkillDigest(DRAFT));

  const stale = await call('POST', `/api/lessons/skills/${ID}/approve`, headers, { digest: '0'.repeat(64) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'lessons_skill_digest_mismatch');
  const malformed = await call('POST', `/api/lessons/skills/${ID}/approve`, headers, { digest: 42 });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.code, 'lessons_skill_invalid');
  const missing = await call('POST', '/api/lessons/skills/learned-ffffffffffff/approve', headers, { digest: learnedSkillDigest(DRAFT) });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'lessons_skill_not_found');

  const approved = await call('POST', `/api/lessons/skills/${ID}/approve`, headers, { digest: learnedSkillDigest(DRAFT) });
  assert.equal(approved.status, 200);
  assert.equal((approved.body.skill as Body).approved, true);
  assert.ok(loadApprovedLearnedSkill(ID));

  const tools = await call('PUT', `/api/lessons/skills/${ID}`, headers, { content: '---\nallowed-tools: Bash\n---\n# x\n' });
  assert.equal(tools.status, 400);
  assert.equal(tools.body.code, 'lessons_skill_forbidden_metadata');
  assert.ok(loadApprovedLearnedSkill(ID), 'a refused rewrite changes nothing');

  const rewritten = await call('PUT', `/api/lessons/skills/${ID}`, headers, { content: '# Better\n\nStep one.\n' });
  assert.equal(rewritten.status, 200);
  assert.equal((rewritten.body.skill as Body).approved, false);
  assert.equal(loadApprovedLearnedSkill(ID), null);

  const again = await call('POST', `/api/lessons/skills/${ID}/approve`, headers, { digest: (rewritten.body.skill as Body).digest });
  assert.equal(again.status, 200);
  const revoked = await call('POST', `/api/lessons/skills/${ID}/revoke`, headers, {});
  assert.equal(revoked.status, 200);
  assert.equal((revoked.body.skill as Body).approved, false);
  assert.equal(loadApprovedLearnedSkill(ID), null);
});

test('a sixth active learned skill is refused with lessons_skill_limit', async () => {
  const person = dbApi.getActiveSuperadmin()!;
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: person.id, expiresAt: Date.now() + 600_000 });
  const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };
  const now = Date.now();
  for (let n = 1; n <= 5; n += 1) {
    const content = `# Active ${n}\n\nStep one.\n`;
    db.prepare(
      `INSERT INTO learned_skill_candidates
         (id, group_key, task_type, project, family, sources, content, approved_digest, approved_by, approved_at, created_at, updated_at)
       VALUES (?, ?, 'code', 'p', 'fix(ci)', '[]', ?, ?, ?, ?, 1, 1)`,
    ).run(`learned-active00000${n}`, JSON.stringify(['code', `p-${n}`, 'fix(ci)']), content, learnedSkillDigest(content), person.id, now);
  }
  const list = await call('GET', '/api/lessons/skills', headers);
  const statuses = (list.body.skills as Array<Record<string, unknown>>).map((s) => s.status);
  assert.equal(statuses.filter((s) => s === 'approved').length, 5);

  const draft = (list.body.skills as Array<Record<string, unknown>>).find((s) => s.id === ID)!;
  const refused = await call('POST', `/api/lessons/skills/${ID}/approve`, headers, { digest: draft.digest });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'lessons_skill_limit');
  assert.equal(loadApprovedLearnedSkill(ID), null);
});
