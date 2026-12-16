/**
 * Which errors came back. A pattern is one kind of error, recognised by its fingerprints
 * (`lesson-fingerprint.ts`) and, when a model named one, by its class. It belongs to no project:
 * the same mistake in another project is the same pattern.
 *
 * An occurrence is one lesson candidate. The pair (pattern, candidate) is the primary key, so an
 * event reported twice, which has one candidate key, is counted once. At the second occurrence the
 * pattern becomes a rule, and stays one: a rule is what every later task is told beforehand
 * (`lesson-hints.ts`).
 *
 * The tables are created on first use, like `lesson_candidates`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { db } from './db.js';
import { findingText } from './review-verdict.js';
import { adviceText, adviceUsable, cap, directiveShaped, rank } from './playbook.js';

/** Occurrences that make a rule. The owner's decision, 2026-12-03: an error may happen twice, not a third time. */
export const RULE_AFTER = 2;

/**
 * Occurrences in tasks that had been shown the rule, after which it goes quiet. A rule that did not
 * prevent its error twice is wrong or worded badly, and it still costs every task its line (the
 * owner's decision, 2026-12-04; the pattern is n8n Nod's auto-demotion of a learned skill).
 */
export const DORMANT_AFTER = 2;

/** A rule marked harmful this many times more than helpful goes quiet. A person's own mark does it alone. */
export const HARMFUL_MARGIN = 2;

/** Insights of the evaluator's model that may wait at once for its daily look at them; a new one pushes the oldest out. */
export const PROPOSALS_MAX = 30;

/** Rules a person may pin at once. */
export const PINNED_MAX = 10;

export type DormantReason = 'unhelped' | 'harmful' | 'capped' | 'person';
export type RuleTag = 'helpful' | 'harmful';

export type PatternRow = {
  id: string;
  /** What the pattern was recognised by, readable: anchors, a daemon class, or first words. */
  label: string;
  /**
   * What to avoid, in one line, already masked: what later tasks are shown. The first recorded
   * wording (a person's own words for a correction), or a model's once a person confirmed it.
   */
  advice: string;
  /**
   * A model's wording, waiting. The model read the task's record, web pages and tool output
   * included, and this line would reach every task of every project: it is shown to no task until a
   * person takes it over (`confirmAdvice`) or the evaluator does on its daily look at what waits,
   * without that record in front of it (`adoptAdvice`). NULL when none waits.
   */
  model_advice: string | null;
  /** When a person last took a model's wording over; NULL when the advice never came from a model. */
  advice_confirmed_at: number | null;
  /** When the evaluator took the wording over by itself; NULL when it did not, or a person decided since. */
  adopted_at: number | null;
  /** What tasks were shown before that; NULL when there was nothing (an insight became a rule). */
  advice_before: string | null;
  /** When a person took back what the evaluator had taken over: it leaves this pattern alone since. */
  adopt_refused_at: number | null;
  /** Occurrences in a task that had been shown this rule beforehand: times the rule did not help. */
  unhelped: number;
  /**
   * When the rule went quiet after `DORMANT_AFTER` occurrences it did not prevent; NULL while it is
   * shown. A quiet rule is still a rule and still counts; no task is shown it until a person keeps it.
   */
  dormant_at: number | null;
  /** Why it went quiet; NULL while it is shown. `capped`: the rule book was full (`PLAYBOOK_MAX`). */
  dormant_reason: DormantReason | null;
  /** Marks that the rule helped or did harm (`lesson_rule_marks`), one per subject and source. */
  helpful: number;
  harmful: number;
  /** When a person pinned the rule; NULL when not pinned. A rule that goes quiet loses its pin. */
  pinned_at: number | null;
  /** A class a model named, lower case with dashes; NULL when none did. */
  slug: string | null;
  /** JSON list of the task types it occurred in. */
  task_types: string;
  /** JSON list of the projects it occurred in. */
  projects: string;
  occurrences: number;
  state: 'seen' | 'rule';
  rule_at: number | null;
  first_at: number;
  last_at: number;
};

const PATTERN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS lesson_patterns (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  advice TEXT NOT NULL,
  model_advice TEXT,
  advice_confirmed_at INTEGER,
  adopted_at INTEGER,
  advice_before TEXT,
  adopt_refused_at INTEGER,
  unhelped INTEGER NOT NULL DEFAULT 0,
  dormant_at INTEGER,
  dormant_reason TEXT,
  helpful INTEGER NOT NULL DEFAULT 0,
  harmful INTEGER NOT NULL DEFAULT 0,
  pinned_at INTEGER,
  slug TEXT,
  task_types TEXT NOT NULL DEFAULT '[]',
  projects TEXT NOT NULL DEFAULT '[]',
  occurrences INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'seen' CHECK (state IN ('seen', 'rule')),
  rule_at INTEGER,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_lesson_patterns_state ON lesson_patterns(state, last_at DESC);
CREATE TABLE IF NOT EXISTS lesson_pattern_marks (
  mark TEXT PRIMARY KEY,
  pattern_id TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lesson_pattern_events (
  pattern_id TEXT NOT NULL,
  candidate_key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (pattern_id, candidate_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_lesson_pattern_events_candidate ON lesson_pattern_events(candidate_key);
CREATE TABLE IF NOT EXISTS lesson_rule_shown (
  task_id TEXT NOT NULL,
  pattern_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (task_id, pattern_id)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lesson_rule_marks (
  pattern_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('judge', 'person')),
  tag TEXT NOT NULL CHECK (tag IN ('helpful', 'harmful')),
  at INTEGER NOT NULL,
  PRIMARY KEY (pattern_id, subject, source)
) WITHOUT ROWID;
`;

/** Creates the pattern tables. A home that never turned learning on still has them after this. */
export function ensureLessonPatternSchema(): void {
  db.exec(PATTERN_SCHEMA_SQL);
  // A table made before the model's wording waited for a person: add its two columns.
  const columns = new Set((db.prepare(`PRAGMA table_info(lesson_patterns)`).all() as { name: string }[]).map((c) => c.name));
  if (!columns.has('model_advice')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN model_advice TEXT`);
  if (!columns.has('advice_confirmed_at')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN advice_confirmed_at INTEGER`);
  if (!columns.has('adopted_at')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN adopted_at INTEGER`);
  if (!columns.has('advice_before')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN advice_before TEXT`);
  if (!columns.has('adopt_refused_at')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN adopt_refused_at INTEGER`);
  if (!columns.has('unhelped')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN unhelped INTEGER NOT NULL DEFAULT 0`);
  if (!columns.has('dormant_at')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN dormant_at INTEGER`);
  if (!columns.has('helpful')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN helpful INTEGER NOT NULL DEFAULT 0`);
  if (!columns.has('harmful')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN harmful INTEGER NOT NULL DEFAULT 0`);
  if (!columns.has('pinned_at')) db.exec(`ALTER TABLE lesson_patterns ADD COLUMN pinned_at INTEGER`);
  if (!columns.has('dormant_reason')) {
    db.exec(`ALTER TABLE lesson_patterns ADD COLUMN dormant_reason TEXT`);
    // Until then a rule could go quiet for one reason only.
    db.exec(`UPDATE lesson_patterns SET dormant_reason = 'unhelped' WHERE dormant_at IS NOT NULL`);
  }
  // Findings were stored as the reviewer's raw JSON until 15/12/2026: the same words, as a sentence.
  const raw = db.prepare(`SELECT id, advice FROM lesson_patterns WHERE advice LIKE '{"%'`).all() as { id: string; advice: string }[];
  for (const { id, advice } of raw) {
    const text = findingText(advice);
    if (text) db.prepare(`UPDATE lesson_patterns SET advice = ? WHERE id = ?`).run(text, id);
  }
}

ensureLessonPatternSchema();

const selectPattern = db.prepare(`SELECT * FROM lesson_patterns WHERE id = ?`);
const selectMark = db.prepare(`SELECT pattern_id FROM lesson_pattern_marks WHERE mark = ?`);
const insertMark = db.prepare(`INSERT OR IGNORE INTO lesson_pattern_marks (mark, pattern_id) VALUES (?, ?)`);
const moveMarks = db.prepare(`UPDATE lesson_pattern_marks SET pattern_id = ? WHERE pattern_id = ?`);
const insertPattern = db.prepare(
  `INSERT INTO lesson_patterns (id, label, advice, first_at, last_at) VALUES (?, ?, ?, ?, ?)`,
);
const deletePattern = db.prepare(`DELETE FROM lesson_patterns WHERE id = ?`);
const insertEvent = db.prepare(
  `INSERT OR IGNORE INTO lesson_pattern_events (pattern_id, candidate_key, task_id, at) VALUES (?, ?, ?, ?)`,
);
const deleteEvent = db.prepare(`DELETE FROM lesson_pattern_events WHERE pattern_id = ? AND candidate_key = ?`);
const selectEventsOfCandidate = db.prepare(
  `SELECT pattern_id, task_id, at FROM lesson_pattern_events WHERE candidate_key = ?`,
);
const selectEventsOfPattern = db.prepare(
  `SELECT candidate_key, task_id, at FROM lesson_pattern_events WHERE pattern_id = ? ORDER BY at ASC, candidate_key ASC`,
);
const countEvents = db.prepare(`SELECT COUNT(*) AS n FROM lesson_pattern_events WHERE pattern_id = ?`);
const updateCounted = db.prepare(
  `UPDATE lesson_patterns SET occurrences = @occurrences, task_types = @task_types, projects = @projects,
          last_at = MAX(last_at, @at) WHERE id = @id`,
);
const promote = db.prepare(`UPDATE lesson_patterns SET state = 'rule', rule_at = ? WHERE id = ? AND state = 'seen'`);
const proposeAdvice = db.prepare(`UPDATE lesson_patterns SET model_advice = ? WHERE id = ? AND advice != ?`);
const takeOverAdvice = db.prepare(
  `UPDATE lesson_patterns SET advice = model_advice, model_advice = NULL, advice_confirmed_at = ?,
          adopted_at = NULL, advice_before = NULL
    WHERE id = ? AND model_advice IS NOT NULL`,
);
// A second take-over keeps the first one's earlier wording: taking back returns to what stood before any.
const adopt = db.prepare(
  `UPDATE lesson_patterns SET
          advice_before = CASE WHEN occurrences = 0 THEN NULL WHEN adopted_at IS NULL THEN advice ELSE advice_before END,
          advice = model_advice, model_advice = NULL, adopted_at = @at
    WHERE id = @id AND model_advice = @text AND adopt_refused_at IS NULL`,
);
const dropAdvice = db.prepare(`UPDATE lesson_patterns SET model_advice = NULL WHERE id = ? AND model_advice = ?`);
const putBack = db.prepare(
  `UPDATE lesson_patterns SET advice = COALESCE(advice_before, advice), advice_before = NULL, adopted_at = NULL, adopt_refused_at = ?
    WHERE id = ?`,
);
// A proposal is the one pattern without an occurrence: every other is opened with its first.
const insertProposal = db.prepare(
  `INSERT INTO lesson_patterns (id, label, advice, model_advice, task_types, projects, first_at, last_at)
   VALUES (@id, 'insight', @text, @text, @task_types, @projects, @at, @at)`,
);
const trimProposals = db.prepare(
  `DELETE FROM lesson_patterns WHERE id IN (
     SELECT id FROM lesson_patterns WHERE state = 'seen' AND occurrences = 0 AND model_advice IS NOT NULL
      ORDER BY first_at DESC, id DESC LIMIT -1 OFFSET ?)`,
);
const insertShown = db.prepare(`INSERT OR IGNORE INTO lesson_rule_shown (task_id, pattern_id, at) VALUES (?, ?, ?)`);
const selectShown = db.prepare(`SELECT 1 FROM lesson_rule_shown WHERE task_id = ? AND pattern_id = ?`);
const bumpUnhelped = db.prepare(`UPDATE lesson_patterns SET unhelped = unhelped + 1 WHERE id = ? AND state = 'rule'`);
const quiet = db.prepare(
  `UPDATE lesson_patterns SET dormant_at = ?, dormant_reason = 'unhelped', pinned_at = NULL
    WHERE id = ? AND dormant_at IS NULL AND unhelped >= ?`,
);
const quietFor = db.prepare(
  `UPDATE lesson_patterns SET dormant_at = ?, dormant_reason = ?, pinned_at = NULL WHERE id = ? AND dormant_at IS NULL`,
);
const upsertRuleMark = db.prepare(
  `INSERT INTO lesson_rule_marks (pattern_id, subject, source, tag, at) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT (pattern_id, subject, source) DO UPDATE SET tag = excluded.tag, at = excluded.at`,
);
const deleteHarmfulMarks = db.prepare(`DELETE FROM lesson_rule_marks WHERE pattern_id = ? AND tag = 'harmful'`);
const deleteRuleMarks = db.prepare(`DELETE FROM lesson_rule_marks WHERE pattern_id = ?`);
const countRuleMarks = db.prepare(
  `UPDATE lesson_patterns SET
     helpful = (SELECT COUNT(*) FROM lesson_rule_marks m WHERE m.pattern_id = lesson_patterns.id AND m.tag = 'helpful'),
     harmful = (SELECT COUNT(*) FROM lesson_rule_marks m WHERE m.pattern_id = lesson_patterns.id AND m.tag = 'harmful')
   WHERE id = ?`,
);
const setPinned = db.prepare(`UPDATE lesson_patterns SET pinned_at = ? WHERE id = ?`);
const countPinned = db.prepare(`SELECT COUNT(*) AS n FROM lesson_patterns WHERE pinned_at IS NOT NULL`);
const wake = db.prepare(`UPDATE lesson_patterns SET dormant_at = NULL, dormant_reason = NULL, unhelped = 0 WHERE id = ? AND dormant_at IS NOT NULL`);
const selectDormant = db.prepare(
  `SELECT * FROM lesson_patterns WHERE state = 'rule' AND dormant_at IS NOT NULL ORDER BY dormant_at DESC, id ASC LIMIT ?`,
);
const selectWaiting = db.prepare(
  `SELECT * FROM lesson_patterns WHERE model_advice IS NOT NULL ORDER BY (state = 'rule') DESC, last_at DESC, id ASC LIMIT ?`,
);
const setSlug = db.prepare(`UPDATE lesson_patterns SET slug = ? WHERE id = ? AND slug IS NULL`);
const selectRules = db.prepare(`SELECT * FROM lesson_patterns WHERE state = 'rule' ORDER BY last_at DESC, id ASC`);
const selectSlugs = db.prepare(
  `SELECT slug FROM lesson_patterns WHERE slug IS NOT NULL ORDER BY last_at DESC, id ASC LIMIT ?`,
);

function listOf(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function withItem(raw: string, item: string | null): string {
  const list = listOf(raw);
  if (item && !list.includes(item)) list.push(item);
  return JSON.stringify(list);
}

export function getPattern(id: string): PatternRow | undefined {
  return selectPattern.get(id) as PatternRow | undefined;
}

/** The task types and projects of a pattern, as lists. */
export function patternScope(row: PatternRow): { taskTypes: string[]; projects: string[] } {
  return { taskTypes: listOf(row.task_types), projects: listOf(row.projects) };
}

/** The occurrences of a pattern, oldest first. */
export function patternEvents(id: string): { candidate_key: string; task_id: string; at: number }[] {
  return selectEventsOfPattern.all(id) as { candidate_key: string; task_id: string; at: number }[];
}

/** The patterns a candidate counts in. */
export function patternsOfCandidate(candidateKey: string): PatternRow[] {
  return (selectEventsOfCandidate.all(candidateKey) as { pattern_id: string }[])
    .map(({ pattern_id }) => getPattern(pattern_id))
    .filter((row): row is PatternRow => row !== undefined);
}

export type Occurrence = {
  candidateKey: string;
  taskId: string;
  taskType: string;
  project: string | null;
  at: number;
  /**
   * Occurrences that make this one a rule, `RULE_AFTER` when absent. A person's correction passes 1:
   * the error already cost them a stop and their words, and waiting for a second time would cost it
   * again (the owner's decision, 2026-12-03).
   */
  ruleAfter?: number;
};

/** Counts the candidate in `patternId` once, and makes the pattern a rule when it reached its count. True when it just became one. */
function count(patternId: string, seen: Occurrence): boolean {
  const added = insertEvent.run(patternId, seen.candidateKey, seen.taskId, seen.at).changes > 0;
  // The task was told this rule before it started, and made the error anyway.
  if (added && selectShown.get(seen.taskId, patternId) !== undefined && bumpUnhelped.run(patternId).changes > 0) {
    quiet.run(seen.at, patternId, DORMANT_AFTER);
  }
  const row = getPattern(patternId);
  if (!row) return false;
  const occurrences = (countEvents.get(patternId) as { n: number }).n;
  updateCounted.run({
    id: patternId,
    occurrences,
    task_types: added ? withItem(row.task_types, seen.taskType) : row.task_types,
    projects: added ? withItem(row.projects, seen.project) : row.projects,
    at: seen.at,
  });
  if (occurrences < (seen.ruleAfter ?? RULE_AFTER) || row.state === 'rule') return false;
  const promoted = promote.run(seen.at, patternId).changes > 0;
  if (promoted) makeRoom(patternId, seen.at);
  return promoted;
}

/**
 * Keeps the rule book bounded: the weakest unpinned rules go quiet, none is deleted. The rule that
 * just came in (or that the person just brought back) stays, or a full book would learn nothing.
 */
function makeRoom(newcomer: string, now: number): void {
  const rules = listShownRules().map((rule) => (rule.id === newcomer ? { ...rule, pinned_at: rule.pinned_at ?? now } : rule));
  for (const id of cap(rules)) quietFor.run(now, 'capped', id);
}

const recordAll = db.transaction((
  seen: Occurrence,
  marks: readonly { fingerprint: string; label: string; advice: string }[],
): string[] => {
  const promoted: string[] = [];
  for (const mark of marks) {
    // A verdict dump, raw JSON, or a one-line file remark is no sentence of advice.
    // A locator or a trailing checks dump is dropped so a new row keeps the sentence only.
    const advice = adviceText(mark.advice);
    if (!adviceUsable(advice)) continue;
    const name = `fp:${mark.fingerprint}`;
    let patternId = (selectMark.get(name) as { pattern_id: string } | undefined)?.pattern_id;
    if (!patternId) {
      patternId = randomUUID();
      insertPattern.run(patternId, mark.label, advice, seen.at, seen.at);
      insertMark.run(name, patternId);
    }
    if (count(patternId, seen)) promoted.push(patternId);
  }
  return promoted;
});

/**
 * Counts one candidate in the pattern of each of its fingerprints, opening a pattern for a
 * fingerprint not seen before. Returns the patterns that became a rule by it.
 */
export function recordOccurrence(
  seen: Occurrence,
  marks: readonly { fingerprint: string; label: string; advice: string }[],
): PatternRow[] {
  return recordAll(seen, marks).map((id) => getPattern(id)).filter((row): row is PatternRow => row !== undefined);
}

const attach = db.transaction((seen: Occurrence, slug: string): string | null => {
  const own = selectEventsOfCandidate.all(seen.candidateKey) as { pattern_id: string }[];
  // A candidate with several findings has no single class: the model's one word cannot say which.
  if (own.length !== 1) return null;
  const mine = own[0]!.pattern_id;
  const name = `slug:${slug}`;
  const named = (selectMark.get(name) as { pattern_id: string } | undefined)?.pattern_id;
  if (!named) {
    insertMark.run(name, mine);
    setSlug.run(slug, mine);
    return null;
  }
  if (named === mine) return null;
  const alone = (countEvents.get(mine) as { n: number }).n === 1;
  if (alone) {
    // The pattern opened for this candidate was the named one under other words: fold it in.
    deleteEvent.run(mine, seen.candidateKey);
    moveMarks.run(named, mine);
    deleteRuleMarks.run(mine);
    deletePattern.run(mine);
  }
  return count(named, seen) ? named : null;
});

/**
 * A model named the class of a candidate's error. A class seen before joins the candidate to that
 * pattern, however differently the two were worded; a new one is kept as one more way to recognise
 * the candidate's own pattern. Returns the pattern that became a rule by it, if any.
 */
export function attachClass(seen: Occurrence, slug: string): PatternRow | null {
  const promoted = attach(seen, slug);
  return promoted ? getPattern(promoted) ?? null : null;
}

/**
 * A model's wording for the one pattern of a candidate, kept as a proposal: the advice tasks are
 * shown stays as it was until it is taken over. That also keeps a person's correction their
 * own words when a later error of the same class brings a model's. Left alone when the candidate
 * counts in several patterns, or when the wording is the advice already shown.
 */
export function improveAdvice(candidateKey: string, advice: string): void {
  const text = adviceText(advice);
  if (!adviceUsable(text)) return;
  const own = selectEventsOfCandidate.all(candidateKey) as { pattern_id: string }[];
  if (own.length === 1) proposeAdvice.run(text, own[0]!.pattern_id, text);
}

const propose = db.transaction((text: string, scope: { taskType: string | null; project: string | null }, now: number): boolean => {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const id = randomUUID();
  // The mark outlives the proposal: an insight pushed out or taken over is not proposed again.
  if (insertMark.run(`insight:${createHash('sha256').update(words).digest('hex')}`, id).changes === 0) return false;
  insertProposal.run({ id, text, task_types: withItem('[]', scope.taskType), projects: withItem('[]', scope.project), at: now });
  trimProposals.run(PROPOSALS_MAX);
  return true;
});

/**
 * An insight of the evaluator's model, waiting like a model's wording (`model_advice`). It is no
 * rule and reaches no task until it is taken over (`confirmAdvice`, `adoptAdvice`). False when the same words came before.
 */
export function proposeRule(text: string, scope: { taskType: string | null; project: string | null }, now: number = Date.now()): boolean {
  const advice = adviceText(text);
  if (!adviceUsable(advice)) return false;
  return propose(advice, scope, now);
}

const confirmOne = db.transaction((patternId: string, now: number): boolean => {
  if (takeOverAdvice.run(now, patternId).changes === 0) return false;
  // A proposal has no error to count to two: the person's yes makes it a rule.
  if (getPattern(patternId)!.occurrences === 0 && promote.run(now, patternId).changes > 0) makeRoom(patternId, now);
  return true;
});

/** A person takes a model's waiting wording over. False when none waits on this pattern. */
export function confirmAdvice(patternId: string, now: number = Date.now()): boolean {
  return confirmOne(patternId, now);
}

const adoptOne = db.transaction((patternId: string, text: string, now: number): boolean => {
  if (directiveShaped(text) || adopt.run({ id: patternId, text, at: now }).changes === 0) return false;
  if (getPattern(patternId)!.occurrences === 0 && promote.run(now, patternId).changes > 0) makeRoom(patternId, now);
  return true;
});

/**
 * The evaluator takes over a waiting wording it looked at (`evaluation-lessons.ts`). `text` is the
 * wording it was shown: another one that came meanwhile waits for its own look. False as well for a
 * text shaped like an order, and on a pattern where a person took an earlier one back.
 */
export function adoptAdvice(patternId: string, text: string, now: number = Date.now()): boolean {
  return adoptOne(patternId, text, now);
}

/** Forgets a pattern that only ever was an insight. Its mark stays: the same words are not proposed again. */
function forgetInsight(patternId: string): void {
  deleteRuleMarks.run(patternId);
  deletePattern.run(patternId);
}

const discardOne = db.transaction((patternId: string, text: string): boolean => {
  const row = getPattern(patternId);
  if (!row || row.model_advice !== text) return false;
  if (row.occurrences === 0 && row.state === 'seen') forgetInsight(patternId);
  else dropAdvice.run(patternId, text);
  return true;
});

/** The evaluator does not want a waiting wording: the advice stays as it was, a mere insight goes. */
export function discardAdvice(patternId: string, text: string): boolean {
  return discardOne(patternId, text);
}

const undoOne = db.transaction((patternId: string, now: number): boolean => {
  const row = getPattern(patternId);
  if (!row || row.adopted_at === null) return false;
  if (row.occurrences === 0) forgetInsight(patternId);
  else putBack.run(now, patternId);
  return true;
});

/** A person takes back what the evaluator took over: the earlier wording returns, a rule made from an insight goes. */
export function undoAdoption(patternId: string, now: number = Date.now()): boolean {
  return undoOne(patternId, now);
}

/** Patterns whose model wording waits, rules first, the one seen last first. */
export function patternsAwaitingWording(limit: number): PatternRow[] {
  return selectWaiting.all(limit) as PatternRow[];
}

/** Every rule, the one seen last first, quiet ones included. */
export function listRules(): PatternRow[] {
  return selectRules.all() as PatternRow[];
}

/** The rules a task may be shown, the most useful first (`rank`): every rule but the quiet ones. */
export function listShownRules(): PatternRow[] {
  // Existing verdict dumps stay in the table; they are not shown or put into a worker's order.
  return rank(listRules().filter((row) => row.dormant_at === null && adviceUsable(row.advice)));
}

/** Notes that `taskId` was shown these rules, so an error it makes anyway counts against them. */
export function recordRulesShown(taskId: string, patternIds: readonly string[], now: number = Date.now()): void {
  for (const id of patternIds) insertShown.run(taskId, id, now);
}

/** Rules gone quiet, the latest first: what the person decides on. */
export function dormantRules(limit: number): PatternRow[] {
  return selectDormant.all(limit) as PatternRow[];
}

const keep = db.transaction((patternId: string, now: number): boolean => {
  if (wake.run(patternId).changes === 0) return false;
  deleteHarmfulMarks.run(patternId);
  countRuleMarks.run(patternId);
  makeRoom(patternId, now);
  return true;
});

/**
 * A person keeps a quiet rule: shown again, its misses and its harmful marks back to zero, or the
 * next mark would quiet it at once. False when it was not quiet.
 */
export function keepRule(patternId: string, now: number = Date.now()): boolean {
  return keep(patternId, now);
}

const markOne = db.transaction((patternId: string, mark: RuleMark, now: number): PatternRow | null => {
  const before = getPattern(patternId);
  if (!before || before.state !== 'rule') return null;
  upsertRuleMark.run(patternId, mark.subject, mark.source, mark.tag, now);
  countRuleMarks.run(patternId);
  const row = getPattern(patternId)!;
  if (mark.source === 'person') {
    if (mark.tag === 'harmful') quietFor.run(now, 'person', patternId);
    // The person takes back what they switched off themselves; a rule quiet for another reason stays so.
    else if (row.dormant_reason === 'person') {
      wake.run(patternId);
      makeRoom(patternId, now);
    }
  } else if (row.harmful - row.helpful >= HARMFUL_MARGIN) {
    quietFor.run(now, 'harmful', patternId);
  }
  return getPattern(patternId)!;
});

export type RuleMark = {
  /** What the mark is about: `person`, or `chain:<id>` for the evaluator's. */
  subject: string;
  source: 'person' | 'judge';
  tag: RuleTag;
};

/**
 * Marks a rule as helpful or harmful. One mark per subject and source: a second one replaces the
 * first and is not counted twice. Returns the rule, or null when `patternId` is no rule.
 */
export function markRule(patternId: string, mark: RuleMark, now: number = Date.now()): PatternRow | null {
  return markOne(patternId, mark, now);
}

export type PinResult = 'ok' | 'not_shown' | 'limit';

const pinOne = db.transaction((patternId: string, pinned: boolean, now: number): PinResult => {
  const row = getPattern(patternId);
  if (!row || row.state !== 'rule' || row.dormant_at !== null) return 'not_shown';
  if (!pinned) setPinned.run(null, patternId);
  else if (row.pinned_at === null) {
    if ((countPinned.get() as { n: number }).n >= PINNED_MAX) return 'limit';
    setPinned.run(now, patternId);
  }
  return 'ok';
});

/** Pins a shown rule, or lets it go. A quiet rule is kept first (`keepRule`), then pinned. */
export function pinRule(patternId: string, pinned: boolean, now: number = Date.now()): PinResult {
  return pinOne(patternId, pinned, now);
}

/** The classes named so far, newest first: what a model is shown so that it reuses one. */
export function knownClasses(limit: number): string[] {
  return (selectSlugs.all(limit) as { slug: string }[]).map((row) => row.slug);
}
