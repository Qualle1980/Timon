/**
 * Skills learned from experience: drafts in quarantine, approved by a person, never a right.
 *
 * A draft is proposed once the experience ledger (`experience.ts`) holds TWO similar runs that an
 * independent review passed at an exact commit: a `review` task of the run's verification chain,
 * DONE with the verdict `pass`, whose `reviewed_commit_sha` (a full 40-hex id the daemon wrote, not
 * a worker's sentence) names the commit it judged. A task's own "done" is no evidence. Two reviews
 * of the same commit are one run. Similar means the same task type, the same project and the same
 * family of title (`taskFamily`).
 *
 * The drafts live in their own table, beside the skill register and never in it: no folder the
 * register scans (`skill-registry.ts`, `skills.ts`) ever holds one, so no agent finds or loads a
 * draft. A person may rewrite the text and approves it against the SHA-256 of its exact bytes; any
 * change of the text, by the route or behind it, voids the approval. `loadApprovedLearnedSkill` is
 * the only way out, and checks that digest on every read.
 *
 * Learning never gives a right. `agent.ts` reads `allowed-tools` from a skill's front matter at
 * spawn (`readSkillsAllowedTools`), so a learned text may carry NO front matter at all, no
 * `allowed-tools` line anywhere and no `!` shell injection: refused when written, and stripped when
 * loaded should a text reach the row another way. Its name and lifecycle are Timon's columns.
 *
 * Proposing is behind TIMON_LESSONS_ENABLED (off by default). Nothing here writes to the vault,
 * calls a model or touches a task. The table is created on first use.
 */
import { createHash } from 'node:crypto';
import { neutralizeFences } from './browser-annotation-format.js';
import { db } from './db.js';
import { parseReviewVerdict } from './review-verdict.js';
import { redactText } from './secrets/redact.js';
import { settingBool } from './settings.js';
import { parseSkillFrontmatter } from './skills.js';
import { declaresAllowedTools } from './users/skills-mcp-guard.js';

/** Similar verified runs a draft needs (learning concept v2, 2026-12-02). */
export const LEARNED_SKILL_MIN_RUNS = 2;
/** A learned skill is a page of guidance, not a manual. */
export const LEARNED_SKILL_MAX_CHARS = 16_000;
/** The newest ledger rows read per pass: enough for months of reviews, bounded. */
const SCAN_LIMIT = 500;
const TITLE_MAX = 120;
const FULL_SHA = /^[0-9a-f]{40}$/;

export type VerifiedRun = {
  root_id: string;
  review_id: string;
  sha: string;
  task_type: string;
  project: string | null;
  family: string;
  title: string;
  ended_at: number;
};

export type LearnedSkillSource = { root_id: string; review_id: string; sha: string };

export type LearnedSkill = {
  id: string;
  title: string;
  task_type: string;
  project: string | null;
  family: string;
  sources: LearnedSkillSource[];
  runs: number;
  content: string;
  digest: string;
  /** True only while the approved digest is the digest of the text as it is now. */
  approved: boolean;
  approved_by: string | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
};

export type LearnedSkillRefusal = {
  code: 'lessons_skill_invalid' | 'lessons_skill_forbidden_metadata';
  message: string;
};

export type LearnedSkillResult =
  | { ok: true; skill: LearnedSkill }
  | { ok: false; status: number; code: LearnedSkillErrorCode; message: string };

export type LearnedSkillErrorCode =
  | LearnedSkillRefusal['code'] | 'lessons_skill_not_found' | 'lessons_skill_digest_mismatch';

type Row = {
  id: string;
  group_key: string;
  task_type: string;
  project: string | null;
  family: string;
  sources: string;
  content: string;
  approved_digest: string | null;
  approved_by: string | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
};

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS learned_skill_candidates (
  id TEXT PRIMARY KEY,
  group_key TEXT NOT NULL UNIQUE,
  task_type TEXT NOT NULL,
  project TEXT,
  family TEXT NOT NULL,
  sources TEXT NOT NULL,
  content TEXT NOT NULL,
  approved_digest TEXT,
  approved_by TEXT,
  approved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;`;

let schemaReady = false;
export function ensureLearnedSkillSchema(): void {
  if (schemaReady) return;
  db.exec(TABLE_SQL);
  schemaReady = true;
}

export function learnedSkillDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * The family of a task title: its conventional prefix (`fix(ci)`, `docs`), else its first word,
 * lower case. Null for a title without a word.
 */
export function taskFamily(title: string): string | null {
  const conventional = /^\s*([a-z]+)(?:\(([a-z0-9._/-]+)\))?!?:/i.exec(title);
  if (conventional) {
    const type = conventional[1]!.toLowerCase();
    return conventional[2] ? `${type}(${conventional[2].toLowerCase()})` : type;
  }
  const word = /^\s*([\p{L}\p{N}]+)/u.exec(title)?.[1];
  return word ? word.toLowerCase() : null;
}

/**
 * Why `content` may not be a learned skill, or null. Fails closed: any front matter, whatever its
 * keys (a harmless `name:` today is a parser difference tomorrow), an `allowed-tools` line anywhere
 * and Claude Code's `!`-command injection are refused.
 */
export function learnedSkillRefusal(content: unknown): LearnedSkillRefusal | null {
  if (typeof content !== 'string' || content.trim() === '') {
    return { code: 'lessons_skill_invalid', message: 'a learned skill needs a text' };
  }
  if (content.length > LEARNED_SKILL_MAX_CHARS) {
    return { code: 'lessons_skill_invalid', message: `a learned skill holds at most ${LEARNED_SKILL_MAX_CHARS} characters` };
  }
  if (/^[﻿\s]*---/.test(content) || declaresAllowedTools(content) || /^\s*allowed[-_]tools\s*:/im.test(content)) {
    return { code: 'lessons_skill_forbidden_metadata', message: 'a learned skill carries no front matter and no allowed-tools: it never grants a tool' };
  }
  if (/!`/.test(content)) {
    return { code: 'lessons_skill_forbidden_metadata', message: 'a learned skill runs no command when it is loaded' };
  }
  return null;
}

/** The text without any leading front matter block; null when a block never closes. */
function withoutFrontMatter(content: string): string | null {
  let rest = content.replace(/^﻿/, '');
  while (/^\s*---/.test(rest)) {
    const close = /^\s*---[^\n]*\n[\s\S]*?\n---[^\n]*(?:\n|$)/.exec(rest);
    if (!close) return null;
    rest = rest.slice(close[0].length);
  }
  return rest;
}

/** One line of a title, masked, without fences or backticks, bounded. */
function titleLine(text: string): string {
  const flat = neutralizeFences(redactText(text)).replace(/`/g, "'").replace(/\s+/g, ' ').trim();
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 1)}…` : flat;
}

const selectReviewRuns = db.prepare(
  `SELECT e.task_id AS review_id, e.ended_at AS ended_at,
          r.done_comment AS done_comment, r.reviewed_commit_sha AS sha,
          root.id AS root_id, root.type AS root_type, root.project AS project, root.title AS title
     FROM task_experience e
     JOIN tasks r ON r.id = e.task_id
     JOIN tasks root ON root.id = r.verification_root_id
    WHERE e.outcome = 'done' AND e.task_type = 'review'
      AND r.type = 'review' AND r.status = 'DONE'
      AND root.status = 'DONE' AND root.type <> 'review'
    ORDER BY e.ended_at DESC, e.id DESC
    LIMIT ?`,
);

type ReviewRunRow = {
  review_id: string; ended_at: number; done_comment: string | null; sha: string | null;
  root_id: string; root_type: string; project: string | null; title: string;
};

/**
 * The runs the ledger holds that an independent review passed at an exact commit, newest first,
 * one per verification chain (its latest passing review).
 */
export function verifiedRuns(): VerifiedRun[] {
  const out: VerifiedRun[] = [];
  const seen = new Set<string>();
  for (const row of selectReviewRuns.all(SCAN_LIMIT) as ReviewRunRow[]) {
    if (seen.has(row.root_id)) continue;
    if (!row.sha || !FULL_SHA.test(row.sha)) continue;
    if (parseReviewVerdict(row.done_comment).verdict !== 'pass') continue;
    const family = taskFamily(row.title);
    if (!family) continue;
    seen.add(row.root_id);
    out.push({
      root_id: row.root_id,
      review_id: row.review_id,
      sha: row.sha,
      task_type: row.root_type,
      project: row.project,
      family,
      title: row.title,
      ended_at: row.ended_at,
    });
  }
  return out;
}

function groupKeyOf(run: Pick<VerifiedRun, 'task_type' | 'project' | 'family'>): string {
  return JSON.stringify([run.task_type, run.project, run.family]);
}

function draftOf(runs: VerifiedRun[]): string {
  const first = runs[0]!;
  const where = first.project ? `project ${titleLine(first.project)}` : 'no project';
  const lines = [
    `# Learned draft: ${titleLine(first.family)} in ${where}`,
    '',
    `Timon drafted this from ${runs.length} runs that an independent review passed at an exact commit.`,
    'It is guidance to read, never a permission: it names no tool and changes no right.',
    'Rewrite the steps below before you approve it.',
    '',
    '## When to use',
    '',
    `A ${titleLine(first.task_type)} task in ${where} whose title starts with "${titleLine(first.family)}".`,
    '',
    '## Runs it comes from',
    '',
    ...runs.map((run) => `- ${titleLine(run.title)} (task ${run.root_id.slice(0, 8)}, review passed at ${run.sha.slice(0, 12)})`),
    '',
    '## Steps',
    '',
    '- Write the steps that worked here.',
    '',
  ];
  return lines.join('\n');
}

function view(row: Row): LearnedSkill {
  let sources: LearnedSkillSource[] = [];
  try { sources = JSON.parse(row.sources) as LearnedSkillSource[]; } catch { /* an unreadable list names no run */ }
  const digest = learnedSkillDigest(row.content);
  return {
    id: row.id,
    title: /^#\s+(.+)$/m.exec(row.content)?.[1]?.trim() ?? row.id,
    task_type: row.task_type,
    project: row.project,
    family: row.family,
    sources,
    runs: sources.length,
    content: row.content,
    digest,
    approved: row.approved_digest !== null && row.approved_digest === digest,
    approved_by: row.approved_by,
    approved_at: row.approved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowOf(id: string): Row | undefined {
  ensureLearnedSkillSchema();
  return db.prepare(`SELECT * FROM learned_skill_candidates WHERE id = ?`).get(id) as Row | undefined;
}

/**
 * Proposes a draft for every group of similar verified runs that reached the threshold and has none
 * yet; returns the drafts made by this pass. A group that already has a draft only gains its new
 * runs as sources: the text, perhaps edited and approved by the person, is never rewritten.
 */
export function proposeLearnedSkills(now: number = Date.now()): LearnedSkill[] {
  if (!settingBool('TIMON_LESSONS_ENABLED')) return [];
  ensureLearnedSkillSchema();
  const groups = new Map<string, VerifiedRun[]>();
  for (const run of verifiedRuns()) {
    const key = groupKeyOf(run);
    const runs = groups.get(key) ?? [];
    // Two chains that ended on one commit are one run, not two.
    if (!runs.some((other) => other.sha === run.sha)) runs.push(run);
    groups.set(key, runs);
  }
  const made: LearnedSkill[] = [];
  const write = db.transaction(() => {
    for (const [key, newestFirst] of groups) {
      if (newestFirst.length < LEARNED_SKILL_MIN_RUNS) continue;
      const runs = [...newestFirst].reverse();
      const sources = JSON.stringify(runs.map((r) => ({ root_id: r.root_id, review_id: r.review_id, sha: r.sha })));
      const existing = db.prepare(`SELECT * FROM learned_skill_candidates WHERE group_key = ?`).get(key) as Row | undefined;
      if (existing) {
        if (existing.sources !== sources) {
          db.prepare(`UPDATE learned_skill_candidates SET sources = ?, updated_at = ? WHERE id = ?`).run(sources, now, existing.id);
        }
        continue;
      }
      const first = runs[0]!;
      const id = `learned-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
      const content = draftOf(runs);
      // Timon's own draft goes through the same check as a person's text.
      if (learnedSkillRefusal(content)) continue;
      db.prepare(
        `INSERT INTO learned_skill_candidates
           (id, group_key, task_type, project, family, sources, content, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, key, first.task_type, first.project, first.family, sources, content, now, now);
      made.push(view(rowOf(id)!));
    }
  });
  write();
  return made;
}

/** The task chain's hook: never fails the caller, a draft is a side record. */
export function proposeLearnedSkillsSafely(): void {
  try {
    proposeLearnedSkills();
  } catch (err) {
    console.error(`[learned-skills] could not propose drafts: ${(err as Error).message}`);
  }
}

/** Every draft, the newest first. For the person's review only, never for an agent. */
export function listLearnedSkills(): LearnedSkill[] {
  ensureLearnedSkillSchema();
  return (db.prepare(`SELECT * FROM learned_skill_candidates ORDER BY created_at DESC, id ASC`).all() as Row[]).map(view);
}

const notFound = (id: string): LearnedSkillResult => ({
  ok: false, status: 404, code: 'lessons_skill_not_found', message: `no learned skill ${id}`,
});

/** Replaces the text of a draft. Whatever was approved before is no longer the text: voided. */
export function setLearnedSkillContent(id: string, content: unknown, now: number = Date.now()): LearnedSkillResult {
  const row = rowOf(id);
  if (!row) return notFound(id);
  const refusal = learnedSkillRefusal(content);
  if (refusal) return { ok: false, status: 400, ...refusal };
  db.prepare(
    `UPDATE learned_skill_candidates
        SET content = ?, approved_digest = NULL, approved_by = NULL, approved_at = NULL, updated_at = ?
      WHERE id = ?`,
  ).run(content as string, now, id);
  return { ok: true, skill: view(rowOf(id)!) };
}

/**
 * Approves the text whose digest the person saw. A digest that is not the one of the text as it is
 * now approves nothing: the text moved after they read it.
 */
export function approveLearnedSkill(id: string, digest: unknown, userId: string, now: number = Date.now()): LearnedSkillResult {
  const row = rowOf(id);
  if (!row) return notFound(id);
  const current = learnedSkillDigest(row.content);
  if (typeof digest !== 'string' || digest !== current) {
    return {
      ok: false, status: 409, code: 'lessons_skill_digest_mismatch',
      message: 'the text changed since it was read: read it again and approve what you read',
    };
  }
  const refusal = learnedSkillRefusal(row.content);
  if (refusal) return { ok: false, status: 400, ...refusal };
  db.prepare(
    `UPDATE learned_skill_candidates SET approved_digest = ?, approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?`,
  ).run(current, userId, now, now, id);
  return { ok: true, skill: view(rowOf(id)!) };
}

/** Takes an approval back. The draft stays, in quarantine. */
export function revokeLearnedSkill(id: string, now: number = Date.now()): LearnedSkillResult {
  const row = rowOf(id);
  if (!row) return notFound(id);
  db.prepare(
    `UPDATE learned_skill_candidates SET approved_digest = NULL, approved_by = NULL, approved_at = NULL, updated_at = ? WHERE id = ?`,
  ).run(now, id);
  return { ok: true, skill: view(rowOf(id)!) };
}

/**
 * The approved text of a learned skill, or null. The digest is checked on every read; any front
 * matter is dropped, so whatever reached the row carries no tool and no permission.
 */
export function loadApprovedLearnedSkill(id: string): { id: string; content: string; digest: string } | null {
  const row = rowOf(id);
  if (!row || !row.approved_digest) return null;
  const digest = learnedSkillDigest(row.content);
  if (digest !== row.approved_digest) return null;
  const body = withoutFrontMatter(row.content);
  if (body === null) return null;
  if (declaresAllowedTools(body) || parseSkillFrontmatter(body).allowed_tools?.length || /!`/.test(body)) return null;
  return { id: row.id, content: body, digest };
}
