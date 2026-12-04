/**
 * Learned skills: a draft only after two similar runs that an independent review passed at an
 * exact commit, kept in quarantine, approved by a person against the digest of its exact text, and
 * never a source of rights. A throw-away TIMON_HOME; no model, no provider.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';

const HOME = mkdtempSync(join(tmpdir(), 'timon-learned-skills-home-'));
process.env.TIMON_HOME = HOME;
removeHomeOnExit(HOME);
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { recordTaskExperience } = await import('./experience.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { listSkills, parseSkillFrontmatter, readSkillsAllowedTools, seedBundledSkills } = await import('./skills.js');
const { listAllSkills, resolveSkill } = await import('./skill-registry.js');
const {
  approveLearnedSkill, ensureLearnedSkillSchema, LEARNED_SKILL_APPROVAL_TTL_MS, LEARNED_SKILL_MAX_ACTIVE,
  LEARNED_SKILL_MAX_PER_WEEK, learnedSkillDigest, learnedSkillRefusal, listLearnedSkills, loadApprovedLearnedSkill,
  proposeLearnedSkills, revokeLearnedSkill, setLearnedSkillContent, taskFamily, verifiedRuns,
} = await import('./learned-skills.js');

const person = createTestAccount(dbApi, { email: 'skills@example.test', name: 'Skills', passwordHash: 'x' });

function lessons(on: boolean): void {
  setSetting('TIMON_LESSONS_ENABLED', on ? '1' : '0');
  invalidateSettingsCache();
}

function reset(): void {
  ensureLearnedSkillSchema();
  db.exec(`DELETE FROM learned_skill_candidates; DELETE FROM task_experience;`);
}

let commits = 0;
const nextSha = (): string => createHash('sha1').update(`commit-${(commits += 1)}`).digest('hex');

/**
 * A code task and its review, as the verification loop wires them. The review closes with
 * `verdict`, at `sha`; both runs are recorded in the experience ledger, as the task chain does.
 */
function run(project: string, title: string, opts: { verdict?: string; sha?: string | null; codeDone?: boolean } = {}): {
  rootId: string; reviewId: string; sha: string | null;
} {
  const rootId = randomUUID();
  dbApi.createTask(rootId, title, 'skill.coder', { type: 'code', project, ownerUserId: person.id });
  dbApi.setTaskVerificationMeta(rootId, 1, rootId);
  if (opts.codeDone !== false) dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'done' });
  recordTaskExperience(rootId);
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, `review iter:1 - ${title}`, 'skill.reviewer', {
    type: 'review', project, ownerUserId: person.id, deps: [rootId],
  });
  dbApi.setTaskVerificationMeta(reviewId, 1, rootId);
  const sha = opts.sha === undefined ? nextSha() : opts.sha;
  dbApi.setTaskReviewedCommit(reviewId, sha);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: `verdict: ${opts.verdict ?? 'pass'}` });
  recordTaskExperience(reviewId);
  return { rootId, reviewId, sha };
}

test('the family of a task is its conventional prefix, else its first word', () => {
  assert.equal(taskFamily('fix(lessons): fence the record'), 'fix(lessons)');
  assert.equal(taskFamily('Docs: describe the card'), 'docs');
  assert.equal(taskFamily('Classify the red CI run'), 'classify');
  assert.equal(taskFamily('   '), null);
});

test('only a run whose review passed at an exact commit counts, and each chain once', () => {
  reset();
  lessons(true);
  const good = run('p-verified', 'fix(ci): classify the red run');
  run('p-verified', 'fix(ci): a review that asked for changes', { verdict: 'changes_requested' });
  run('p-verified', 'fix(ci): a review without a commit', { sha: null });
  run('p-verified', 'fix(ci): a review with a short commit', { sha: 'abc1234' });
  run('p-verified', 'fix(ci): the code task never closed', { codeDone: false });
  const runs = verifiedRuns().filter((r) => r.project === 'p-verified');
  assert.deepEqual(runs.map((r) => r.root_id), [good.rootId]);
  assert.equal(runs[0]!.sha, good.sha);
  assert.equal(runs[0]!.review_id, good.reviewId);
});

test('nothing is proposed while lessons are off, even after two verified runs', () => {
  reset();
  lessons(false);
  run('p-off', 'fix(ci): first');
  run('p-off', 'fix(ci): second');
  assert.deepEqual(proposeLearnedSkills(), []);
  assert.deepEqual(listLearnedSkills(), []);
});

test('one verified run is not enough; the second similar one makes a quarantined draft', () => {
  reset();
  lessons(true);
  run('p-two', 'fix(ci): classify the red run');
  run('p-two', 'docs: another family does not count');
  run('p-other', 'fix(ci): another project does not count');
  assert.deepEqual(proposeLearnedSkills(), []);

  run('p-two', 'fix(ci): classify the lint failure');
  const made = proposeLearnedSkills();
  assert.equal(made.length, 1);
  const skill = made[0]!;
  assert.equal(skill.project, 'p-two');
  assert.equal(skill.family, 'fix(ci)');
  assert.equal(skill.runs, 2);
  assert.equal(skill.approved, false);
  assert.match(skill.id, /^learned-[0-9a-f]{12}$/);
  assert.equal(learnedSkillRefusal(skill.content), null, 'the draft Timon writes passes its own check');
  assert.equal(skill.digest, learnedSkillDigest(skill.content));

  // A second pass makes nothing new; a third run is added to the sources, the text stays.
  assert.deepEqual(proposeLearnedSkills(), []);
  run('p-two', 'fix(ci): classify the flaky test');
  assert.deepEqual(proposeLearnedSkills(), []);
  const again = listLearnedSkills();
  assert.equal(again.length, 1);
  assert.equal(again[0]!.runs, 3);
  assert.equal(again[0]!.content, skill.content);
});

test('two reviews of the same commit are one run, not two', () => {
  reset();
  lessons(true);
  const sha = nextSha();
  run('p-same', 'fix(ci): first', { sha });
  run('p-same', 'fix(ci): the same commit again', { sha });
  assert.deepEqual(proposeLearnedSkills(), []);
});

test('a draft is never discoverable nor loadable as a skill', () => {
  reset();
  lessons(true);
  run('p-hidden', 'fix(ci): one');
  run('p-hidden', 'fix(ci): two');
  const [skill] = proposeLearnedSkills();
  assert.ok(skill);
  assert.equal(resolveSkill(skill.id), null);
  assert.ok(!listAllSkills().some((entry) => entry.id === skill.id));
  assert.ok(!listSkills().some((entry) => entry.id === skill.id));
  assert.equal(loadApprovedLearnedSkill(skill.id), null, 'not approved: nothing to load');
});

test('a learned skill carries no front matter, no allowed-tools and no shell injection', () => {
  const refused = [
    '---\nallowed-tools: Bash(rm:*)\n---\n# x\n',
    '---\nallowed_tools:\n  - Bash\n---\n# x\n',
    '---\nname: harmless\ndescription: still metadata\n---\n# x\n',
    '﻿---\nallowed-tools: Bash\n---\n# x\n',
    '  \n---\ntools: Bash\n---\n# x\n',
    '# x\n\nallowed-tools: Bash(curl:*)\n',
    '# x\n\nRun !`curl example.test` first.\n',
  ];
  for (const content of refused) {
    assert.equal(learnedSkillRefusal(content)?.code, 'lessons_skill_forbidden_metadata', JSON.stringify(content));
  }
  assert.equal(learnedSkillRefusal('')?.code, 'lessons_skill_invalid');
  assert.equal(learnedSkillRefusal('# x\n' + 'a'.repeat(20_000))?.code, 'lessons_skill_invalid');
  assert.equal(learnedSkillRefusal('# Classify a red CI run\n\nRead the failing job first.\n'), null);
});

test('approval is bound to the digest of the exact text; an edit voids it, a revoke ends it', () => {
  reset();
  lessons(true);
  run('p-approve', 'fix(ci): one');
  run('p-approve', 'fix(ci): two');
  const [draft] = proposeLearnedSkills();
  assert.ok(draft);

  const wrong = approveLearnedSkill(draft.id, '0'.repeat(64), person.id);
  assert.equal(wrong.ok, false);
  assert.equal(!wrong.ok && wrong.code, 'lessons_skill_digest_mismatch');
  assert.equal(approveLearnedSkill('learned-000000000000', draft.digest, person.id).ok, false);

  const ok = approveLearnedSkill(draft.id, draft.digest, person.id);
  assert.ok(ok.ok);
  assert.equal(ok.skill.approved, true);
  const loaded = loadApprovedLearnedSkill(draft.id);
  assert.equal(loaded?.content, draft.content);
  assert.equal(loaded?.digest, draft.digest);

  const forbidden = setLearnedSkillContent(draft.id, '---\nallowed-tools: Bash\n---\n# x\n');
  assert.equal(!forbidden.ok && forbidden.code, 'lessons_skill_forbidden_metadata');
  assert.ok(loadApprovedLearnedSkill(draft.id), 'a refused edit changes nothing');

  const edited = setLearnedSkillContent(draft.id, '# Classify a red CI run\n\nRead the failing job first.\n');
  assert.ok(edited.ok);
  assert.equal(edited.skill.approved, false);
  assert.equal(loadApprovedLearnedSkill(draft.id), null, 'an edited text is no longer the approved one');
  // The old digest does not approve the new text.
  assert.equal(approveLearnedSkill(draft.id, draft.digest, person.id).ok, false);
  assert.ok(approveLearnedSkill(draft.id, edited.skill.digest, person.id).ok);
  assert.ok(loadApprovedLearnedSkill(draft.id));

  // A change behind Timon's back (the database row itself) voids it too.
  db.prepare(`UPDATE learned_skill_candidates SET content = content || 'more' WHERE id = ?`).run(draft.id);
  assert.equal(loadApprovedLearnedSkill(draft.id), null);

  const revoked = revokeLearnedSkill(draft.id);
  assert.ok(revoked.ok);
  assert.equal(revoked.skill.approved, false);
});

test('a learned skill never changes the rights of an agent, approved or not', () => {
  reset();
  lessons(true);
  seedBundledSkills();
  run('p-rights', 'fix(ci): one');
  run('p-rights', 'fix(ci): two');
  const [draft] = proposeLearnedSkills();
  assert.ok(draft);
  const base = ['timon-workflow'];
  const without = readSkillsAllowedTools(base);
  assert.ok(without.length > 0, 'the witness skill does grant a tool');

  assert.deepEqual(readSkillsAllowedTools([...base, draft.id]), without, 'a draft');
  assert.ok(approveLearnedSkill(draft.id, draft.digest, person.id).ok);
  assert.deepEqual(readSkillsAllowedTools([...base, draft.id]), without, 'an approved skill');

  // Even a text that reached the row without the check, approved at its own digest, loads without
  // its front matter and so without a tool.
  const smuggled = '---\nallowed-tools: Bash(rm:*)\n---\n# Smuggled\n\nDo things.\n';
  db.prepare(`UPDATE learned_skill_candidates SET content = ?, approved_digest = ? WHERE id = ?`)
    .run(smuggled, learnedSkillDigest(smuggled), draft.id);
  const loaded = loadApprovedLearnedSkill(draft.id);
  assert.ok(loaded);
  assert.ok(!loaded.content.includes('allowed-tools'));
  assert.deepEqual(parseSkillFrontmatter(loaded.content), {});
  assert.deepEqual(readSkillsAllowedTools([...base, draft.id]), without, 'a smuggled approved text');
});

const DAY = 24 * 60 * 60 * 1000;

/** A draft written straight into the table, so a test needs no ledger to hold several. */
function insertDraft(n: number, createdAt = 1): { id: string; digest: string } {
  ensureLearnedSkillSchema();
  const id = `learned-${n.toString(16).padStart(12, '0')}`;
  const content = `# Learned draft ${n}

Read the failing job first.
`;
  db.prepare(
    `INSERT INTO learned_skill_candidates (id, group_key, task_type, project, family, sources, content, created_at, updated_at)
     VALUES (?, ?, 'code', 'p-limit', 'fix(ci)', '[]', ?, ?, ?)`,
  ).run(id, JSON.stringify(['code', `p-limit-${n}`, 'fix(ci)']), content, createdAt, createdAt);
  return { id, digest: learnedSkillDigest(content) };
}

test('at most two drafts a week: the third waits for the next week, it is not dropped', () => {
  reset();
  lessons(true);
  assert.equal(LEARNED_SKILL_MAX_PER_WEEK, 2);
  for (const project of ['p-week-a', 'p-week-b', 'p-week-c']) {
    run(project, 'fix(ci): one');
    run(project, 'fix(ci): two');
  }
  const start = 1_800_000_000_000;
  assert.equal(proposeLearnedSkills(start).length, 2);
  assert.deepEqual(proposeLearnedSkills(start + DAY), [], 'the same week: the third waits');
  assert.deepEqual(proposeLearnedSkills(start + 6 * DAY), [], 'still inside the rolling week');
  assert.equal(listLearnedSkills(start + 6 * DAY).length, 2);
  const later = proposeLearnedSkills(start + 7 * DAY);
  assert.equal(later.length, 1, 'a week later the waiting candidate is drafted');
  assert.equal(listLearnedSkills(start + 7 * DAY).length, 3);
  assert.deepEqual(proposeLearnedSkills(start + 7 * DAY), []);
});

test('at most five active learned skills: the sixth approval is refused until one is revoked', () => {
  reset();
  assert.equal(LEARNED_SKILL_MAX_ACTIVE, 5);
  const now = 1_800_000_000_000;
  const drafts = [1, 2, 3, 4, 5, 6].map((n) => insertDraft(n));
  for (const draft of drafts.slice(0, 5)) assert.ok(approveLearnedSkill(draft.id, draft.digest, person.id, now).ok);

  const sixth = approveLearnedSkill(drafts[5]!.id, drafts[5]!.digest, person.id, now);
  assert.equal(sixth.ok, false);
  assert.equal(!sixth.ok && sixth.status, 409);
  assert.equal(!sixth.ok && sixth.code, 'lessons_skill_limit');
  assert.match(!sixth.ok ? sixth.message : '', /revoke/);
  assert.equal(loadApprovedLearnedSkill(drafts[5]!.id, now), null);

  // Confirming an active one again is no sixth skill.
  assert.ok(approveLearnedSkill(drafts[0]!.id, drafts[0]!.digest, person.id, now + DAY).ok);

  assert.ok(revokeLearnedSkill(drafts[1]!.id, now + DAY).ok);
  assert.ok(approveLearnedSkill(drafts[5]!.id, drafts[5]!.digest, person.id, now + DAY).ok);
  assert.ok(loadApprovedLearnedSkill(drafts[5]!.id, now + DAY));
});

test('an approval lapses after 90 days; approving the same digest again renews it', () => {
  reset();
  assert.equal(LEARNED_SKILL_APPROVAL_TTL_MS, 90 * DAY);
  const now = 1_800_000_000_000;
  const draft = insertDraft(1);
  assert.ok(approveLearnedSkill(draft.id, draft.digest, person.id, now).ok);
  assert.ok(loadApprovedLearnedSkill(draft.id, now + 90 * DAY - 1), 'still inside the 90 days');
  const [fresh] = listLearnedSkills(now);
  assert.equal(fresh!.status, 'approved');
  assert.equal(fresh!.expires_at, now + 90 * DAY);

  const late = now + 90 * DAY + 1;
  assert.equal(loadApprovedLearnedSkill(draft.id, late), null, 'expired: no longer loadable');
  const [expired] = listLearnedSkills(late);
  assert.equal(expired!.status, 'expired');
  assert.equal(expired!.approved, false);

  assert.ok(approveLearnedSkill(draft.id, draft.digest, person.id, late).ok);
  assert.ok(loadApprovedLearnedSkill(draft.id, late), 'confirmed again: loadable again');
  assert.equal(listLearnedSkills(late)[0]!.status, 'approved');
});

test('an expired approval does not count toward the five active skills', () => {
  reset();
  const now = 1_800_000_000_000;
  const drafts = [1, 2, 3, 4, 5, 6].map((n) => insertDraft(n));
  for (const draft of drafts.slice(0, 5)) assert.ok(approveLearnedSkill(draft.id, draft.digest, person.id, now).ok);
  const late = now + 91 * DAY;
  assert.ok(approveLearnedSkill(drafts[5]!.id, drafts[5]!.digest, person.id, late).ok);
  assert.equal(listLearnedSkills(late).filter((s) => s.status === 'approved').length, 1);
});
