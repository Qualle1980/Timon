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
import { randomUUID } from 'node:crypto';
import { db } from './db.js';

/** Occurrences that make a rule. The owner's decision, 2026-12-03: an error may happen twice, not a third time. */
export const RULE_AFTER = 2;

export type PatternRow = {
  id: string;
  /** What the pattern was recognised by, readable: anchors, a daemon class, or first words. */
  label: string;
  /** What to avoid, in one line, already masked: the first recorded wording, or a model's once it gave one. */
  advice: string;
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
`;

/** Creates the pattern tables. A home that never turned learning on still has them after this. */
export function ensureLessonPatternSchema(): void {
  db.exec(PATTERN_SCHEMA_SQL);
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
const setAdvice = db.prepare(`UPDATE lesson_patterns SET advice = ? WHERE id = ?`);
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
  return promote.run(seen.at, patternId).changes > 0;
}

const recordAll = db.transaction((
  seen: Occurrence,
  marks: readonly { fingerprint: string; label: string; advice: string }[],
): string[] => {
  const promoted: string[] = [];
  for (const mark of marks) {
    const name = `fp:${mark.fingerprint}`;
    let patternId = (selectMark.get(name) as { pattern_id: string } | undefined)?.pattern_id;
    if (!patternId) {
      patternId = randomUUID();
      insertPattern.run(patternId, mark.label, mark.advice, seen.at, seen.at);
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

/** A better wording for the one pattern of a candidate. Left alone when the candidate counts in several. */
export function improveAdvice(candidateKey: string, advice: string): void {
  const own = selectEventsOfCandidate.all(candidateKey) as { pattern_id: string }[];
  if (own.length === 1) setAdvice.run(advice, own[0]!.pattern_id);
}

/** Every rule, the one seen last first. */
export function listRules(): PatternRow[] {
  return selectRules.all() as PatternRow[];
}

/** The classes named so far, newest first: what a model is shown so that it reuses one. */
export function knownClasses(limit: number): string[] {
  return (selectSlugs.all(limit) as { slug: string }[]).map((row) => row.slug);
}
