/**
 * Briefing section built from the last end-of-workday run: what finished,
 * what went to the Recycle Bin, what vanished without a record there, unsaved
 * work, news, dreams (with a link to /dreams), backup, and leftovers still
 * waiting on the owner.
 *
 * Reads optional fields another worker may add on `result.adviser`
 * (`trashedEntries`, `askedEntries`, `labelDe`, `reasonDe`) and works when
 * they are absent.
 */
import { dbApi } from './db.js';
import { latestWorkdayRun } from './workday-end-store.js';
import { securedSince } from './workday-finish-log.js';
import type { WorkdayRun, WorkdayStep } from './workday-end-types.js';

export type WorkdayStructuredItem =
  | { type: 'workday_step'; id: string; state: string; detail: string; important?: boolean }
  | { type: 'workday_trashed'; name: string; path?: string; bytes?: number; reason?: string; reasonDe?: string; important?: boolean }
  /** A leftover that vanished without a record in the Recycle Bin: it may be deleted for good. */
  | { type: 'workday_lost'; name: string; path: string; important?: boolean }
  /** Leftovers that stayed because the Recycle Bin of their drive cannot be relied on. */
  | { type: 'workday_no_bin'; drives: string; count: number; important?: boolean }
  | { type: 'workday_leftovers'; found: number; trashed: number; binned: number; busy: number; notChecked: number; important?: boolean }
  | { type: 'workday_unsaved'; slug: string; uncommitted: number; unpushed?: number; noRemote: boolean; unreadable?: boolean; important?: boolean }
  | { type: 'workday_news'; repo: string; tag: string; title: string; why: string; effort: string; url: string; important?: boolean }
  | { type: 'workday_dream'; title: string; kind: string; href: string; important?: boolean }
  | { type: 'workday_backup'; detail: string; state: string; important?: boolean }
  | {
    type: 'workday_to_delete';
    name: string;
    path?: string;
    bytes?: number;
    reason?: string;
    reasonDe?: string;
    labelDe?: string;
    /** An unanswered question: the day from which the entry is put aside. */
    parksOn?: string;
    important?: boolean;
  };

export type WorkdaySectionReading = {
  count: number;
  items: string[];
  structuredItems: WorkdayStructuredItem[];
};

type AdviserEntryLike = {
  kind?: string;
  decision?: string;
  label?: string;
  reason?: string;
  labelDe?: string;
  reasonDe?: string;
};

type NamedEntry = {
  path?: string;
  name?: string;
  bytes?: number;
  reason?: string;
  reasonDe?: string;
  labelDe?: string;
  parksOn?: string;
};

function adviserRaw(step: WorkdayStep | undefined): Record<string, unknown> | null {
  const raw = step?.result?.adviser as unknown;
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
}

/**
 * The adviser's `trashedEntries` carry `name`/`path`; its `askedEntries` are decision notes with
 * `kind` and `label` and hold rule questions too. Only leftovers belong in a list of things to
 * delete, and a note's `label` stands in for the name.
 */
function namedList(raw: unknown): NamedEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: NamedEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const e = item as NamedEntry & { kind?: unknown; label?: unknown };
    if (e.kind !== undefined && e.kind !== 'leftover') continue;
    const name = typeof e.name === 'string' ? e.name : typeof e.label === 'string' ? e.label : undefined;
    if (name === undefined && typeof e.path !== 'string') continue;
    out.push({ ...e, ...(name !== undefined ? { name } : {}) });
  }
  return out;
}

function stepLine(step: WorkdayStep): { text: string; structured: WorkdayStructuredItem } {
  const important = step.state === 'failed' || step.state === 'timeout'
    || step.id === 'backup' || step.id === 'backup-check' || step.id === 'adviser';
  const detail = step.detail || step.state;
  return {
    text: `${step.id}: ${detail}`,
    structured: {
      type: 'workday_step',
      id: step.id,
      state: step.state,
      detail,
      ...(important ? { important: true } : {}),
    },
  };
}

/** Leftovers that vanished without a record in the Recycle Bin: first in the list, with their paths. */
function lostPairs(adviser: Record<string, unknown> | null): { text: string; structured: WorkdayStructuredItem }[] {
  if (!adviser || !Array.isArray(adviser.lostEntries)) return [];
  const out: { text: string; structured: WorkdayStructuredItem }[] = [];
  for (const item of adviser.lostEntries) {
    if (!item || typeof item !== 'object') continue;
    const e = item as { path?: unknown; name?: unknown };
    if (typeof e.path !== 'string' || !e.path) continue;
    const name = typeof e.name === 'string' && e.name ? e.name : e.path;
    out.push({
      text: `gone without a record in the Recycle Bin, maybe deleted for good: ${e.path}`,
      structured: { type: 'workday_lost', name, path: e.path, important: true },
    });
  }
  return out;
}

/** One line for the leftovers that stayed because their drive has no Recycle Bin that can be relied on. */
function noBinPairs(adviser: Record<string, unknown> | null): { text: string; structured: WorkdayStructuredItem }[] {
  if (!adviser) return [];
  const leftovers = adviser.leftovers && typeof adviser.leftovers === 'object' ? adviser.leftovers as { noBin?: unknown } : {};
  const count = typeof leftovers.noBin === 'number' && leftovers.noBin > 0 ? Math.floor(leftovers.noBin) : 0;
  if (count === 0) return [];
  const drives = (Array.isArray(adviser.noBinDrives) ? adviser.noBinDrives : []).filter((d): d is string => typeof d === 'string' && d.length > 0).join(', ');
  return [{
    text: `no working Recycle Bin on ${drives || 'the drive'}: ${count} leftover(s) not moved`,
    structured: { type: 'workday_no_bin', drives, count, important: true },
  }];
}

/** What the cleanup did with the leftovers when not all went to the Recycle Bin: never silent. */
function leftoverPairs(adviser: Record<string, unknown> | null): { text: string; structured: WorkdayStructuredItem }[] {
  const raw = adviser?.leftovers;
  if (!raw || typeof raw !== 'object') return [];
  const count = (key: string): number => {
    const n = (raw as Record<string, unknown>)[key];
    return typeof n === 'number' && n > 0 ? Math.floor(n) : 0;
  };
  const [found, trashed, binned, busy, notChecked] = [count('found'), count('trashed'), count('binned'), count('busy'), count('notChecked')];
  if (binned + busy + notChecked === 0) return [];
  return [{
    text: `leftovers: ${found} found, ${trashed} in the Recycle Bin, ${binned} in the TIMON bin, ${busy} not checked because a mission was working, ${notChecked} not checked`,
    structured: { type: 'workday_leftovers', found, trashed, binned, busy, notChecked, important: true },
  }];
}

/** Leftovers the adviser already moved; prefer `trashedEntries`, else entry notes with decision trash. */
function trashedPairs(adviser: Record<string, unknown> | null): { text: string; structured: WorkdayStructuredItem }[] {
  if (!adviser) return [];
  const entries = namedList(adviser.trashedEntries);
  if (entries.length > 0) {
    return entries.map((e) => {
      const name = e.name || e.path || '';
      const reason = typeof e.reasonDe === 'string' && e.reasonDe ? e.reasonDe : e.reason;
      return {
        text: reason ? `trashed: ${name} (${reason})` : `trashed: ${name}`,
        structured: {
          type: 'workday_trashed' as const,
          name,
          ...(typeof e.path === 'string' ? { path: e.path } : {}),
          ...(typeof e.bytes === 'number' ? { bytes: e.bytes } : {}),
          ...(typeof e.reason === 'string' ? { reason: e.reason } : {}),
          ...(typeof e.reasonDe === 'string' ? { reasonDe: e.reasonDe } : {}),
          important: true,
        },
      };
    });
  }
  const notes = Array.isArray(adviser.entries) ? adviser.entries as AdviserEntryLike[] : [];
  return notes
    .filter((e) => e.kind === 'leftover' && e.decision === 'trash' && typeof e.label === 'string')
    .map((e) => {
      const reason = typeof e.reasonDe === 'string' && e.reasonDe ? e.reasonDe : e.reason;
      return {
        text: reason ? `trashed: ${e.label} (${reason})` : `trashed: ${e.label}`,
        structured: {
          type: 'workday_trashed' as const,
          name: e.label!,
          ...(typeof e.reason === 'string' ? { reason: e.reason } : {}),
          ...(typeof e.reasonDe === 'string' ? { reasonDe: e.reasonDe } : {}),
          important: true,
        },
      };
    });
}

/** What still waits on the owner to delete; prefer `askedEntries`, else ask/left leftover notes. */
export function toDeletePairs(adviser: Record<string, unknown> | null): { text: string; structured: WorkdayStructuredItem }[] {
  if (!adviser) return [];
  const asked = namedList(adviser.askedEntries);
  if (asked.length > 0) {
    return asked.map((e) => {
      const name = (typeof e.labelDe === 'string' && e.labelDe) || e.name || e.path || '';
      const reason = (typeof e.reasonDe === 'string' && e.reasonDe) || e.reason;
      return {
        text: reason ? `${name}: ${reason}` : name,
        structured: {
          type: 'workday_to_delete' as const,
          name: e.name || e.path || name,
          ...(typeof e.path === 'string' ? { path: e.path } : {}),
          ...(typeof e.bytes === 'number' ? { bytes: e.bytes } : {}),
          ...(typeof e.reason === 'string' ? { reason: e.reason } : {}),
          ...(typeof e.reasonDe === 'string' ? { reasonDe: e.reasonDe } : {}),
          ...(typeof e.labelDe === 'string' ? { labelDe: e.labelDe } : {}),
          ...(typeof e.parksOn === 'string' ? { parksOn: e.parksOn } : {}),
          important: true,
        },
      };
    });
  }
  const notes = Array.isArray(adviser.entries) ? adviser.entries as AdviserEntryLike[] : [];
  return notes
    .filter((e) => e.kind === 'leftover' && (e.decision === 'ask' || e.decision === 'left') && typeof e.label === 'string')
    .map((e) => {
      const name = (typeof e.labelDe === 'string' && e.labelDe) || e.label!;
      const reason = (typeof e.reasonDe === 'string' && e.reasonDe) || e.reason;
      return {
        text: reason ? `${name}: ${reason}` : name,
        structured: {
          type: 'workday_to_delete' as const,
          name: e.label!,
          ...(typeof e.reason === 'string' ? { reason: e.reason } : {}),
          ...(typeof e.reasonDe === 'string' ? { reasonDe: e.reasonDe } : {}),
          ...(typeof e.labelDe === 'string' ? { labelDe: e.labelDe } : {}),
          important: true,
        },
      };
    });
}

function pendingDreams(since: number): { text: string; structured: WorkdayStructuredItem }[] {
  const rows = dbApi.listDreamProposals({ status: 'pending', limit: 8 });
  return rows
    .filter((d) => d.created_at >= since)
    .map((d) => ({
      text: `${d.kind}: ${d.title}`,
      structured: {
        type: 'workday_dream' as const,
        title: d.title,
        kind: d.kind,
        href: '/dreams',
        important: true,
      },
    }));
}

function finishedSteps(run: WorkdayRun): WorkdayStep[] {
  return run.steps.filter((s) => s.state !== 'waiting' && s.state !== 'running');
}

/**
 * Builds the evening summary and the "should be deleted" lines from the
 * latest finished end-of-workday run that ended after `since`.
 */
export function collectWorkdayBriefing(
  since: number,
): { workday: WorkdaySectionReading | null; toDelete: WorkdaySectionReading | null } {
  const run = latestWorkdayRun();
  if (!run?.endedAt || run.state === 'cancelled' || Date.parse(run.endedAt) < since) {
    return { workday: null, toDelete: null };
  }

  const pairs: { text: string; structured: WorkdayStructuredItem }[] = [];
  for (const step of finishedSteps(run)) {
    if (step.id === 'unsaved' || step.id === 'news' || step.id === 'adviser' || step.id === 'backup' || step.id === 'backup-check' || step.id === 'dream') {
      continue;
    }
    if (step.state === 'done' || step.state === 'failed' || step.state === 'timeout' || step.state === 'skipped') {
      pairs.push(stepLine(step));
    }
  }

  const adviserStep = run.steps.find((s) => s.id === 'adviser');
  const adviser = adviserRaw(adviserStep);
  // What may be gone for good comes before everything else of the evening.
  pairs.unshift(...lostPairs(adviser));
  pairs.push(...trashedPairs(adviser));
  pairs.push(...leftoverPairs(adviser));
  pairs.push(...noBinPairs(adviser));

  const unsavedStep = run.steps.find((s) => s.id === 'unsaved');
  const unsaved = unsavedStep?.result?.unsaved;
  if (unsaved) {
    const secured = securedSince(Date.parse(unsavedStep!.startedAt ?? run.startedAt));
    for (const p of unsaved.projects.filter((u) => !secured.has(u.slug))) {
      const text = p.state === 'unreadable'
        ? `${p.slug}: could not be read`
        : `${p.slug}: ${p.uncommitted} uncommitted, ${p.noRemote ? 'no remote' : `${p.unpushed ?? 0} not on remote`}`;
      pairs.push({
        text,
        structured: {
          type: 'workday_unsaved',
          slug: p.slug,
          uncommitted: p.uncommitted,
          ...(p.unpushed !== null ? { unpushed: p.unpushed } : {}),
          noRemote: p.noRemote,
          ...(p.state === 'unreadable' ? { unreadable: true } : {}),
          important: true,
        },
      });
    }
  }

  const news = run.steps.find((s) => s.id === 'news')?.result?.news;
  if (news) {
    for (const p of news.proposals.filter((n) => n.related)) {
      pairs.push({
        text: `${p.title} (${p.repo} ${p.tag}${p.pr ? ` #${p.pr}` : ''}): ${p.why}`,
        structured: {
          type: 'workday_news',
          repo: p.repo,
          tag: p.tag,
          title: p.title,
          why: p.why,
          effort: p.effort,
          url: p.url,
          important: true,
        },
      });
    }
  }

  const dreamStep = run.steps.find((s) => s.id === 'dream');
  if (dreamStep && dreamStep.state !== 'waiting' && dreamStep.state !== 'running') {
    const dreams = pendingDreams(Date.parse(run.startedAt) || since);
    if (dreams.length > 0) pairs.push(...dreams);
    else if (dreamStep.detail) {
      pairs.push({
        text: `dream: ${dreamStep.detail}`,
        structured: {
          type: 'workday_dream',
          title: dreamStep.detail,
          kind: 'dream',
          href: '/dreams',
        },
      });
    }
  }

  for (const id of ['backup', 'backup-check'] as const) {
    const step = run.steps.find((s) => s.id === id);
    if (!step || step.state === 'waiting' || step.state === 'running') continue;
    pairs.push({
      text: `${id}: ${step.detail || step.state}`,
      structured: {
        type: 'workday_backup',
        detail: step.detail || step.state,
        state: step.state,
        important: step.state === 'failed' || step.state === 'timeout' || id === 'backup',
      },
    });
  }

  if (adviserStep && adviserStep.state !== 'waiting' && adviserStep.state !== 'running' && adviserStep.detail) {
    pairs.push(stepLine(adviserStep));
  }

  const deletePairs = toDeletePairs(adviser);

  return {
    workday: pairs.length > 0
      ? { count: pairs.length, items: pairs.map((p) => p.text), structuredItems: pairs.map((p) => p.structured) }
      : null,
    toDelete: deletePairs.length > 0
      ? { count: deletePairs.length, items: deletePairs.map((p) => p.text), structuredItems: deletePairs.map((p) => p.structured) }
      : null,
  };
}
