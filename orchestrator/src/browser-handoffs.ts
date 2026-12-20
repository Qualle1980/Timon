/**
 * The browser handed to the person (`browser_handoff`): the General needs them on a page, to sign
 * in or to confirm something themselves. The store half: who asked, for which profile, and who may
 * drive that profile meanwhile. The page work and the routes are in `browser-embedded/`.
 *
 * Two things keep agents out of a profile, and both end on their own:
 * - the HOLD: from the click on "Open browser" every agent is refused on that profile, until
 *   "Done". The browser window renews it while it is on screen; closed without "Done", it lapses
 *   after `HOLD_MS`, and after `MAX_HOLD_MS` in any case;
 * - the conversation that asked is refused from its request on, so the page stays as it left it.
 *   It may withdraw its request, as long as the person has not opened it.
 *
 * A hold that ended without "Done" may leave a half typed password in the page: `cleaned_at` stays
 * empty and the next agent command wipes the page first (`handoff-page.ts`). Everything is in the
 * database, so a restart neither unlocks a page in use nor keeps a profile locked.
 */
import { bus } from './bus.js';
import { db, dbApi } from './db.js';

export const BROWSER_HANDOFF_KINDS = ['sign_in', 'confirm'] as const;
export type BrowserHandoffKind = (typeof BROWSER_HANDOFF_KINDS)[number];
export type BrowserHandoffStatus = 'pending' | 'done' | 'withdrawn' | 'replaced' | 'expired';

export const BROWSER_HANDOFF_EVENT = 'browser_handoff';
export const BROWSER_HANDOFF_RESOLVED_EVENT = 'browser_handoff_resolved';

/** A card may wait over a weekend: it holds nobody but the conversation that asked. */
export const HANDOFF_TTL_MS = 7 * 24 * 60 * 60_000;
/** How long agents stay out after the browser window was last seen open. */
export const HOLD_MS = 10 * 60_000;
/** A window left open and forgotten does not keep a profile for good. */
export const MAX_HOLD_MS = 4 * 60 * 60_000;

export type BrowserHandoffRow = {
  id: string;
  mission_id: string;
  owner_user_id: string;
  agent: string;
  profile_id: string;
  kind: BrowserHandoffKind;
  reason: string;
  /** The page the person is needed on. Never in an event: it may carry a token. */
  url: string;
  /** The tab that showed it when the General asked; null = open a new one. */
  tab_id: string | null;
  status: BrowserHandoffStatus;
  created_at: number;
  expires_at: number;
  /** The last click on "Open browser"; null = never opened. */
  opened_at: number | null;
  /** Agents are refused until then; null = not open. */
  held_until: number | null;
  /** When the page was cleared of what was typed after `opened_at`; null = not yet. */
  cleaned_at: number | null;
  resolved_at: number | null;
};

/** What the card and the browser window show. The site only, never the whole address. */
export type BrowserHandoffView = {
  id: string; missionId: string; agent: string; kind: BrowserHandoffKind; reason: string; site: string;
  status: BrowserHandoffStatus; createdAt: number; expiresAt: number; resolvedAt: number | null;
};

let schemaReady = false;

export function ensureBrowserHandoffSchema(): void {
  if (schemaReady) return;
  db.exec(`
CREATE TABLE IF NOT EXISTS browser_handoffs (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  url TEXT NOT NULL,
  tab_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  opened_at INTEGER,
  held_until INTEGER,
  cleaned_at INTEGER,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_browser_handoffs_profile ON browser_handoffs(profile_id, status);
CREATE INDEX IF NOT EXISTS idx_browser_handoffs_mission ON browser_handoffs(mission_id, status);
`);
  schemaReady = true;
}

export function browserHandoffView(row: BrowserHandoffRow): BrowserHandoffView {
  let site = '';
  try { site = new URL(row.url).host; } catch { /* checked at the request */ }
  return {
    id: row.id, missionId: row.mission_id, agent: row.agent, kind: row.kind, reason: row.reason, site,
    status: row.status, createdAt: row.created_at, expiresAt: row.expires_at, resolvedAt: row.resolved_at,
  };
}

function publish(missionId: string, type: string, payload: object): void {
  if (!dbApi.getMission(missionId)) return;
  const row = dbApi.insertEvent(missionId, type, payload);
  bus.publish({ kind: 'event', missionId, type, timestamp: row.timestamp, payload });
}

export function getBrowserHandoff(id: string): BrowserHandoffRow | undefined {
  ensureBrowserHandoffSchema();
  return db.prepare(`SELECT * FROM browser_handoffs WHERE id = ?`).get(id) as BrowserHandoffRow | undefined;
}

/** Closes a waiting card; false when it was no longer waiting. */
export function settleBrowserHandoff(row: BrowserHandoffRow, status: Exclude<BrowserHandoffStatus, 'pending'>, now = Date.now()): boolean {
  ensureBrowserHandoffSchema();
  const changed = db.prepare(`UPDATE browser_handoffs SET status = ?, resolved_at = ?, held_until = NULL WHERE id = ? AND status = 'pending'`)
    .run(status, now, row.id).changes > 0;
  if (changed) publish(row.mission_id, BROWSER_HANDOFF_RESOLVED_EVENT, { id: row.id, status, resolvedAt: now });
  return changed;
}

const isHeld = (row: BrowserHandoffRow, now: number): boolean => row.held_until !== null && row.held_until > now;

/** Nobody can answer this card any more: too old, or its chat was deleted or archived. */
function isOver(row: BrowserHandoffRow, now: number): boolean {
  return row.expires_at <= now || !dbApi.getMission(row.mission_id) || dbApi.missionArchivedAt(row.owner_user_id, row.mission_id) !== null;
}

/**
 * The waiting cards `where` selects. A card that is over is closed on the way, unless the person is
 * on the page right now: then the hold keeps its own time first.
 */
function waiting(where: string, value: string, now: number): BrowserHandoffRow[] {
  ensureBrowserHandoffSchema();
  const rows = db.prepare(`SELECT * FROM browser_handoffs WHERE ${where} = ? AND status = 'pending' ORDER BY created_at`).all(value) as BrowserHandoffRow[];
  return rows.filter((row) => {
    if (isHeld(row, now) || !isOver(row, now)) return true;
    settleBrowserHandoff(row, 'expired', now);
    return false;
  });
}

export type NewBrowserHandoff = Pick<BrowserHandoffRow, 'id' | 'mission_id' | 'owner_user_id' | 'agent' | 'profile_id' | 'kind' | 'reason' | 'url' | 'tab_id'>;

/** The handoff that has the person on this profile right now, or null. */
export function heldBrowserHandoff(profileId: string, now = Date.now()): BrowserHandoffRow | null {
  return waiting('profile_id', profileId, now).find((row) => isHeld(row, now)) ?? null;
}

/**
 * Puts a card in the conversation. One card per conversation and profile: a new one replaces the
 * one still waiting there. Cards of other conversations stay. Null while the person is on the page.
 */
export function insertBrowserHandoff(input: NewBrowserHandoff, now = Date.now()): BrowserHandoffRow | null {
  if (heldBrowserHandoff(input.profile_id, now)) return null;
  for (const row of waiting('mission_id', input.mission_id, now)) {
    if (row.profile_id === input.profile_id) settleBrowserHandoff(row, 'replaced', now);
  }
  db.prepare(`INSERT INTO browser_handoffs (id, mission_id, owner_user_id, agent, profile_id, kind, reason, url, tab_id, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.id, input.mission_id, input.owner_user_id, input.agent, input.profile_id,
    input.kind, input.reason, input.url, input.tab_id, now, now + HANDOFF_TTL_MS);
  const row = getBrowserHandoff(input.id)!;
  publish(row.mission_id, BROWSER_HANDOFF_EVENT, browserHandoffView(row));
  return row;
}

/** The card `userId` may answer; another account's answers like a missing one. */
export function answerableBrowserHandoff(id: string, userId: string, now = Date.now()): BrowserHandoffRow | 'missing' | 'closed' {
  const row = getBrowserHandoff(id);
  if (!row || row.owner_user_id !== userId) return 'missing';
  return waiting('profile_id', row.profile_id, now).find((r) => r.id === id) ?? 'closed';
}

/** The person opens the page: from this instant no agent drives the profile. One card holds it at a time. */
export function holdForBrowserHandoff(row: BrowserHandoffRow, now = Date.now()): void {
  ensureBrowserHandoffSchema();
  db.transaction(() => {
    db.prepare(`UPDATE browser_handoffs SET held_until = NULL WHERE profile_id = ? AND id != ?`).run(row.profile_id, row.id);
    db.prepare(`UPDATE browser_handoffs SET opened_at = ?, held_until = ?, cleaned_at = NULL WHERE id = ?`).run(now, now + HOLD_MS, row.id);
  })();
}

/** The page could not be shown: the card waits again and keeps nobody out. */
export function releaseBrowserHandoffHold(id: string): void {
  ensureBrowserHandoffSchema();
  db.prepare(`UPDATE browser_handoffs SET held_until = NULL WHERE id = ?`).run(id);
}

/** The person's browser window is on screen. Writes about once a minute, not at every status call. */
export function renewBrowserHandoffHold(profileId: string, now = Date.now()): void {
  const row = heldBrowserHandoff(profileId, now);
  if (!row || !row.opened_at) return;
  const until = Math.min(now + HOLD_MS, row.opened_at + MAX_HOLD_MS);
  if (until - row.held_until! > 60_000) db.prepare(`UPDATE browser_handoffs SET held_until = ? WHERE id = ?`).run(until, row.id);
}

/** Why an agent may not use the profile now: the person is on it, or its own request waits. */
export function browserHandoffBlock(profileId: string, missionId: string | null | undefined, now = Date.now()): 'in_use' | 'waiting' | null {
  const rows = waiting('profile_id', profileId, now);
  if (rows.some((row) => isHeld(row, now))) return 'in_use';
  return missionId && rows.some((row) => row.mission_id === missionId) ? 'waiting' : null;
}

/** A sign-in was open on this profile and its pages were not cleared since. */
export function needsCleaning(profileId: string): boolean {
  ensureBrowserHandoffSchema();
  return !!db.prepare(`SELECT 1 FROM browser_handoffs WHERE profile_id = ? AND kind = 'sign_in' AND opened_at IS NOT NULL AND cleaned_at IS NULL LIMIT 1`).get(profileId);
}

export function markCleaned(profileId: string, now = Date.now()): void {
  ensureBrowserHandoffSchema();
  db.prepare(`UPDATE browser_handoffs SET cleaned_at = ? WHERE profile_id = ? AND opened_at IS NOT NULL AND cleaned_at IS NULL`).run(now, profileId);
}

/** What the browser logged up to this instant belongs to a sign-in: agents never read it. 0 = nothing. */
export function privateLogUntil(profileId: string): number {
  ensureBrowserHandoffSchema();
  const row = db.prepare(`SELECT MAX(cleaned_at) AS at FROM browser_handoffs WHERE profile_id = ? AND kind = 'sign_in'`).get(profileId) as { at: number | null };
  return row.at ?? 0;
}

/** The General no longer needs the person. False while they are on the page, or with no card waiting. */
export function withdrawBrowserHandoffs(missionId: string, now = Date.now()): 'withdrawn' | 'in_use' | 'none' {
  const rows = waiting('mission_id', missionId, now);
  if (rows.some((row) => isHeld(row, now))) return 'in_use';
  for (const row of rows) settleBrowserHandoff(row, 'withdrawn', now);
  return rows.length ? 'withdrawn' : 'none';
}

/** The conversations with a card waiting for this account, for the dot on their project. */
export function missionsWaitingInBrowser(ownerUserId: string, now = Date.now()): string[] {
  return [...new Set(waiting('owner_user_id', ownerUserId, now).map((row) => row.mission_id))];
}
