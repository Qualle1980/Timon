/**
 * The weekly duplicate pass over the vault: it finds pairs of notes that likely say the same thing
 * (`vault-dupes.ts`) and turns at most a handful of them into proposals for the person
 * (`vault-dupe-proposals.ts`). It writes no note: every proposal waits for the person's approval.
 *
 * Once per calendar week (ISO week, local time). The week is claimed in a small record under the
 * Timon home BEFORE the pass runs, so a crash or a second daemon never runs it twice in a week; a
 * pass missed while the daemon was down runs once at the next start. Off unless
 * `TIMON_VAULT_DUPES_WEEKLY` is set. Folders named in `TIMON_VAULT_DUPES_SKIP` and notes whose
 * front matter says `status: checkpoint` are not compared, and one note is in at most one proposal
 * of a pass.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VAULT_DIR } from './paths.js';
import { settingBool, settingStr } from './settings.js';
import { atomicWrite, configuredVaultRoot } from './vault.js';
import { findVaultDuplicates } from './vault-dupes.js';
import { proposeForCandidate } from './vault-dupe-proposals.js';

/** Most proposals one pass opens: a week's review stays short. */
export const VAULT_DUPE_WEEK_CAP = 10;
/** The proposer the person sees on these cards. */
export const VAULT_DUPE_PROPOSER = 'timon.vault-dupes';

const recordFile = () => join(VAULT_DIR, 'dupe-week.json');

type WeekRecord = { week: string; startedAt: number; finishedAt?: number; proposed?: number; candidates?: number };

/** ISO 8601 week of `now` in local time, as `2026-W49`. */
export function isoWeekKey(now: number): string {
  const d = new Date(now);
  const day = (d.getDay() + 6) % 7; // Monday = 0
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day + 3);
  const firstThursday = new Date(thursday.getFullYear(), 0, 4);
  const week = 1 + Math.round(((thursday.getTime() - firstThursday.getTime()) / 86_400_000 - 3 + ((firstThursday.getDay() + 6) % 7)) / 7);
  return `${thursday.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** `TIMON_VAULT_DUPES_SKIP`: vault-relative folders, separated by commas. */
export function vaultDupeSkipPrefixes(): string[] {
  return String(settingStr('TIMON_VAULT_DUPES_SKIP') ?? '').split(',');
}

function readRecord(): WeekRecord | null {
  if (!existsSync(recordFile())) return null;
  try { return JSON.parse(readFileSync(recordFile(), 'utf8')) as WeekRecord; } catch { return null; }
}

export type DupeWeekResult =
  | { ran: false; reason: 'off' | 'no_vault' | 'done_this_week' }
  | { ran: true; week: string; candidates: number; proposed: number; complete: boolean };

/**
 * Runs the pass when it is on, a vault is configured and this week has not been claimed yet.
 * An unreadable record counts as not claimed: the pair check of the proposals still keeps a
 * second pass from opening the same proposal twice.
 */
export function runVaultDupeWeek(now: number = Date.now(), cap: number = VAULT_DUPE_WEEK_CAP): DupeWeekResult {
  if (!settingBool('TIMON_VAULT_DUPES_WEEKLY')) return { ran: false, reason: 'off' };
  const root = configuredVaultRoot();
  if (!root) return { ran: false, reason: 'no_vault' };
  const week = isoWeekKey(now);
  if (readRecord()?.week === week) return { ran: false, reason: 'done_this_week' };
  atomicWrite(recordFile(), JSON.stringify({ week, startedAt: now } satisfies WeekRecord, null, 2));

  // A small vault is compared pair by pair; above 2,000 notes the scan keeps to its blocks (same
  // title, tag, link or folder) on its own, so the pass stays bounded.
  const scan = findVaultDuplicates(root, { allPairs: true, skipPrefixes: vaultDupeSkipPrefixes() });
  let proposed = 0;
  // Candidates come strongest first, so the first proposal that takes a note is its best pair.
  // A note already in a proposal of this pass is not offered again: three copies of one note make
  // one card, not three, and the cap goes to other pairs.
  const taken = new Set<string>();
  for (const candidate of scan.candidates) {
    if (proposed >= cap) break;
    if (taken.has(candidate.a) || taken.has(candidate.b)) continue;
    try {
      if (proposeForCandidate(root, candidate, VAULT_DUPE_PROPOSER)) {
        proposed += 1;
        taken.add(candidate.a);
        taken.add(candidate.b);
      }
    } catch (err) {
      // One pair that cannot be proposed (a secret in it, a note too large) does not stop the rest.
      console.warn(`[vault-dupes] ${candidate.a} / ${candidate.b} not proposed: ${(err as Error).message}`);
    }
  }
  atomicWrite(recordFile(), JSON.stringify({
    week, startedAt: now, finishedAt: Date.now(), proposed, candidates: scan.candidates.length,
  } satisfies WeekRecord, null, 2));
  return { ran: true, week, candidates: scan.candidates.length, proposed, complete: scan.complete };
}

