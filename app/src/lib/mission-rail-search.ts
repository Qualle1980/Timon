/**
 * The mission list's search.
 *
 * The browser asks `GET /api/ui/missions/search`, the same session proxy the
 * other mission reads use. That route relays `GET /api/missions/search` and
 * does not reshape it. The daemon answers `{ hits, progress }`: one hit per
 * indexed fragment, a snippet whose matches are wrapped in guillemets, and
 * `progress.done === false` while older history is still being indexed.
 * This module builds the query and reads that answer. It does not search by
 * id prefix: the daemon's index is full text only.
 */

/** Keystrokes closer than this make one request. */
export const MISSION_SEARCH_DEBOUNCE_MS = 250;
/** Rows asked for. A narrow list shows a handful; a person refines past that. */
export const MISSION_SEARCH_LIMIT = 30;

export type MissionSearchExcerptPart = { text: string; match: boolean };

export type MissionSearchResult = {
  mission_id: string;
  agent_name: string;
  status: string;
  started_at: number;
  /** When the excerpt was said. */
  ts: number;
  /** The daemon's search hit has no stored title; the brief fills in. */
  title: null;
  task_id: string | null;
  task_title: string | null;
  /** Start of the brief, for the title fallback (`lib/mission-title.ts`). */
  mission: string;
  match: 'text';
  role: 'prompt' | 'user' | 'assistant' | null;
  excerpt: MissionSearchExcerptPart[];
  /** Hits of this mission in the answer, folded into the one row above. */
  fragments: number;
};

export type MissionSearchAnswer = { results: MissionSearchResult[]; indexing: boolean };

/** The query as the search reads it, or null when the normal list should show. */
export function missionSearchQuery(raw: string): string | null {
  const q = raw.trim();
  return q ? q.slice(0, 500) : null;
}

export function missionSearchUrl(q: string, limit = MISSION_SEARCH_LIMIT): string {
  return `/api/ui/missions/search?${new URLSearchParams({ q, limit: String(limit) })}`;
}

/** The daemon's `snippet()` wraps each match in guillemets. Everything else is context. */
export function excerptFromSnippet(snippet: string): MissionSearchExcerptPart[] {
  const parts: MissionSearchExcerptPart[] = [];
  // french-ok: the guillemets are the daemon's match markers, not French
  const marks = /«([^»]*)»/g;
  let last = 0;
  for (let found = marks.exec(snippet); found; found = marks.exec(snippet)) {
    if (found.index > last) parts.push({ text: snippet.slice(last, found.index), match: false });
    if (found[1]) parts.push({ text: found[1], match: true });
    last = found.index + found[0].length;
  }
  if (last < snippet.length) parts.push({ text: snippet.slice(last), match: false });
  return parts;
}

type RawHit = {
  mission_id?: unknown;
  agent_name?: unknown;
  status?: unknown;
  started_at?: unknown;
  ts?: unknown;
  mission?: unknown;
  task_id?: unknown;
  task_title?: unknown;
  role?: unknown;
  snippet?: unknown;
};

function isHit(value: unknown): value is RawHit & { mission_id: string; agent_name: string; ts: number } {
  if (!value || typeof value !== 'object') return false;
  const row = value as RawHit;
  return typeof row.mission_id === 'string' && row.mission_id !== ''
    && typeof row.agent_name === 'string'
    && typeof row.ts === 'number' && Number.isFinite(row.ts);
}

function roleOf(value: unknown): MissionSearchResult['role'] {
  if (value === 'prompt' || value === 'user' || value === 'assistant') return value;
  return null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function toResult(row: RawHit & { mission_id: string; agent_name: string; ts: number }): MissionSearchResult {
  return {
    mission_id: row.mission_id,
    agent_name: row.agent_name,
    status: typeof row.status === 'string' ? row.status : '',
    started_at: typeof row.started_at === 'number' && Number.isFinite(row.started_at) ? row.started_at : 0,
    ts: row.ts,
    title: null,
    task_id: textOrNull(row.task_id),
    task_title: textOrNull(row.task_title),
    mission: typeof row.mission === 'string' ? row.mission : '',
    match: 'text',
    role: roleOf(row.role),
    excerpt: excerptFromSnippet(typeof row.snippet === 'string' ? row.snippet : ''),
    fragments: 1,
  };
}

/**
 * One row per mission. The daemon returns one hit per fragment, best rank
 * first, so the first hit of a mission is the one the list shows.
 */
function oneRowPerMission(rows: MissionSearchResult[]): MissionSearchResult[] {
  const byId = new Map<string, MissionSearchResult>();
  for (const row of rows) {
    const kept = byId.get(row.mission_id);
    if (kept) kept.fragments += 1;
    else byId.set(row.mission_id, row);
  }
  return [...byId.values()];
}

/** The daemon's answer. A hit the list cannot paint is dropped, not half drawn. */
export function readMissionSearchAnswer(body: unknown): MissionSearchAnswer {
  const envelope = (body && typeof body === 'object' ? body : {}) as { hits?: unknown; progress?: unknown };
  const hits = Array.isArray(envelope.hits) ? envelope.hits.filter(isHit).map(toResult) : [];
  const progress = envelope.progress;
  const indexing = !!progress && typeof progress === 'object' && (progress as { done?: unknown }).done === false;
  return { results: oneRowPerMission(hits), indexing };
}

export async function fetchMissionSearch(q: string, signal?: AbortSignal): Promise<MissionSearchAnswer> {
  const response = await fetch(missionSearchUrl(q), { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`mission search: ${response.status}`);
  return readMissionSearchAnswer(await response.json());
}
