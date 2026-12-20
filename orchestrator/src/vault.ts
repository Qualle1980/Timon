/**
 * P17 - Obsidian vault adapter: search for every role, writes only as a
 * reviewed proposal.
 *
 * - `searchVault`: read-only keyword search over the vault's Markdown notes,
 *   a hit count limit and a trust status per hit (`VaultTrust`).
 * - `proposeVaultChange`: stores a proposal with a diff. Nothing is written.
 *   A secret in the new text rejects the proposal; removing a note is refused.
 * - `approveVaultProposal`: the only write path. Snapshot of the old file
 *   first, then an atomic write (temp file + rename). Called for a person, or for the evening adviser under its own name.
 *   A proposal that names source notes is refused when one of those notes
 *   changed, and a duplicate, merge or supersede is refused when a source
 *   listed on the note being set aside is missing from the note that remains.
 *
 * The vault path comes from `vaultRoot()` (`TIMON_VAULT_PATH`, then
 * `TIMON_BRAIN_VAULT` when that is empty); empty = off.
 * State (proposals, ledger, snapshots) lives under `<TIMON_HOME>/vault/`.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { VAULT_DIR } from './paths.js';
import { settingStr } from './settings.js';
import { vaultIndexFile } from './vault-index.js';
import { parseNoteMeta } from './vault-note-meta.js';
import {
  type VaultRetriever, type VaultSearchResultV2, type VaultSearchVariant, createVaultRetriever,
} from './vault-retriever.js';
import { VAULT_SKIP_DIRS, pathInsideOrSame, vaultRoot } from './vault-root.js';

export { pathInsideOrSame };

export class VaultError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

export const VAULT_SEARCH_DEFAULT_LIMIT = 8;
export const VAULT_SEARCH_MAX_LIMIT = 50;
export const VAULT_NOTE_MAX_BYTES = 200_000;
const SCAN_FILE_CAP = 5000;
const SNIPPET_CHARS = 240;

/**
 * Who last wrote a note, as far as the daemon can tell:
 * - `agent-approved`: an agent's proposal a person approved (proposal ledger).
 * - `agent`: written by an agent or by Timon itself with no review (`recordAgentWrite`).
 * - `person`: neither ledger holds this exact text, so somebody outside Timon wrote or edited
 *   it. That is no proof a person checked it, and never an approval.
 * Only the ledgers under `<TIMON_HOME>/vault/` decide; a note's own front matter decides nothing,
 * because whoever writes a file can write any front matter.
 */
export type VaultTrust = 'person' | 'agent' | 'agent-approved';
export type VaultHit = { path: string; snippet: string; score: number; trust: VaultTrust };
export type VaultSearchResult = { q: string; count: number; truncated: boolean; hits: VaultHit[] };
export type VaultProposalStatus = 'pending' | 'approved' | 'rejected';

/**
 * Why a proposal exists. Absent on older proposals, which stay ordinary writes.
 * `SUPERSEDE` is never chosen from a date; only its approval check lives here.
 */
export const VAULT_PROPOSAL_KINDS = ['DUPLICATE', 'MERGE', 'SUPERSEDE', 'CONFLICT', 'REVIEW'] as const;
export type VaultProposalKind = (typeof VAULT_PROPOSAL_KINDS)[number];

/** A note the proposal was built from, hashed at that moment (raw bytes, SHA-256). */
export type VaultProposalSource = { path: string; sha256: string };

export type VaultProposal = {
  id: string;
  path: string;
  /** SHA-256 of the note when proposed; null = the note does not exist yet. */
  baseSha: string | null;
  content: string;
  diff: string;
  rationale: string;
  proposer: string | null;
  /** Resolved vault root the proposal was made for. */
  root: string;
  status: VaultProposalStatus;
  createdAt: number;
  decidedAt?: number;
  decidedBy?: string | null;
  backup?: string | null;
  /** Set only for a classified proposal. Omitted on an ordinary write. */
  kind?: VaultProposalKind;
  /** Notes the proposal rests on. Omitted when the proposal has none. */
  sources?: VaultProposalSource[];
  /** The two vault paths, sorted, separated by a newline. */
  pairKey?: string;
};

/** The configured vault root, or null (adapter off / folder missing). */
export function configuredVaultRoot(): string | null {
  return vaultRoot();
}

/** `..` only as a whole first segment leaves the parent; a child named `..x` stays inside. */
const LEAVES = /^\.\.(?:[\\/]|$)/;

export function requireVaultRoot(): string {
  const root = configuredVaultRoot();
  if (!root) throw new VaultError('vault_off', 'the Obsidian vault is not configured (setting TIMON_VAULT_PATH)');
  return root;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const shaBytes = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel !== '' && !LEAVES.test(rel) && !isAbsolute(rel);
}

/**
 * A note path inside the vault: relative, `.md`, no `..`, no hidden or tool
 * folders, and no symlink leading outside. Returns the absolute path.
 */
export function resolveVaultNote(root: string, rel: unknown): { abs: string; rel: string } {
  if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')) throw new VaultError('path_invalid', 'a note path is required');
  const norm = rel.trim().replace(/\\/g, '/');
  if (isAbsolute(norm) || /^[A-Za-z]:/.test(norm) || norm.startsWith('/')) throw new VaultError('path_outside_vault', 'the path must be relative to the vault');
  const parts = norm.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) throw new VaultError('path_outside_vault', 'the path leaves the vault');
  if (parts.some((p) => VAULT_SKIP_DIRS.has(p))) throw new VaultError('path_protected', 'that folder of the vault is protected');
  if (!/\.md$/i.test(parts[parts.length - 1]!)) throw new VaultError('path_invalid', 'only Markdown notes (.md) can be proposed');
  const abs = resolve(root, ...parts);
  if (!isInside(root, abs)) throw new VaultError('path_outside_vault', 'the path leaves the vault');
  // A symlink on an existing ancestor (or the note itself) must stay inside.
  let probe = abs;
  while (!existsSync(probe) && probe !== root) probe = dirname(probe);
  let real: string;
  try { real = realpathSync(probe); } catch { throw new VaultError('path_invalid', 'the path cannot be resolved'); }
  if (real !== root && !isInside(root, real)) throw new VaultError('path_outside_vault', 'the path leaves the vault through a link');
  return { abs, rel: parts.join('/') };
}

/* -- secrets --------------------------------------------------------------- */

const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'api key', re: /(?:^|[^A-Za-z0-9])(?:sk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|[sr]k_live_[0-9A-Za-z]{16,})/ },
  { name: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'JWT', re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/ },
  { name: 'credential assignment', re: /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]secret)\b["']?\s*[:=]\s*["']?[^\s"']{8,}/i },
  { name: 'credential in URL', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/i },
];

/** Names of the secret kinds found in `text` (empty = clean). Never returns the secret. */
export function scanForSecrets(text: string): string[] {
  const found: string[] = [];
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) found.push(p.name);
  return found;
}

/* -- ledgers: which notes an approved proposal, or an agent, last wrote ----- */

const ledgerFile = () => join(VAULT_DIR, 'ledger.json');
const agentLedgerFile = () => join(VAULT_DIR, 'agent-written.json');
const proposalsDir = () => join(VAULT_DIR, 'proposals');
const backupsDir = () => join(VAULT_DIR, 'backups');

function readLedger(): Record<string, string> {
  try { return JSON.parse(readFileSync(ledgerFile(), 'utf8')) as Record<string, string>; } catch { return {}; }
}

/** A ledger for the trust status: `null` when the file is there but cannot be read as one. */
function readTrustLedger(file: string): Record<string, string> | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, string>;
  } catch {
    return null;
  }
}

/**
 * Records that `text` at the vault-relative path `rel` is written by an agent or by Timon itself,
 * with no review. Call it BEFORE the note is written: an entry without a note changes nothing,
 * a note without an entry would be reported as a person's.
 */
export function recordAgentWrite(rel: string, text: string): void {
  const ledger = readTrustLedger(agentLedgerFile());
  if (!ledger) throw new VaultError('ledger_unreadable', 'the record of agent-written notes cannot be read; nothing was written');
  ledger[rel] = sha(text);
  atomicWrite(agentLedgerFile(), JSON.stringify(ledger, null, 2));
  noteVaultWrite(rel);
}

/**
 * Runs `write`, which turns the note's text from `before` into `after` by Timon's own addition, and
 * keeps the note's trust status (Wrong: the new hash matches no ledger, so an agent's note counts as
 * a person's). The entry moves before the write and back when the write fails.
 */
export function rewriteKeepingTrust(rel: string, before: string, after: string, write: () => void): void {
  const approved = readTrustLedger(ledgerFile());
  const written = readTrustLedger(agentLedgerFile());
  if (!approved || !written) throw new VaultError('ledger_unreadable', 'the record of agent-written notes cannot be read; nothing was written');
  const trust = trustOf(rel, before, approved, written);
  if (trust === 'person') {
    write();
    noteVaultWrite(rel);
    return;
  }
  recordAgentWrite(rel, after);
  try {
    write();
  } catch (err) {
    recordAgentWrite(rel, before);
    throw err;
  }
  // Only now: until the write is done the note's old text stays approved.
  if (trust === 'agent-approved') {
    approved[rel] = sha(after);
    atomicWrite(ledgerFile(), JSON.stringify(approved, null, 2));
  }
}

/**
 * The trust status of one note. An unreadable ledger never raises it: without the record nobody
 * can tell an agent's note from a person's, so every note it cannot vouch for counts as `agent`.
 */
function trustOf(rel: string, text: string, approved: Record<string, string> | null, written: Record<string, string> | null): VaultTrust {
  return trustOfHash(rel, sha(text), approved, written);
}

function trustOfHash(rel: string, hash: string, approved: Record<string, string> | null, written: Record<string, string> | null): VaultTrust {
  if (approved && Object.hasOwn(approved, rel) && approved[rel] === hash) return 'agent-approved';
  if (!approved || !written) return 'agent';
  return Object.hasOwn(written, rel) && written[rel] === hash ? 'agent' : 'person';
}

/**
 * The trust rule of `searchVault`, for a caller that already hashed the note it read. Reads both
 * ledgers once, so one search pays for them once; the same rule then applies to every hit.
 */
export function vaultTrustResolver(): (rel: string, sha256: string) => VaultTrust {
  const approved = readTrustLedger(ledgerFile());
  const written = readTrustLedger(agentLedgerFile());
  return (rel, hash) => trustOfHash(rel, hash, approved, written);
}

/* -- tier record: which notes Timon itself vouches for ---------------------- */

const tierLedgerFile = () => join(VAULT_DIR, 'note-tiers.json');

type TierEntry = { sha256: string; tier: 'verified' | 'confirmed' };

/** The tier record: `null` when the file is there but cannot be read as one. */
function readTierLedger(): Record<string, TierEntry> | null {
  const raw = readTrustLedger(tierLedgerFile()) as Record<string, unknown> | null;
  if (!raw) return null;
  const out: Record<string, TierEntry> = {};
  for (const [rel, value] of Object.entries(raw)) {
    if (value === null || typeof value !== 'object') continue;
    const { sha256, tier } = value as { sha256?: unknown; tier?: unknown };
    if (typeof sha256 === 'string' && (tier === 'verified' || tier === 'confirmed')) out[rel] = { sha256, tier };
  }
  return out;
}

/**
 * Records that Timon checked the evidence of `text` at the vault-relative path `rel` against its
 * own records. The entry holds the hash of that exact text: any later edit of the note, by anyone,
 * drops the tier again. The note's front matter is never what raises it (`effectiveTier`).
 */
export function recordNoteTier(rel: string, text: string, tier: 'verified' | 'confirmed'): void {
  const ledger = readTierLedger();
  if (!ledger) throw new VaultError('ledger_unreadable', 'the record of note tiers cannot be read; nothing was recorded');
  ledger[rel] = { sha256: sha(text), tier };
  atomicWrite(tierLedgerFile(), JSON.stringify(ledger, null, 2));
  noteVaultWrite(rel);
}

/**
 * Takes back a person's confirmation of `rel`. True when there was one. A `verified` entry, which
 * Timon recorded from its own evidence, is not the person's to take back here and stays.
 */
export function clearNoteTier(rel: string): boolean {
  const ledger = readTierLedger();
  if (!ledger) throw new VaultError('ledger_unreadable', 'the record of note tiers cannot be read; nothing was changed');
  if (!Object.hasOwn(ledger, rel) || ledger[rel]!.tier !== 'confirmed') return false;
  delete ledger[rel];
  atomicWrite(tierLedgerFile(), JSON.stringify(ledger, null, 2));
  noteVaultWrite(rel);
  return true;
}

/**
 * The notes a person confirmed, with the hash of the text they confirmed. A caller still compares
 * the hash with the note as it is now: an edit since then is no longer confirmed.
 */
export function confirmedNoteEntries(): { rel: string; sha256: string }[] {
  const ledger = readTierLedger();
  if (!ledger) return [];
  return Object.entries(ledger)
    .filter(([, entry]) => entry.tier === 'confirmed')
    .map(([rel, entry]) => ({ rel, sha256: entry.sha256 }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
}

/** The hash the tier record keeps for a note text. */
export function noteTextHash(text: string): string {
  return sha(text);
}

/** The tier Timon vouches for, per note and exact text. An unreadable record vouches for nothing. */
export function vaultTierResolver(): (rel: string, sha256: string) => 'verified' | 'confirmed' | null {
  const ledger = readTierLedger();
  return (rel, hash) => {
    if (!ledger || !Object.hasOwn(ledger, rel)) return null;
    const entry = ledger[rel]!;
    return entry.sha256 === hash ? entry.tier : null;
  };
}

/** Atomic write: temp file in the same folder, flushed, then renamed over the target. */
export function atomicWrite(abs: string, data: string, beforeRename?: () => void): void {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
  closeSync(fd);
  try {
    beforeRename?.();
    renameSync(tmp, abs);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw err;
  }
}

/* -- search ---------------------------------------------------------------- */

export function* walkNotes(root: string): Generator<string> {
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!VAULT_SKIP_DIRS.has(e.name)) stack.push(join(dir, e.name));
      } else if (e.isFile() && /\.md$/i.test(e.name)) {
        if (++seen > SCAN_FILE_CAP) return;
        yield join(dir, e.name);
      }
    }
  }
}

/**
 * Ranked search through the variant of `TIMON_VAULT_SEARCH_VARIANT`. The four fields of a hit stay
 * as they were; title, tier and the variant that answered are added. A broken index never fails a
 * search: the scan answers and the result says `degraded`.
 */
export function searchVault(root: string, rawQuery: string, opts: { limit?: number } = {}): VaultSearchResultV2 {
  // The index catches up with the disk in the background, at most once a minute. A note Timon
  // itself just wrote (an approved proposal, an agent's note) must be found by the very next
  // search, so the notes written since this root's last search are indexed one by one first.
  // Walking the whole vault for that froze the daemon for seconds on a slow disk.
  const seen = searchedAtWrite.get(root) ?? 0;
  const result = retrieverFor(root).search(rawQuery, {
    limit: opts.limit,
    written: writtenSince(seen),
    // The log of written notes was trimmed past this root's last search: a full walk is due.
    syncNow: seen < writtenTrimmedThrough,
  });
  searchedAtWrite.set(root, vaultWrites);
  return result;
}

/** Rephrasings a caller may add to one search; more would only repeat the same notes slower. */
export const VAULT_SEARCH_MAX_ALTERNATIVES = 3;
/** The usual constant of reciprocal rank fusion: rank 1 and rank 5 stay close, so no list dominates. */
const RRF_K = 60;

/**
 * One search with up to three rephrasings of the question, for a caller (the General, a person)
 * who does not know the words a note uses. Each phrasing is searched on its own; the lists are
 * merged by reciprocal rank fusion, so a note found by several phrasings rises and a note found
 * by one still comes back. Without alternatives this is `searchVault`.
 */
export function searchVaultWithAlternatives(
  root: string,
  rawQuery: string,
  alternatives: readonly string[],
  opts: { limit?: number } = {},
): VaultSearchResultV2 {
  const extra = [...new Set(alternatives.map((a) => a.trim()).filter((a) => a && a !== rawQuery.trim()))]
    .slice(0, VAULT_SEARCH_MAX_ALTERNATIVES);
  const main = searchVault(root, rawQuery, opts);
  if (extra.length === 0) return main;
  const limit = Math.min(VAULT_SEARCH_MAX_LIMIT, Math.max(1, Math.floor(Number(opts.limit) || VAULT_SEARCH_DEFAULT_LIMIT)));
  const results = [main, ...extra.map((q) => searchVault(root, q, opts))];
  const fused = new Map<string, { hit: VaultSearchResultV2['hits'][number]; rrf: number; best: number }>();
  for (const result of results) {
    result.hits.forEach((hit, i) => {
      const seen = fused.get(hit.path);
      if (!seen) fused.set(hit.path, { hit, rrf: 1 / (RRF_K + i + 1), best: i });
      else {
        seen.rrf += 1 / (RRF_K + i + 1);
        if (i < seen.best) { seen.hit = hit; seen.best = i; }
      }
    });
  }
  const ranked = [...fused.values()].sort((a, b) => b.rrf - a.rrf || a.best - b.best || a.hit.path.localeCompare(b.hit.path));
  const hits = ranked.slice(0, limit).map(({ hit, rrf }) => ({ ...hit, score: Math.round(rrf * 1e6) / 1e6 }));
  return {
    ...main,
    count: hits.length,
    truncated: results.some((r) => r.truncated) || ranked.length > limit,
    hits,
    degraded: results.some((r) => r.degraded),
    stage: main.stage ?? results.find((r) => r.stage !== null)?.stage ?? null,
    hiddenSuperseded: Math.max(...results.map((r) => r.hiddenSuperseded)),
  };
}

/** Notes written by Timon since start; a vault root remembers the count its last search saw. */
let vaultWrites = 0;
const searchedAtWrite = new Map<string, number>();
/** Which note each write touched, by write count. Bounded: a mission can record many notes at once. */
const WRITTEN_LOG_CAP = 500;
let writtenLog: Array<{ at: number; rel: string }> = [];
/** The highest write count dropped from `writtenLog`. A search older than it cannot list its notes. */
let writtenTrimmedThrough = 0;

function noteVaultWrite(rel: string): void {
  vaultWrites += 1;
  writtenLog.push({ at: vaultWrites, rel });
  if (writtenLog.length > WRITTEN_LOG_CAP) {
    const dropped = writtenLog.length - WRITTEN_LOG_CAP;
    writtenTrimmedThrough = writtenLog[dropped - 1]!.at;
    writtenLog = writtenLog.slice(dropped);
  }
}

/** The notes written after write count `seen`, each once. */
function writtenSince(seen: number): string[] {
  return [...new Set(writtenLog.filter((entry) => entry.at > seen).map((entry) => entry.rel))];
}

/**
 * How many notes Timon has written in this process. The vault map keeps a
 * picture of the folder until this moves: a search can wait for the index,
 * the map cannot, because the General just stored the note it will ask for.
 */
export function vaultWriteGeneration(): number {
  return vaultWrites;
}

/** One retriever (and one open index) per vault folder, for the life of the daemon. */
const retrievers = new Map<string, VaultRetriever>();

function retrieverFor(root: string): VaultRetriever {
  let retriever = retrievers.get(root);
  if (!retriever) {
    retriever = createVaultRetriever(root, {
      variant: vaultSearchVariant,
      loadTrust: vaultTrustResolver,
      loadTier: vaultTierResolver,
      legacy: searchVaultLegacy,
      indexFile: vaultIndexFile(VAULT_DIR, root),
      skipDirs: VAULT_SKIP_DIRS,
      folderWeights: vaultFolderWeights(),
    });
    retrievers.set(root, retriever);
  }
  return retriever;
}

/** Read at each search, so a change in the settings applies without a restart. */
function vaultSearchVariant(): VaultSearchVariant {
  const value = settingStr('TIMON_VAULT_SEARCH_VARIANT').trim();
  return value === 'scan' || value === 'legacy' ? value : 'index';
}

/**
 * `TIMON_VAULT_FOLDER_WEIGHTS`, parsed once per retriever. A broken value weighs nothing rather
 * than failing the search; a weight is held between 0.5 and 1.5, so a folder can only nudge.
 */
export function vaultFolderWeights(raw: string = settingStr('TIMON_VAULT_FOLDER_WEIGHTS')): { prefix: string; weight: number }[] {
  if (!raw.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out: { prefix: string; weight: number }[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue;
    const { prefix, weight } = item as { prefix?: unknown; weight?: unknown };
    if (typeof prefix !== 'string' || !prefix.trim() || typeof weight !== 'number' || !Number.isFinite(weight)) continue;
    out.push({ prefix: prefix.trim(), weight: Math.min(1.5, Math.max(0.5, weight)) });
  }
  return out;
}

/**
 * Brings the index up to date in the background after the daemon starts, so the first search of
 * the day does not wait for a cold walk of the vault. Nothing to do without a vault.
 */
export async function warmVaultSearch(): Promise<void> {
  const root = configuredVaultRoot();
  if (!root) return;
  const started = Date.now();
  await retrieverFor(root).warm();
  const status = retrieverFor(root).status();
  console.log(`[vault] search ready: variant=${status.variant} notes=${status.notes ?? 'none'} degraded=${status.degraded ? 1 : 0} ms=${Date.now() - started}`);
}

/** Closes every open index (daemon stop, tests). */
export function closeVaultSearch(): void {
  for (const retriever of retrievers.values()) retriever.close();
  retrievers.clear();
  searchedAtWrite.clear();
  writtenLog = [];
  writtenTrimmedThrough = 0;
}

/** The search before slice 6: every note read, every word must occur. Kept as the `legacy` variant. */
export function searchVaultLegacy(root: string, rawQuery: string, opts: { limit?: number } = {}): VaultSearchResult {
  const q = String(rawQuery ?? '').trim();
  const limit = Math.min(VAULT_SEARCH_MAX_LIMIT, Math.max(1, Math.floor(Number(opts.limit) || VAULT_SEARCH_DEFAULT_LIMIT)));
  if (!q) return { q: '', count: 0, truncated: false, hits: [] };
  const terms = [...new Set(q.toLowerCase().split(/\s+/).filter((t) => t.length > 0))];
  const approved = readTrustLedger(ledgerFile());
  const written = readTrustLedger(agentLedgerFile());
  const scored: VaultHit[] = [];
  for (const abs of walkNotes(root)) {
    let text: string;
    try {
      if (statSync(abs).size > VAULT_NOTE_MAX_BYTES * 5) continue;
      text = readFileSync(abs, 'utf8');
    } catch { continue; }
    const rel = relative(root, abs).split(sep).join('/');
    const lower = text.toLowerCase();
    const lowerPath = rel.toLowerCase();
    let score = 0;
    let all = true;
    let first = -1;
    for (const t of terms) {
      const inBody = lower.indexOf(t);
      const inPath = lowerPath.includes(t);
      if (inBody < 0 && !inPath) { all = false; continue; }
      score += (inPath ? 3 : 0) + (inBody >= 0 ? 1 + Math.min(3, lower.split(t).length - 2) : 0);
      if (inBody >= 0 && (first < 0 || inBody < first)) first = inBody;
    }
    // Every word must match: an over-matching vault search would put more
    // private text into prompts.
    if (!all || score === 0) continue;
    const start = Math.max(0, first < 0 ? 0 : first - 60);
    const snippet = text.slice(start, start + SNIPPET_CHARS).replace(/\s+/g, ' ').trim();
    scored.push({ path: rel, snippet, score, trust: trustOf(rel, text, approved, written) });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return { q, count: Math.min(scored.length, limit), truncated: scored.length > limit, hits: scored.slice(0, limit) };
}

/* -- diff ------------------------------------------------------------------ */

/** Small line diff (LCS) in unified-like form, enough for a person to review. */
export function lineDiff(before: string, after: string): string {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  if (a.length * b.length > 4_000_000) {
    return `--- old (${a.length} lines)\n+++ new (${b.length} lines)\n(note too large for a line diff; the whole note is replaced)`;
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: string[] = [before === '' ? '--- (new note)' : '--- old', '+++ new'];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push(` ${a[i]}`); i++; j++; }
    else if (j < b.length && (i === a.length || dp[i]![j + 1]! >= dp[i + 1]![j]!)) { out.push(`+${b[j]}`); j++; }
    else { out.push(`-${a[i]}`); i++; }
  }
  return out.join('\n');
}

/* -- proposals ------------------------------------------------------------- */

const proposalFile = (id: string) => join(proposalsDir(), `${id}.json`);

function saveProposal(p: VaultProposal): void {
  atomicWrite(proposalFile(p.id), JSON.stringify(p, null, 2));
}

export function getVaultProposal(id: string): VaultProposal | undefined {
  if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
  try { return JSON.parse(readFileSync(proposalFile(id), 'utf8')) as VaultProposal; } catch { return undefined; }
}

export function listVaultProposals(status?: VaultProposalStatus): VaultProposal[] {
  let names: string[] = [];
  try { names = readdirSync(proposalsDir()); } catch { return []; }
  const all = names.filter((n) => n.endsWith('.json')).map((n) => getVaultProposal(n.slice(0, -5))).filter((p): p is VaultProposal => !!p);
  return all.filter((p) => !status || p.status === status).sort((a, b) => b.createdAt - a.createdAt);
}

export type ProposeInput = {
  path: unknown;
  content?: unknown;
  rationale?: unknown;
  operation?: unknown;
  /** Classified proposals only. An ordinary write leaves this unset. */
  kind?: unknown;
  sources?: unknown;
  pairKey?: unknown;
};

/**
 * Stores a proposal; writes nothing to the vault. Refuses removal, a path
 * outside the vault and any text that looks like a secret.
 */
export function proposeVaultChange(root: string, input: ProposeInput, proposer: string | null): VaultProposal {
  const op = input.operation === undefined ? 'write' : String(input.operation);
  if (op !== 'write') throw new VaultError('delete_blocked', `operation "${op}" is blocked: the vault adapter only creates or updates notes, it never removes or moves them`);
  const { abs, rel } = resolveVaultNote(root, input.path);
  const pathSecrets = scanForSecrets(rel);
  if (pathSecrets.length) throw new VaultError('secret_detected', `the note path contains what looks like a secret (${pathSecrets.join(', ')})`);
  if (typeof input.content !== 'string') throw new VaultError('content_invalid', 'content (the full new text of the note) is required');
  if (Buffer.byteLength(input.content) > VAULT_NOTE_MAX_BYTES) throw new VaultError('content_too_large', `a note may not exceed ${VAULT_NOTE_MAX_BYTES} bytes`);
  const rationale = typeof input.rationale === 'string' ? input.rationale.trim().slice(0, 1000) : '';
  if (!rationale) throw new VaultError('rationale_required', 'a one-sentence rationale is required');
  const secrets = scanForSecrets(input.content);
  if (secrets.length) throw new VaultError('secret_detected', `the proposal contains what looks like a secret (${secrets.join(', ')}); remove it`);
  const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
  if (before !== null && before === input.content) throw new VaultError('no_change', 'the note already has this text');
  const p: VaultProposal = {
    id: randomUUID(), path: rel, baseSha: before === null ? null : sha(before),
    content: input.content, diff: lineDiff(before ?? '', input.content), rationale,
    proposer, root, status: 'pending', createdAt: Date.now(),
  };
  // Optional fields are added only when the caller set them, so an ordinary
  // proposal is stored with the same keys as before.
  attachProposalClass(p, input);
  saveProposal(p);
  return p;
}

const RETIRING_KINDS: ReadonlySet<VaultProposalKind> = new Set(['DUPLICATE', 'MERGE', 'SUPERSEDE']);

function isProposalKind(value: string): value is VaultProposalKind {
  return (VAULT_PROPOSAL_KINDS as readonly string[]).includes(value);
}

function attachProposalClass(p: VaultProposal, input: ProposeInput): void {
  if (input.kind !== undefined) {
    if (typeof input.kind !== 'string' || !isProposalKind(input.kind)) {
      throw new VaultError('content_invalid', 'kind must be DUPLICATE, MERGE, SUPERSEDE, CONFLICT or REVIEW');
    }
    p.kind = input.kind;
  }
  if (input.sources !== undefined) p.sources = parseProposalSources(input.sources);
  if (input.pairKey !== undefined) {
    if (typeof input.pairKey !== 'string' || input.pairKey.trim() === '' || input.pairKey.length > 2000) {
      throw new VaultError('content_invalid', 'pairKey must name the two notes');
    }
    p.pairKey = input.pairKey;
  }
}

function parseProposalSources(value: unknown): VaultProposalSource[] {
  if (!Array.isArray(value) || value.length > 20) throw new VaultError('content_invalid', 'sources must be a list of notes');
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new VaultError('content_invalid', 'sources must be a list of notes');
    const rec = item as Record<string, unknown>;
    if (typeof rec.path !== 'string' || typeof rec.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(rec.sha256)) {
      throw new VaultError('content_invalid', 'each source needs a path and a sha256');
    }
    return { path: rec.path, sha256: rec.sha256.toLowerCase() };
  });
}

/**
 * Every named source must still be the bytes that were hashed. A missing
 * note is the same refusal as a changed one: the proposal was not about
 * the vault as it stands.
 */
function loadProposalSources(root: string, sources: readonly VaultProposalSource[]): Map<string, string> {
  const text = new Map<string, string>();
  for (const source of sources) {
    let abs: string;
    try {
      abs = resolveVaultNote(root, source.path).abs;
    } catch {
      throw new VaultError('proposal_stale', 'a source note changed since the proposal was made; ask for a fresh proposal');
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(abs);
    } catch {
      throw new VaultError('proposal_stale', 'a source note changed since the proposal was made; ask for a fresh proposal');
    }
    if (shaBytes(bytes) !== source.sha256) {
      throw new VaultError('proposal_stale', 'a source note changed since the proposal was made; ask for a fresh proposal');
    }
    text.set(source.path, bytes.toString('utf8'));
  }
  return text;
}

/**
 * A source under `## Quelle` of the note being set aside must still be
 * present on the note that remains (its new text, when the proposal
 * rewrites that note). The retiring note's own new text does not count:
 * that note is no longer current, so a source that lives only there is lost.
 */
function assertEvidenceKept(p: VaultProposal, sourceText: ReadonlyMap<string, string>): void {
  if (!p.kind || !RETIRING_KINDS.has(p.kind)) return;
  const sources = p.sources ?? [];
  if (sources.length === 0) return;
  const retiredRel = p.kind === 'MERGE'
    ? (sources.find((source) => source.path !== p.path)?.path ?? p.path)
    : p.path;
  const kept = sources.find((source) => source.path !== retiredRel);
  const retiredText = sourceText.get(retiredRel);
  if (retiredText === undefined) {
    throw new VaultError('evidence_lost', 'a source on the note being set aside is missing from the note that remains');
  }
  const destination = p.kind === 'MERGE' || !kept || kept.path === p.path
    ? p.content
    : (sourceText.get(kept.path) ?? '');
  if (missingEvidence(retiredText, retiredRel, destination)) {
    throw new VaultError('evidence_lost', 'a source on the note being set aside is missing from the note that remains');
  }
  if (p.kind === 'MERGE' && kept && kept.path !== retiredRel) {
    const keptText = sourceText.get(kept.path);
    if (keptText === undefined || missingEvidence(keptText, kept.path, p.content)) {
      throw new VaultError('evidence_lost', 'a source on the note being set aside is missing from the note that remains');
    }
  }
}

/** Lines and wikilinks under a `## Quelle` heading. Empty when the note has none. */
function evidenceMarks(raw: string, rel: string): string[] {
  const body = parseNoteMeta(rel, raw).body;
  const marks: string[] = [];
  let inSection = false;
  let fenceChar = '';
  let fenceLen = 0;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1] ?? '';
      const ch = marker[0] ?? '';
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
        continue;
      }
      if (ch === fenceChar && marker.length >= fenceLen && /^[ \t]*$/.test(line.slice(fence[0].length))) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    if (/^#{1,2}[ \t]/.test(line)) {
      inSection = /^##[ \t]+Quelle[ \t]*$/.test(line);
      continue;
    }
    if (!inSection) continue;
    const trimmed = line.trim();
    if (trimmed) marks.push(trimmed);
    for (const match of line.matchAll(/\[\[[^\]\n]+\]\]/g)) {
      if (match[0]) marks.push(match[0]);
    }
  }
  return marks;
}

function missingEvidence(note: string, rel: string, destination: string): boolean {
  return evidenceMarks(note, rel).some((mark) => !destination.includes(mark));
}

/** The single write path. A person's approval (or the evening adviser's, for its duplicate marks): snapshot, then atomic write. */
export function approveVaultProposal(root: string, id: string, approver: string | null): VaultProposal {
  const p = getVaultProposal(id);
  if (!p) throw new VaultError('proposal_not_found', 'no such proposal');
  if (p.status !== 'pending') throw new VaultError('proposal_decided', `the proposal is already ${p.status}`);
  if (p.root !== root) throw new VaultError('vault_changed', 'the configured vault is not the one this proposal was made for');
  const { abs, rel } = resolveVaultNote(root, p.path);
  const secrets = [...scanForSecrets(p.content), ...scanForSecrets(rel)];
  if (secrets.length) throw new VaultError('secret_detected', `the proposal contains what looks like a secret (${secrets.join(', ')})`);
  const exists = existsSync(abs);
  const current = exists ? readFileSync(abs, 'utf8') : null;
  if ((current === null ? null : sha(current)) !== p.baseSha) {
    throw new VaultError('proposal_stale', 'the note changed since the proposal was made; ask for a fresh proposal');
  }
  // Checked before any snapshot or write, so a refusal leaves the vault as it was.
  const sourceText = p.sources ? loadProposalSources(root, p.sources) : null;
  if (sourceText) assertEvidenceKept(p, sourceText);
  let backup: string | null = null;
  if (exists) {
    const dest = join(backupsDir(), `${new Date(p.createdAt).toISOString().replace(/[:.]/g, '-')}-${p.id.slice(0, 8)}`, ...rel.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(abs, dest);
    backup = dest;
  }
  atomicWrite(abs, p.content, () => {
    const now = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
    if ((now === null ? null : sha(now)) !== p.baseSha) throw new VaultError('proposal_stale', 'the note changed while it was being written; ask for a fresh proposal');
  });
  const ledger = readLedger();
  ledger[rel] = sha(p.content);
  atomicWrite(ledgerFile(), JSON.stringify(ledger, null, 2));
  noteVaultWrite(rel);
  const done: VaultProposal = { ...p, status: 'approved', decidedAt: Date.now(), decidedBy: approver, backup };
  saveProposal(done);
  return done;
}

export function rejectVaultProposal(id: string, by: string | null): VaultProposal {
  const p = getVaultProposal(id);
  if (!p) throw new VaultError('proposal_not_found', 'no such proposal');
  if (p.status !== 'pending') throw new VaultError('proposal_decided', `the proposal is already ${p.status}`);
  const done: VaultProposal = { ...p, status: 'rejected', decidedAt: Date.now(), decidedBy: by };
  saveProposal(done);
  return done;
}
