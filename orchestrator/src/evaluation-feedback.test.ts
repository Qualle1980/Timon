/**
 * The person's vote: one per job, counted once as a correction, never against
 * the builder when the score was too low, and its note as one rule in the
 * person's own words. Then the marks and pins of a rule. Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'timon-evaluation-feedback-'));
process.env.TIMON_HOME = home;
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { evaluateChain, evaluationSummary, getEvaluation, giveFeedback, verifyEvaluationChain } = await import('./evaluation.js');
const { lessonsIdle } = await import('./lessons.js');
const {
  ensureLessonPatternSchema, getPattern, keepRule, listRules, listShownRules, markRule, PINNED_MAX, pinRule, recordOccurrence,
} = await import('./lesson-patterns.js');

// Outside the home: the daemon takes no vault from inside its own folder.
const vault = mkdtempSync(join(tmpdir(), 'timon-evaluation-vault-'));
setSetting('TIMON_VAULT_PATH', vault);
setSetting('TIMON_EVALUATION_ENABLED', '1');
setSetting('TIMON_LESSONS_ENABLED', '1');
invalidateSettingsCache();

const owner = createTestAccount(dbApi, { email: 'feedback@example.test', name: 'Vote', passwordHash: 'x' });

function scoredJob(): string {
  const id = randomUUID();
  dbApi.createTask(id, 'job', 'coder', { type: 'code', ownerUserId: owner.id });
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'done' });
  evaluateChain(id, 'chain_end');
  return id;
}

function ruleRow(name: string): string {
  const [row] = recordOccurrence(
    { candidateKey: `key-${name}`, taskId: `task-${name}`, taskType: 'code', project: null, at: 1, ruleAfter: 1 },
    [{ fingerprint: name, label: name, advice: `Avoid ${name}` }],
  );
  return row!.id;
}

const disagree = (over: Partial<Parameters<typeof giveFeedback>[2]> = {}) =>
  ({ vote: 'disagree' as const, reasonCode: 'wrong_result' as const, note: null, remember: false, ...over });
const agree = { vote: 'agree' as const, reasonCode: null, note: null, remember: false };

test('one vote per person and job: the second replaces the first, and the rate follows the table', () => {
  const a = scoredJob();
  const b = scoredJob();
  assert.equal(evaluationSummary(owner.id).agreementRate, null);
  assert.equal(giveFeedback(owner.id, a, agree).ok, true);
  assert.equal(giveFeedback(owner.id, b, disagree()).ok, true);
  assert.equal(evaluationSummary(owner.id).agreementRate, 0.5);
  giveFeedback(owner.id, b, agree);
  assert.equal(evaluationSummary(owner.id).agreementRate, 1);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM evaluation_feedback`).get() as { n: number }).n, 2);
  assert.deepEqual(giveFeedback('someone-else', a, agree), { ok: false, why: 'not_found' });
});

test('a disagreement is a new revision with one correction; taking it back gives the points back', () => {
  const root = scoredJob();
  const before = getEvaluation(owner.id, root)!;
  giveFeedback(owner.id, root, disagree());
  const after = getEvaluation(owner.id, root)!;
  assert.equal(after.item.revision, before.item.revision + 1);
  assert.equal(after.facts.personCorrections, 1);
  assert.ok(after.item.score! < before.item.score!);
  giveFeedback(owner.id, root, agree);
  const back = getEvaluation(owner.id, root)!;
  assert.equal(back.facts.personCorrections, 0);
  assert.equal(back.item.score, before.item.score);
  assert.equal(verifyEvaluationChain(), true);
});

test('"score too low" is the evaluator\'s mistake: the builder loses nothing', () => {
  const root = scoredJob();
  const before = getEvaluation(owner.id, root)!;
  giveFeedback(owner.id, root, disagree({ reasonCode: 'score_too_low' }));
  const after = getEvaluation(owner.id, root)!;
  assert.equal(after.item.score, before.item.score);
  assert.equal(after.facts.personCorrections, 0);
});

test('"remember as a rule" makes exactly one rule, word for word, and still one correction', async () => {
  const root = scoredJob();
  const rulesBefore = listRules().length;
  // Another error of the same test file: its rule must not swallow the person's words.
  const other = ruleRow('other.test.ts');
  const words = 'Never touch other.test.ts without asking me first.';
  const result = giveFeedback(owner.id, root, disagree({ reasonCode: 'ignored_instruction', note: words, remember: true }));
  assert.ok(result.ok);
  assert.equal(result.detail.feedback!.remembered, true);
  assert.equal(result.detail.facts.personCorrections, 1, 'the vote and its rule are one correction');
  const made = listRules().filter((row) => row.id !== other);
  assert.equal(made.length, rulesBefore + 1);
  const rule = made.find((row) => row.advice === words)!;
  assert.ok(rule);
  assert.deepEqual([rule.helpful, rule.harmful], [0, 0]);

  markRule(rule.id, { subject: 'person', source: 'person', tag: 'harmful' });
  assert.ok(!listShownRules().some((row) => row.id === rule.id));
  giveFeedback(owner.id, root, disagree({ reasonCode: 'ignored_instruction', note: words, remember: true }));
  assert.equal(listRules().filter((row) => row.advice === words).length, 1, 'the same words are the same rule');
  assert.ok(listShownRules().some((row) => row.id === rule.id), 'remembering it again shows it again');
  await new Promise((resolve) => { setImmediate(resolve); });
  await lessonsIdle();
});

test('a note that looks like a secret is refused and nothing is stored', () => {
  const root = scoredJob();
  const secret = `use ghp_${'a1B2c3D4e5F6'.repeat(3)} for the upload`;
  assert.deepEqual(giveFeedback(owner.id, root, disagree({ note: secret, remember: true })), { ok: false, why: 'secret_note' });
  assert.equal(getEvaluation(owner.id, root)!.feedback, null);
});

test('without learning a rule is refused and the earlier vote stays', () => {
  const root = scoredJob();
  giveFeedback(owner.id, root, agree);
  setSetting('TIMON_LESSONS_ENABLED', '0');
  invalidateSettingsCache();
  try {
    assert.deepEqual(giveFeedback(owner.id, root, disagree({ note: 'Ask me first', remember: true })), { ok: false, why: 'cannot_remember' });
    assert.equal(getEvaluation(owner.id, root)!.feedback!.vote, 'agree');
  } finally {
    setSetting('TIMON_LESSONS_ENABLED', '1');
    invalidateSettingsCache();
  }
});

test('marks count once per subject and source; a margin of two harmful quiets the rule', () => {
  const id = ruleRow('judged');
  const judge = (chain: string, tag: 'helpful' | 'harmful') => markRule(id, { subject: `chain:${chain}`, source: 'judge', tag })!;
  judge('a', 'harmful');
  assert.equal(judge('a', 'harmful').harmful, 1, 'the same key counts once');
  assert.equal(judge('b', 'helpful').dormant_at, null);
  assert.equal(judge('c', 'harmful').dormant_at, null, 'two against one is a margin of one');
  const quiet = judge('d', 'harmful');
  assert.equal(quiet.dormant_reason, 'harmful');
  markRule(id, { subject: 'person', source: 'person', tag: 'helpful' });
  assert.equal(getPattern(id)!.dormant_reason, 'harmful', 'only Keep brings back what the count quieted');
  assert.equal(keepRule(id), true);
  const kept = getPattern(id)!;
  assert.deepEqual([kept.dormant_at, kept.dormant_reason, kept.harmful, kept.helpful], [null, null, 0, 2]);
});

test('a person switches a rule off alone, and takes that back', () => {
  const id = ruleRow('mine');
  pinRule(id, true);
  const off = markRule(id, { subject: 'person', source: 'person', tag: 'harmful' })!;
  assert.equal(off.dormant_reason, 'person');
  assert.equal(off.pinned_at, null, 'a quiet rule loses its pin');
  assert.equal(markRule(id, { subject: 'person', source: 'person', tag: 'helpful' })!.dormant_at, null);
});

test('at most ten rules are pinned', () => {
  const ids = Array.from({ length: PINNED_MAX + 1 }, (_, i) => ruleRow(`pin-${i}`));
  for (const id of ids.slice(0, PINNED_MAX)) assert.equal(pinRule(id, true), 'ok');
  assert.equal(pinRule(ids[0]!, true), 'ok', 'pinning twice is not a second pin');
  assert.equal(pinRule(ids.at(-1)!, true), 'limit');
  assert.equal(pinRule(ids[0]!, false), 'ok');
  assert.equal(pinRule(ids.at(-1)!, true), 'ok');
});

test('a table from before this version gets its columns, and its quiet rules their reason', () => {
  const id = ruleRow('old');
  db.prepare(`UPDATE lesson_patterns SET dormant_at = 5 WHERE id = ?`).run(id);
  for (const column of ['dormant_reason', 'helpful', 'harmful', 'pinned_at']) db.exec(`ALTER TABLE lesson_patterns DROP COLUMN ${column}`);
  ensureLessonPatternSchema();
  const row = getPattern(id)!;
  assert.deepEqual([row.dormant_reason, row.helpful, row.harmful, row.pinned_at], ['unhelped', 0, 0, null]);
});
