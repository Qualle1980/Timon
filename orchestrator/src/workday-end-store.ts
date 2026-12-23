/**
 * Persistence for end-of-workday runs: one small table so the morning report
 * survives a restart. Schema lives here (like evaluation_judgements), not in
 * the main db bootstrap.
 */
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import {
  ADVISER_ENTRIES_MAX,
  NEWS_PROPOSALS_MAX,
  UNSAVED_LIST_MAX,
  type NewsProposal,
  WORKDAY_END_STEPS,
  type UnsavedProject,
  type WorkdayRun,
  type WorkdayRunState,
  type WorkdayStep,
  type WorkdayStepId,
  type WorkdayStepResult,
  type WorkdayStepState,
} from './workday-end-types.js';

db.exec(`
CREATE TABLE IF NOT EXISTS workday_end_runs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  probe INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  deadline_at TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  report_dismissed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_workday_end_runs_started ON workday_end_runs(started_at);
`);

type Row = {
  id: string;
  state: string;
  probe: number;
  started_at: string;
  ended_at: string | null;
  deadline_at: string;
  steps_json: string;
  report_dismissed: number;
};

const insertStmt = db.prepare(
  `INSERT INTO workday_end_runs (id, state, probe, started_at, ended_at, deadline_at, steps_json, report_dismissed)
   VALUES (@id, @state, @probe, @started_at, @ended_at, @deadline_at, @steps_json, @report_dismissed)`,
);

const updateStmt = db.prepare(
  `UPDATE workday_end_runs SET state = @state, ended_at = @ended_at, steps_json = @steps_json,
    report_dismissed = @report_dismissed WHERE id = @id`,
);

const selectOne = db.prepare(`SELECT * FROM workday_end_runs WHERE id = ?`);
const selectLatest = db.prepare(`SELECT * FROM workday_end_runs ORDER BY started_at DESC LIMIT 1`);
const selectUnfinished = db.prepare(
  `SELECT * FROM workday_end_runs WHERE state = 'running' ORDER BY started_at ASC`,
);

function emptySteps(): WorkdayStep[] {
  return WORKDAY_END_STEPS.map((id) => ({
    id,
    state: 'waiting' as const,
    startedAt: null,
    endedAt: null,
    detail: '',
    done: null,
    total: null,
  }));
}

function parseLeftovers(raw: unknown): WorkdayStepResult['leftovers'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const L = raw as Record<string, unknown>;
  const entriesRaw = Array.isArray(L.entries) ? L.entries : [];
  const entries = [];
  for (const item of entriesRaw.slice(0, 100)) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (typeof e.path !== 'string' || typeof e.name !== 'string') continue;
    if (e.kind !== 'file' && e.kind !== 'directory') continue;
    if (e.age !== 'recent' && e.age !== 'forgotten') continue;
    entries.push({
      path: e.path,
      name: e.name,
      kind: e.kind as 'file' | 'directory',
      bytes: typeof e.bytes === 'number' ? e.bytes : 0,
      age: e.age as 'recent' | 'forgotten',
      under: typeof e.under === 'string' ? e.under : '',
      mtimeMs: typeof e.mtimeMs === 'number' ? e.mtimeMs : 0,
      files: typeof e.files === 'number' ? e.files : 0,
      dirs: typeof e.dirs === 'number' ? e.dirs : 0,
      empty: e.empty === true,
    });
  }
  return {
    forgottenCount: typeof L.forgottenCount === 'number' ? L.forgottenCount : entries.length,
    forgottenBytes: typeof L.forgottenBytes === 'number' ? L.forgottenBytes : 0,
    recentCount: typeof L.recentCount === 'number' ? L.recentCount : 0,
    truncated: L.truncated === true,
    workDir: typeof L.workDir === 'string' ? L.workDir : null,
    entries,
  };
}

function parseNoteLinks(raw: unknown): WorkdayStepResult['noteLinks'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const N = raw as Record<string, unknown>;
  const entriesRaw = Array.isArray(N.entries) ? N.entries : [];
  const entries = [];
  for (const item of entriesRaw.slice(0, 200)) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (typeof e.path !== 'string') continue;
    if (e.action !== 'linked' && e.action !== 'left_without_reason' && e.action !== 'skipped') continue;
    entries.push({
      path: e.path,
      action: e.action as 'linked' | 'left_without_reason' | 'skipped',
      link: typeof e.link === 'string' ? e.link : null,
      reason: typeof e.reason === 'string' ? e.reason.slice(0, 200) : '',
    });
  }
  return {
    preview: N.preview === true,
    linked: typeof N.linked === 'number' ? N.linked : 0,
    leftWithoutReason: typeof N.leftWithoutReason === 'number' ? N.leftWithoutReason : 0,
    skipped: typeof N.skipped === 'number' ? N.skipped : 0,
    entries,
  };
}

const UNSAVED_REASONS: ReadonlySet<string> = new Set(['folder', 'timeout', 'git_failed', 'too_large']);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);

function parseUnsaved(raw: unknown): WorkdayStepResult['unsaved'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const U = raw as Record<string, unknown>;
  const projects: UnsavedProject[] = [];
  for (const item of (Array.isArray(U.projects) ? U.projects : []).slice(0, UNSAVED_LIST_MAX)) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (typeof e.slug !== 'string') continue;
    if (e.state !== 'unsaved' && e.state !== 'unreadable') continue;
    projects.push({
      slug: e.slug.slice(0, 100),
      state: e.state,
      uncommitted: count(e.uncommitted),
      unpushed: typeof e.unpushed === 'number' ? count(e.unpushed) : null,
      noRemote: e.noRemote === true,
      ...(typeof e.reason === 'string' && UNSAVED_REASONS.has(e.reason)
        ? { reason: e.reason as UnsavedProject['reason'] }
        : {}),
    });
  }
  return {
    checked: count(U.checked),
    clean: count(U.clean),
    unreadable: count(U.unreadable),
    noRemote: count(U.noRemote),
    projects,
  };
}

const EFFORTS: ReadonlySet<string> = new Set(['small', 'medium', 'large']);

function parseNews(raw: unknown): WorkdayStepResult['news'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const N = raw as Record<string, unknown>;
  const proposals: NewsProposal[] = [];
  for (const item of (Array.isArray(N.proposals) ? N.proposals : []).slice(0, NEWS_PROPOSALS_MAX)) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    if (typeof e.title !== 'string' || typeof e.url !== 'string' || !e.url.startsWith('https://github.com/')) continue;
    proposals.push({
      repo: typeof e.repo === 'string' ? e.repo.slice(0, 200) : '',
      tag: typeof e.tag === 'string' ? e.tag.slice(0, 100) : '',
      title: e.title.slice(0, 200),
      why: typeof e.why === 'string' ? e.why.slice(0, 400) : '',
      effort: typeof e.effort === 'string' && EFFORTS.has(e.effort) ? e.effort as NewsProposal['effort'] : 'medium',
      ...(typeof e.related === 'string' && e.related ? { related: e.related.slice(0, 160) } : {}),
      ...(typeof e.pr === 'number' && Number.isInteger(e.pr) && e.pr > 0 && e.pr < 10_000_000 ? { pr: e.pr } : {}),
      url: e.url.slice(0, 500),
    });
  }
  return { repos: count(N.repos), releases: count(N.releases), proposals };
}

const ADVISER_KINDS: ReadonlySet<string> = new Set(['rule', 'leftover', 'idea', 'note', 'todo']);

function parseAdviser(raw: unknown): WorkdayStepResult['adviser'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const A = raw as Record<string, unknown>;
  const part = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
  const rules = part(A.rules);
  const leftovers = part(A.leftovers);
  const ideas = part(A.ideas);
  const notes = part(A.notes);
  const parseEntries = (items: unknown, limit: number) => {
    const entries: NonNullable<WorkdayStepResult['adviser']>['entries'][number][] = [];
    for (const item of (Array.isArray(items) ? items : []).slice(0, limit)) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      if (typeof e.kind !== 'string' || !ADVISER_KINDS.has(e.kind) || typeof e.decision !== 'string') continue;
      entries.push({
        kind: e.kind as 'rule' | 'leftover' | 'idea' | 'note' | 'todo',
        decision: e.decision.slice(0, 20),
        label: typeof e.label === 'string' ? e.label.slice(0, 200) : '',
        reason: typeof e.reason === 'string' ? e.reason.slice(0, 200) : '',
        ...(typeof e.labelDe === 'string' ? { labelDe: e.labelDe.slice(0, 1600) } : {}),
        ...(typeof e.reasonDe === 'string' ? { reasonDe: e.reasonDe.slice(0, 200) } : {}),
        ...(typeof e.proposalId === 'number' ? { proposalId: e.proposalId } : {}),
        // Never cut: a shortened path would name another entry.
        ...(typeof e.path === 'string' && e.path.length > 0 && e.path.length <= 4000 ? { path: e.path } : {}),
      });
    }
    return entries;
  };
  return {
    rules: { adopted: count(rules.adopted), dropped: count(rules.dropped), asked: count(rules.asked), waiting: count(rules.waiting) },
    leftovers: {
      trashed: count(leftovers.trashed), left: count(leftovers.left), asked: count(leftovers.asked), unchecked: count(leftovers.unchecked),
      // A result stored before the adviser counted losses and drives without a Recycle Bin has neither.
      ...(typeof leftovers.lost === 'number' ? { lost: count(leftovers.lost) } : {}),
      ...(typeof leftovers.noBin === 'number' ? { noBin: count(leftovers.noBin) } : {}),
      ...(typeof leftovers.parked === 'number' ? { parked: count(leftovers.parked) } : {}),
      ...(typeof leftovers.found === 'number' ? { found: count(leftovers.found) } : {}),
      ...(typeof leftovers.binned === 'number' ? { binned: count(leftovers.binned) } : {}),
      ...(typeof leftovers.busy === 'number' ? { busy: count(leftovers.busy) } : {}),
      ...(typeof leftovers.notChecked === 'number' ? { notChecked: count(leftovers.notChecked) } : {}),
    },
    ideas: { dropped: count(ideas.dropped), kept: count(ideas.kept) },
    ...(A.todos && typeof A.todos === 'object' ? { todos: { closed: count(part(A.todos).closed), kept: count(part(A.todos).kept) } } : {}),
    // A result stored before the adviser looked at vault duplicates has no such part.
    ...(A.notes && typeof A.notes === 'object' ? { notes: { applied: count(notes.applied), dropped: count(notes.dropped), asked: count(notes.asked) } } : {}),
    asked: count(A.asked),
    waitingRules: count(A.waitingRules),
    entries: parseEntries(A.entries, ADVISER_ENTRIES_MAX),
    ...(Array.isArray(A.askedEntries) ? { askedEntries: parseEntries(A.askedEntries, A.askedEntries.length) } : {}),
    ...(Array.isArray(A.trashedEntries) ? {
      trashedEntries: A.trashedEntries.flatMap((item: unknown) => {
        const e = part(item);
        return typeof e.path === 'string' && typeof e.name === 'string'
          ? [{ path: e.path, name: e.name, bytes: count(e.bytes) }] : [];
      }),
    } : {}),
    ...(Array.isArray(A.parkedEntries) ? {
      parkedEntries: A.parkedEntries.flatMap((item: unknown) => {
        const e = part(item);
        return typeof e.path === 'string' && typeof e.name === 'string' && typeof e.to === 'string'
          ? [{ path: e.path, name: e.name.slice(0, 200), to: e.to }] : [];
      }),
    } : {}),
    ...(Array.isArray(A.binnedEntries) ? {
      binnedEntries: A.binnedEntries.flatMap((item: unknown) => {
        const e = part(item);
        return typeof e.path === 'string' && typeof e.name === 'string' && typeof e.to === 'string'
          ? [{ path: e.path, name: e.name.slice(0, 200), to: e.to }] : [];
      }),
    } : {}),
    // Never cut: a shortened path would name another entry.
    ...(Array.isArray(A.lostEntries) ? {
      lostEntries: A.lostEntries.flatMap((item: unknown) => {
        const e = part(item);
        return typeof e.path === 'string' && e.path.length > 0 && e.path.length <= 4000 && typeof e.name === 'string'
          ? [{ path: e.path, name: e.name.slice(0, 200) }] : [];
      }),
    } : {}),
    ...(Array.isArray(A.noBinDrives) ? {
      noBinDrives: A.noBinDrives.filter((d: unknown): d is string => typeof d === 'string' && d.length > 0 && d.length <= 300).slice(0, 26),
    } : {}),
  };
}

function parseStepResult(raw: unknown): WorkdayStepResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const leftovers = parseLeftovers((raw as { leftovers?: unknown }).leftovers);
  const noteLinks = parseNoteLinks((raw as { noteLinks?: unknown }).noteLinks);
  const unsaved = parseUnsaved((raw as { unsaved?: unknown }).unsaved);
  const news = parseNews((raw as { news?: unknown }).news);
  const adviser = parseAdviser((raw as { adviser?: unknown }).adviser);
  if (!leftovers && !noteLinks && !unsaved && !news && !adviser) return null;
  return {
    ...(leftovers ? { leftovers } : {}),
    ...(noteLinks ? { noteLinks } : {}),
    ...(unsaved ? { unsaved } : {}),
    ...(news ? { news } : {}),
    ...(adviser ? { adviser } : {}),
  };
}

function parseSteps(raw: string): WorkdayStep[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return emptySteps();
    const byId = new Map<string, WorkdayStep>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const id = row.id;
      if (typeof id !== 'string' || !(WORKDAY_END_STEPS as readonly string[]).includes(id)) continue;
      const state = typeof row.state === 'string' ? row.state as WorkdayStepState : 'waiting';
      const result = parseStepResult(row.result);
      byId.set(id, {
        id: id as WorkdayStepId,
        state,
        startedAt: typeof row.startedAt === 'string' ? row.startedAt : null,
        endedAt: typeof row.endedAt === 'string' ? row.endedAt : null,
        detail: typeof row.detail === 'string' ? row.detail.slice(0, 400) : '',
        done: typeof row.done === 'number' && Number.isFinite(row.done) ? row.done : null,
        total: typeof row.total === 'number' && Number.isFinite(row.total) ? row.total : null,
        ...(result ? { result } : {}),
      });
    }
    // A run stored before a step existed never had it: leave it out, so the old report does not show a step
    // that "waits" for ever. Only a row with no known step at all is replaced by the full waiting list.
    if (byId.size === 0) return emptySteps();
    return WORKDAY_END_STEPS.filter((id) => byId.has(id)).map((id) => byId.get(id)!);
  } catch {
    return emptySteps();
  }
}

function fromRow(row: Row): WorkdayRun {
  return {
    id: row.id,
    state: row.state as WorkdayRunState,
    probe: row.probe === 1,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    deadlineAt: row.deadline_at,
    steps: parseSteps(row.steps_json),
    reportDismissed: row.report_dismissed === 1,
  };
}

export function createWorkdayRun(opts: {
  probe: boolean;
  startedAt: string;
  deadlineAt: string;
  id?: string;
}): WorkdayRun {
  const run: WorkdayRun = {
    id: opts.id ?? randomUUID(),
    state: 'running',
    probe: opts.probe,
    startedAt: opts.startedAt,
    endedAt: null,
    deadlineAt: opts.deadlineAt,
    steps: emptySteps(),
    reportDismissed: false,
  };
  insertStmt.run({
    id: run.id,
    state: run.state,
    probe: run.probe ? 1 : 0,
    started_at: run.startedAt,
    ended_at: null,
    deadline_at: run.deadlineAt,
    steps_json: JSON.stringify(run.steps),
    report_dismissed: 0,
  });
  return run;
}

export function saveWorkdayRun(run: WorkdayRun): void {
  updateStmt.run({
    id: run.id,
    state: run.state,
    ended_at: run.endedAt,
    steps_json: JSON.stringify(run.steps),
    report_dismissed: run.reportDismissed ? 1 : 0,
  });
}

export function getWorkdayRun(id: string): WorkdayRun | null {
  const row = selectOne.get(id) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function latestWorkdayRun(): WorkdayRun | null {
  const row = selectLatest.get() as Row | undefined;
  return row ? fromRow(row) : null;
}

/** Unfinished runs found at boot (state still `running`). */
export function listUnfinishedWorkdayRuns(): WorkdayRun[] {
  return (selectUnfinished.all() as Row[]).map(fromRow);
}

const selectRecent = db.prepare(`SELECT * FROM workday_end_runs ORDER BY started_at DESC LIMIT ?`);

/** The last runs, newest first. */
export function listRecentWorkdayRuns(limit: number): WorkdayRun[] {
  return (selectRecent.all(limit) as Row[]).map(fromRow);
}

/** The news proposals of the last runs, newest first: what the evening review already said (the person's reaction is not stored). */
export function recentNewsProposals(runs = 14): NewsProposal[] {
  const out: NewsProposal[] = [];
  for (const row of selectRecent.all(runs) as Row[]) {
    const news = fromRow(row).steps.find((s) => s.id === 'news')?.result?.news;
    if (news) out.push(...news.proposals);
  }
  return out;
}

export function dismissWorkdayReport(id: string): boolean {
  const run = getWorkdayRun(id);
  if (!run) return false;
  run.reportDismissed = true;
  saveWorkdayRun(run);
  return true;
}
