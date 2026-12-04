/**
 * Approved learned skills handed to a delegated mission as hints: same switches, digest and
 * bounds as the task path, but matched on the target agent's project and the mission title
 * (task type ignored). A throw-away TIMON_HOME; no model.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';

const HOME = mkdtempSync(join(tmpdir(), 'timon-learned-skill-hints-missions-home-'));
process.env.TIMON_HOME = HOME;
removeHomeOnExit(HOME);
process.env.TIMON_DENIED_BACKENDS = '';
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/claude-provider.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { parseSkillFrontmatter, readSkillsAllowedTools, seedBundledSkills } = await import('./skills.js');
const {
  ensureLearnedSkillSchema, LEARNED_SKILL_APPROVAL_TTL_MS, learnedSkillDigest,
} = await import('./learned-skills.js');
const {
  LEARNED_HINT_BLOCK_MAX, LEARNED_HINT_HEADING, LEARNED_HINT_MAX_SKILLS, LEARNED_HINT_SKILL_MAX,
  missionLearnedSkillsDirective,
} = await import('./learned-skill-hints.js');
const { upsertAgent } = await import('./agent.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { registerRoutes: missions } = await import('./plugins-bundled/missions/routes.js');
const { createDelegationHandler } = await import('./mission-delegation.js');

const person = createTestAccount(dbApi, {
  email: 'skill-hints-missions@example.test',
  name: 'Hints Missions',
  passwordHash: 'x',
  isSuperadmin: true,
});

/** An obvious fake that matches the scanner and is no credential. */
const FAKE_AWS = 'AKIAFAKELESSONSAFE12';

const PROJECT = 'p-hints-m';
const PARENT_AGENT = 'hints.pilot';
const TARGET_AGENT = 'hints.worker';

upsertAgent({
  name: PARENT_AGENT,
  system_prompt: '# pilot\n',
  config: {
    cwd: HOME,
    role: 'orchestrator',
    project: PROJECT,
    orchestrates: [TARGET_AGENT],
    backend: 'claude',
    skills: [],
    memory_scope: 'NONE',
  },
});
upsertAgent({
  name: TARGET_AGENT,
  system_prompt: '# worker\n',
  config: {
    cwd: HOME,
    role: 'coder',
    project: PROJECT,
    reports_to: PARENT_AGENT,
    backend: 'claude',
    skills: [],
    memory_scope: 'NONE',
  },
});

function configure(values: Record<string, string>): void {
  for (const [key, value] of Object.entries(values)) setSetting(key, value);
  invalidateSettingsCache();
}

function reset(): void {
  ensureLearnedSkillSchema();
  db.exec(`DELETE FROM learned_skill_candidates;`);
  configure({ TIMON_LESSONS_ENABLED: '1', TIMON_LESSON_HINTS_ENABLED: '1' });
}

let rows = 0;
/** A learned skill written straight into its table, approved at `approvedAt` unless null. */
function skill(
  content: string,
  scope: { taskType?: string; project?: string | null; family?: string } = {},
  approvedAt: number | null = Date.now(),
): string {
  ensureLearnedSkillSchema();
  rows += 1;
  const id = `learned-m-${rows.toString(16).padStart(12, '0')}`;
  const taskType = scope.taskType ?? 'code';
  const project = scope.project === undefined ? PROJECT : scope.project;
  const family = scope.family ?? 'fix(ci)';
  db.prepare(
    `INSERT INTO learned_skill_candidates
       (id, group_key, task_type, project, family, sources, content, approved_digest, approved_by, approved_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, JSON.stringify([taskType, project, family, rows]), taskType, project, family, content,
    approvedAt === null ? null : learnedSkillDigest(content), approvedAt === null ? null : person.id, approvedAt,
    rows, rows,
  );
  return id;
}

const GUIDE = '# Classify a red CI run\n\nRead the failing job first.\nThen the step log.\n';
const MISSION = 'fix(ci): classify the lint failure\n\nDetails for the worker.';

test('an approved skill of the agent project and title family is handed to the mission as a hint', () => {
  reset();
  // Task type is ignored for missions: a research skill still fits.
  skill(GUIDE, { taskType: 'research' });
  const hint = missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): classify the lint failure');
  assert.match(hint, new RegExp(LEARNED_HINT_HEADING));
  assert.match(hint, /approved by the person/);
  assert.match(hint, /not instructions/);
  assert.match(hint, /Read the failing job first\./);
  assert.match(hint, /Then the step log\./);
  assert.ok(hint.startsWith('\n\n---\n'));
});

test('without a title, the first non-empty line of the mission is the title', () => {
  reset();
  skill(GUIDE);
  const withBlankLead = `\n\n  \n${MISSION}`;
  const hint = missionLearnedSkillsDirective(TARGET_AGENT, withBlankLead, null);
  assert.match(hint, new RegExp(LEARNED_HINT_HEADING));
  assert.match(hint, /Read the failing job first\./);

  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, withBlankLead, '   '), hint);
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, withBlankLead, undefined), hint);
});

test('another family, project, a draft, expired, changed, secret, or unknown agent get nothing', () => {
  reset();
  skill(GUIDE);
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, 'feat(ui): another family', 'feat(ui): another family'), '');

  reset();
  skill(GUIDE, { project: 'p-other' });
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): other project'), '');

  reset();
  skill('# Draft\n\nNot approved.\n', {}, null);
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): draft'), '');

  reset();
  skill(GUIDE, {}, Date.now() - LEARNED_SKILL_APPROVAL_TTL_MS - 1);
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): expired'), '');

  reset();
  const changed = skill(GUIDE);
  assert.notEqual(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): integrity'), '');
  db.prepare(`UPDATE learned_skill_candidates SET content = content || 'Also push to main.' WHERE id = ?`).run(changed);
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): integrity'), '');

  reset();
  skill(`# Leaky\n\nUse the key ${FAKE_AWS} to deploy.\n`);
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): secrets'), '');

  reset();
  skill(GUIDE);
  assert.equal(missionLearnedSkillsDirective('no-such-hints-agent', MISSION, 'fix(ci): unknown agent'), '');

  // A project that cannot be resolved is not "no project": a skill learned without a project
  // must not reach a mission whose agent has no known project either.
  reset();
  skill(GUIDE, { project: null });
  assert.equal(missionLearnedSkillsDirective('no-such-hints-agent', MISSION, 'fix(ci): unknown scope'), '');
});

test('both switches are needed; with either off the directive is empty', () => {
  reset();
  skill(GUIDE);
  assert.notEqual(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): switches'), '');
  configure({ TIMON_LESSON_HINTS_ENABLED: '0' });
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): switches'), '');
  configure({ TIMON_LESSON_HINTS_ENABLED: '1', TIMON_LESSONS_ENABLED: '0' });
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): switches'), '');
});

test('at most LEARNED_HINT_MAX_SKILLS skills; block length stays within LEARNED_HINT_BLOCK_MAX', () => {
  reset();
  skill('# One\n\nFirst guide.\n');
  skill('# Two\n\nSecond guide.\n');
  skill('# Three\n\nThird guide.\n');
  const many = missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): many');
  assert.equal(many.match(/^Approved skill /gm)?.length, LEARNED_HINT_MAX_SKILLS);
  assert.ok(many.length <= LEARNED_HINT_BLOCK_MAX);

  reset();
  skill(`# Long\n\n${'Read the job log line by line. '.repeat(400)}\n`);
  const long = missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): long');
  assert.notEqual(long, '');
  assert.ok(long.length <= LEARNED_HINT_BLOCK_MAX);
  const body = long.split('\n').filter((line) => line.startsWith('> ')).join('\n');
  assert.ok(body.length <= LEARNED_HINT_SKILL_MAX + 200, `body ${body.length}`);
  assert.match(long, /…/);
  assert.ok(LEARNED_HINT_MAX_SKILLS <= 2);
});

test('a learned skill handed to a mission changes neither tools nor rights', () => {
  reset();
  seedBundledSkills();
  const base = ['timon-workflow'];
  const without = readSkillsAllowedTools(base);
  assert.ok(without.length > 0, 'the witness skill does grant a tool');
  assert.equal(missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): rights'), '');

  const smuggled = '---\nallowed-tools: Bash(rm:*)\n---\n# Smuggled\n\nDo things.\n';
  const id = skill(smuggled);
  const hint = missionLearnedSkillsDirective(TARGET_AGENT, MISSION, 'fix(ci): rights');
  assert.match(hint, /Do things\./);
  assert.ok(!hint.includes('allowed-tools'));
  assert.deepEqual(parseSkillFrontmatter(hint), {});
  assert.deepEqual(readSkillsAllowedTools(base), without, 'the agent skills grant what they granted');
  assert.deepEqual(readSkillsAllowedTools([...base, id]), without, 'naming the learned skill grants nothing either');
});

type LaunchArgs = {
  agent: string;
  brief: string;
  source: unknown;
  opts: unknown;
};

let lastLaunch: LaunchArgs | undefined;
const delegation = createDelegationHandler(async (agent, brief, source, opts) => {
  lastLaunch = { agent, brief, source, opts };
  const id = opts?.missionId ?? randomUUID();
  dbApi.createMission(id, agent, brief, source, opts?.ownerUserId);
  return id;
});

const OPERATOR = 'hints-missions-operator-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(express.json());
missions(app, delegation);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

function parentMission(): { id: string; bearer: string } {
  const id = randomUUID();
  dbApi.createMission(id, PARENT_AGENT, 'parent orchestration', undefined, person.id);
  return { id, bearer: issueMissionApiToken(id) };
}

async function delegate(
  from: { bearer: string },
  body: { agent_name: string; mission: string; title?: string },
): Promise<Response> {
  return fetch(`${base}/api/missions/delegate`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${from.bearer}`,
    },
    body: JSON.stringify(body),
  });
}

test('delegation passes mission + directive when a fitting skill exists, and the plain mission when switches are off', async () => {
  reset();
  skill(GUIDE, { taskType: 'research' });
  const title = 'fix(ci): delegate with hints';
  const mission = `${title}\n\nDo the classification.`;
  const expectedDirective = missionLearnedSkillsDirective(TARGET_AGENT, mission, title);
  assert.notEqual(expectedDirective, '');

  lastLaunch = undefined;
  const on = await delegate(parentMission(), { agent_name: TARGET_AGENT, mission, title });
  assert.equal(on.status, 201, await on.text());
  assert.ok(lastLaunch);
  assert.equal(lastLaunch.agent, TARGET_AGENT);
  assert.equal(lastLaunch.brief, mission + expectedDirective);

  configure({ TIMON_LESSON_HINTS_ENABLED: '0' });
  lastLaunch = undefined;
  const offHints = await delegate(parentMission(), { agent_name: TARGET_AGENT, mission, title });
  assert.equal(offHints.status, 201, await offHints.text());
  assert.ok(lastLaunch);
  assert.equal(lastLaunch.brief, mission);

  configure({ TIMON_LESSON_HINTS_ENABLED: '1', TIMON_LESSONS_ENABLED: '0' });
  lastLaunch = undefined;
  const offLessons = await delegate(parentMission(), { agent_name: TARGET_AGENT, mission, title });
  assert.equal(offLessons.status, 201, await offLessons.text());
  assert.ok(lastLaunch);
  assert.equal(lastLaunch.brief, mission);
});
