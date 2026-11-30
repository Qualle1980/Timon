/**
 * S3 — `ctx.provider.scratch`: where the daemon keeps a provider plugin's
 * per-mission state (`docs/PROVIDERS-SDK.md` § 6.1, § 8).
 *
 * The product's own providers keep theirs in `codex-runs/`, `grok-runs/`,
 * `copilot-runs/`, `system-prompts/` — each hand-made, each with its own purge.
 * A plugin gets one folder per mission under `<TIMON_HOME>/provider-runs/<plugin>/`:
 * private (0700), namespaced by plugin (one cannot reach another's), created on the
 * first request of a LAUNCH. Whatever the CLI stores there — a session store — lives
 * as long as the conversation can be resumed: a kill keeps it (a terminated mission
 * reopens on the next message, TIM-0111), a backend switch removes it, and
 * `purgeProviderScratch` removes it once the mission has been over for a retention.
 *
 * A probe is not a mission: with no launch in progress nothing is created
 * (`BackendLaunchContext.kind === 'probe'`).
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { protectedHomeDirProblem } from './credential-home-dirs.js';
import { isDirectoryLink, linkDirectory, removeDirectoryLink } from '../host/directory-link.js';
import { ensurePrivateDir } from '../host/private-dir.js';
import { TIMON_HOME } from '../paths.js';
import { PROVIDER_PROFILES } from '../host/isolation.js';
import { holdsSealReference, type LaunchSeal } from './launch-seal.js';
import { forgetProviderMediaRoots } from './provider-media.js';
import { createScratchDir, type ProviderScratchDir, type ScratchLinkMethod } from './scratch-dir.js';

/**
 * The per-mission folders the product's providers kept before they became plugins, by the plugin that
 * took them over. A mission that was open across the update has its CLI's session store in the old
 * folder (`codex exec resume` finds its rollout there, nowhere else): the new folder adopts it, once,
 * the first time the plugin asks for the mission's folder — and is purged with it.
 */
const LEGACY_RUN_DIRS: Readonly<Record<string, string>> = { 'provider-codex': 'codex-runs' };

function legacyMissionDir(pluginId: string, missionId: string): string | null {
  const name = LEGACY_RUN_DIRS[pluginId];
  return name ? join(TIMON_HOME, name, missionId) : null;
}

/**
 * Returns the existing per-mission scratch folder for `pluginId` / `missionId`
 * (checking the legacy pre-plugin folder if the new one does not exist yet), or
 * `undefined` when no scratch folder exists on disk. Read-only: never creates
 * or mutates directories.
 */
export function existingMissionScratchPath(pluginId: string, missionId: string): string | undefined {
  const current = missionScratchPath(pluginId, missionId);
  if (existsSync(current)) return current;
  const legacy = legacyMissionDir(pluginId, missionId);
  return legacy && existsSync(legacy) ? legacy : undefined;
}

/** Moves the mission's old folder to the plugin's, if the plugin has none yet. Best effort: a failed move leaves the CLI a fresh folder, as before this existed. */
function adoptLegacyMissionDir(pluginId: string, missionId: string): void {
  const from = legacyMissionDir(pluginId, missionId);
  const to = homeScratchPath(pluginId, missionId);
  if (!from || existsSync(to) || !existsSync(from)) return;
  try {
    mkdirSync(join(to, '..'), { recursive: true, mode: 0o700 });
    renameSync(from, to);
  } catch (error) {
    console.warn(`[provider-scratch] could not carry ${from} over to ${to}: ${(error as Error).message}`);
  }
}

/**
 * Folders (relative to a mission's folder) a plugin's CLI fills with downloads it can fetch again,
 * that every mission would otherwise keep its own copy of. Codex, given one home per mission, pulls
 * its remote plugin catalog (~65 MB) and the curated plugins (~30 MB) into each: some 95 MB a
 * mission, kept for the whole session retention, against ~5 MB of conversation. They point to one
 * folder per plugin under `providerCacheDir()` instead. Sharing it is safe: Codex writes these files
 * to a temporary name and renames it over the old one, keys its catalog by account, and installs a
 * plugin in a private staging folder before moving it into place.
 */
const SHARED_CACHE_DIRS: Readonly<Record<string, readonly string[]>> = { 'provider-codex': ['cache', 'plugins/cache'] };

/** Where the caches the missions of a plugin share live: outside `provider-runs/`, which the purge reads as mission folders. */
export function providerCacheDir(): string {
  return join(TIMON_HOME, 'provider-cache');
}

function sharedCacheDirs(pluginId: string): readonly string[] {
  return (Object.hasOwn(SHARED_CACHE_DIRS, pluginId) ? SHARED_CACHE_DIRS[pluginId] : undefined) ?? [];
}

/** The plugin whose missions a folder of `TIMON_HOME` holds: a plugin's folder under `provider-runs/`, or one it took over. */
function pluginOfLegacyDir(name: string): string | null {
  return Object.entries(LEGACY_RUN_DIRS).find(([, dir]) => dir === name)?.[0] ?? null;
}

function inMission(missionDir: string, relativeDir: string): string {
  return join(missionDir, ...relativeDir.split('/'));
}

/**
 * Points the cache folders of a mission to the plugin's shared ones. A folder already there (a
 * mission begun before this existed, or an earlier turn's link) is left alone; the cache trim
 * takes a real one away once the mission is over. Best effort: a link that cannot be made leaves
 * the CLI its own folder, as before.
 */
function shareMissionCaches(pluginId: string, missionDir: string, cacheDir: string = providerCacheDir()): void {
  for (const dir of sharedCacheDirs(pluginId)) {
    const at = inMission(missionDir, dir);
    try {
      const shared = ensurePrivateDir(join(cacheDir, pluginId, dir.split('/').join('-')));
      // A link left dangling (the shared folder was deleted by hand, the home moved) is made again.
      if (isDirectoryLink(at) && !existsSync(at)) removeDirectoryLink(at);
      if (existsSync(at) || isDirectoryLink(at)) continue;
      mkdirSync(dirname(at), { recursive: true, mode: 0o700 });
      linkDirectory(shared, at);
    } catch (error) {
      console.warn(`[provider-scratch] could not share ${at}, the mission keeps its own: ${(error as Error).message}`);
    }
  }
}

/**
 * Removes a mission's folder without reaching into the shared caches: their links go first, on
 * their own, so the recursive removal that follows never meets one.
 */
function removeMissionDir(missionDir: string, pluginId: string | null): void {
  if (pluginId) {
    for (const dir of sharedCacheDirs(pluginId)) {
      const at = inMission(missionDir, dir);
      if (isDirectoryLink(at)) removeDirectoryLink(at);
    }
  }
  rmSync(missionDir, { recursive: true, force: true });
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function providerRunsDir(): string {
  return join(TIMON_HOME, 'provider-runs');
}

/** The mission's folder under the Timon home, whatever the placement says (nothing is created). */
function homeScratchPath(pluginId: string, missionId: string): string {
  return join(providerRunsDir(), segment('plugin id', pluginId), segment('mission id', missionId));
}

/**
 * Where the folder of `missionId` for `pluginId` is (nothing is created): the one its last launch
 * opened, else one that exists outside the Timon home (`MissionScratchPlacement`), else under
 * `provider-runs/`. Every reader of a mission's folder (the pictures a turn adopts, what the agent
 * may show, a compaction) goes through here, so it reads where the CLI wrote.
 */
export function missionScratchPath(pluginId: string, missionId: string): string {
  const home = homeScratchPath(pluginId, missionId);
  return opened.get(openedKey(pluginId, missionId)) ?? externalScratchPath(pluginId, missionId) ?? home;
}

/* ── A mission's folder outside the Timon home (P16d-10) ─────────────────── */

/**
 * A mission's folder that is not under `provider-runs/`: where it is, and how what a provider
 * writes into it is settled for the account the mission runs as.
 */
export type MissionScratchSite = {
  readonly path: string;
  /** A configuration text (JSON, TOML) on its way into the folder: the operator's paths it names, as that account reads them. */
  rewrite?(text: string): string;
  /** `link` of the folder: that account has its own sign-in, the operator's is never linked or copied there. */
  link(source: string, name: string): ScratchLinkMethod;
  /** Where the missions of a plugin share their download caches from this folder; absent: each mission keeps its own. */
  readonly cacheDir?: string;
};

/**
 * Who decides that a mission's folder lies outside the Timon home. One answers today: a mission
 * that runs as a Windows worker account cannot open the Timon home, so its folder is made inside
 * its worker slot (`slot-mission-home.ts`). Absent, every folder is under `provider-runs/`.
 */
export type MissionScratchPlacement = {
  /** The folder of `pluginId` for `missionId` when one exists outside the Timon home, else null. Creates nothing. */
  existing(pluginId: string, missionId: string): string | null;
  /**
   * Asked at every launch, before the provider writes anything: where this mission's folder is.
   * null: under the Timon home. Throws when the launch cannot have its folder where it must be.
   */
  open(input: { pluginId: string; missionId: string; backend: string; credentialDirs: readonly string[] }): MissionScratchSite | null;
  /** Every plugin's folder of the mission outside the Timon home. */
  foldersOf(missionId: string): Array<{ dir: string; pluginId: string }>;
  /** Every such folder of every mission, for the retention purge. */
  all(): Array<{ dir: string; pluginId: string; missionId: string }>;
  /** The mission's plugin folders are gone: removes what held them, if it is empty. */
  tidy(missionId: string): void;
};

let placement: MissionScratchPlacement | null = null;

/** Sets (or, with null, removes) the placement; the daemon sets it once, at import (`slot-mission-home.ts`). */
export function setMissionScratchPlacement(next: MissionScratchPlacement | null): void {
  placement = next;
  opened.clear();
}

/** The folder each mission's last launch opened, by plugin and mission: what its plugin was handed as `path`. */
const opened = new Map<string, string>();
const openedKey = (pluginId: string, missionId: string): string => `${pluginId}\0${missionId}`;

function forgetOpened(missionId: string): void {
  for (const key of [...opened.keys()]) if (key.endsWith(`\0${missionId}`)) opened.delete(key);
}

function externalScratchPath(pluginId: string, missionId: string): string | null {
  try { return placement?.existing(pluginId, missionId) ?? null; } catch { return null; }
}

/** Whether the mission's folder for `pluginId` lies outside the Timon home (inside a Windows worker slot). */
export function missionScratchIsExternal(pluginId: string, missionId: string): boolean {
  if (!SAFE_SEGMENT.test(pluginId) || !SAFE_SEGMENT.test(missionId)) return false;
  return missionScratchPath(pluginId, missionId) !== homeScratchPath(pluginId, missionId);
}

/** The plugin folders of a mission outside the Timon home, parked ones aside. */
function externalFolders(missionId: string): Array<{ dir: string; pluginId: string }> {
  try { return (placement?.foldersOf(missionId) ?? []).filter((entry) => !entry.dir.endsWith(PARKED_SUFFIX)); } catch { return []; }
}

/**
 * Removes a folder an account other than the daemon's may have written into (a worker slot's):
 * every link in it is removed as an entry and never entered, so a junction planted there cannot
 * turn the removal against a folder of the operator.
 */
function removeForeignTree(path: string): void {
  let stat;
  try { stat = lstatSync(path); } catch { return; }
  if (stat.isSymbolicLink()) { removeDirectoryLink(path); return; }
  if (!stat.isDirectory()) { rmSync(path, { force: true }); return; }
  for (const name of listDir(path)) removeForeignTree(join(path, name));
  rmdirSync(path);
}

function segment(kind: string, value: string): string {
  if (!SAFE_SEGMENT.test(value)) throw new Error(`${kind} \`${value.slice(0, 40)}\` is not a safe folder name`);
  return value;
}

/** Thrown when a scratch folder is asked for outside a launch: there is no mission to keep it for. */
export class ScratchWithoutLaunchError extends Error {
  constructor() {
    super('ctx.provider.scratch needs a launch in progress (call it from buildSpawn/launch or openSession): a probe has no mission to keep a folder for');
    this.name = 'ScratchWithoutLaunchError';
  }
}

/**
 * The folders the operator pointed a CLI's sign-in to by environment (`CODEX_AUTH_DIR`), as the
 * places `link` may take a source from. A folder of its own, never the home folder, a parent of
 * it, or a filesystem root: those would let a link reach every credential of the user.
 */
export function envCredentialRoots(names: readonly string[], env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  return names.flatMap((name) => {
    const value = env[name];
    if (!value || !isAbsolute(value)) return [];
    const dir = resolve(value);
    const fromDir = relative(dir, home);
    const homeIsInside = fromDir === '' || (!fromDir.startsWith('..') && !isAbsolute(fromDir));
    return homeIsInside || dir === parse(dir).root ? [] : [dir];
  });
}

/**
 * The scratch folder of `missionId` for plugin `pluginId`. `seal` is the launch in
 * progress — its references are written back as values inside the files — and
 * `credentialDirs` the folders (relative to the home) the plugin's providers
 * declared, the only places `link` takes a source from.
 */
export function openMissionScratch(input: {
  pluginId: string;
  missionId: string;
  seal: LaunchSeal | undefined;
  credentialDirs: readonly string[];
  /** Absolute folders, beyond the home-relative `credentialDirs`, `link` may take a source from: the account folders of this plugin's backends, the folders an operator variable names. */
  extraLinkRoots?: readonly string[];
  home?: string;
}): ProviderScratchDir {
  if (!input.seal) throw new ScratchWithoutLaunchError();
  const { seal } = input;
  const key = openedKey(segment('plugin id', input.pluginId), segment('mission id', input.missionId));
  // A mission that runs as a worker account keeps its folder inside its slot: nothing of the
  // operator's is linked into it, and no folder of an earlier launch under the Timon home is moved in.
  const site = placement?.open({ pluginId: input.pluginId, missionId: input.missionId, backend: seal.backend, credentialDirs: input.credentialDirs }) ?? null;
  if (site) {
    const foreign = createScratchDir({
      root: site.path,
      swap: (text, escape) => {
        const out = seal.swap(text, escape);
        return escape === 'json' && site.rewrite ? site.rewrite(out) : out;
      },
      linkInstead: (source, name) => site.link(source, name),
    });
    if (site.cacheDir) shareMissionCaches(input.pluginId, foreign.path, site.cacheDir);
    opened.set(key, foreign.path);
    return foreign;
  }
  adoptLegacyMissionDir(input.pluginId, input.missionId);
  const home = input.home ?? homedir();
  opened.set(key, homeScratchPath(input.pluginId, input.missionId));
  const scratch = createScratchDir({
    root: homeScratchPath(input.pluginId, input.missionId),
    swap: (text, escape) => seal.swap(text, escape),
    // Second lock: a folder registration would refuse is not a root even if it got into the list another way.
    linkRoots: [
      ...input.credentialDirs.filter((dir) => protectedHomeDirProblem(dir) === null).map((dir) => join(home, ...dir.split('/'))),
      ...(input.extraLinkRoots ?? []),
    ],
  });
  shareMissionCaches(input.pluginId, scratch.path);
  return scratch;
}

/** Where `openProfileScratch` puts the folder of `profileId` for `pluginId` (nothing is created). */
export function profileScratchPath(pluginId: string, profileId: string): string {
  return join(providerCacheDir(), segment('plugin id', pluginId), PROVIDER_PROFILES, segment('profile id', profileId));
}

/** Thrown when a text for a profile's folder carries a launch's reference: swapped back, it would stay on disk for good. */
export class ProfileScratchReferenceError extends Error {
  constructor() {
    super('this text carries a launch\'s reference, and a profile\'s folder outlives the mission: write it in scratch.mission() instead');
    this.name = 'ProfileScratchReferenceError';
  }
}

/**
 * The folder `pluginId` keeps for one profile it launches, across that profile's missions
 * (`ctx.provider.scratch.profile`): under `provider-cache/`, so that neither the retention
 * purge nor the cache trim, which read `provider-runs/` only, ever reaches it, and a backend
 * switch leaves it alone. The fence opens it to that profile's missions only. Nothing a
 * launch minted is written into it, and `link` takes no source: it outlives every mission.
 */
export function openProfileScratch(pluginId: string, profileId: string): ProviderScratchDir {
  return createScratchDir({
    root: profileScratchPath(pluginId, profileId),
    swap: (text) => {
      if (holdsSealReference(text)) throw new ProfileScratchReferenceError();
      return text;
    },
  });
}

/** The mission is explicitly done with: every plugin's folder for it goes, with the CLI's session store inside. */
export function disposeProviderScratch(missionId: string): void {
  if (!SAFE_SEGMENT.test(missionId)) return;
  forgetProviderMediaRoots(missionId);
  forgetOpened(missionId);
  // The folder a worker slot holds for the mission goes with it: the slot is then bound to nothing.
  for (const { dir } of externalFolders(missionId)) {
    try { removeForeignTree(dir); } catch { /* best effort: the retention purge comes back for it */ }
  }
  try { placement?.tidy(missionId); } catch { /* best effort */ }
  for (const pluginId of Object.keys(LEGACY_RUN_DIRS)) {
    const legacy = legacyMissionDir(pluginId, missionId);
    if (legacy) try { removeMissionDir(legacy, pluginId); } catch { /* best effort */ }
  }
  const base = providerRunsDir();
  if (!existsSync(base)) return;
  for (const plugin of readdirSync(base)) {
    try { removeMissionDir(join(base, plugin, missionId), plugin); } catch { /* best effort, like every dispose */ }
  }
}

/** A parked folder stays a sibling of the live ones: named after no mission, the retention purge dates it by itself if a daemon dies before settling it. */
const PARKED_SUFFIX = '.handover';
const PARKED_PATTERN = /\.handover$/;

export type ParkedProviderScratch = {
  /** The launch failed: drops what it wrote and puts the folders back. */
  restore(): void;
  /** The new backend took over: the folders are of no further use. */
  drop(): void;
};

/**
 * `disposeProviderScratch` that can be taken back. A backend switch empties the
 * mission's folders before its launch, since the new CLI may be served by the
 * same plugin, but a launch that fails must leave the old session resumable.
 */
export function parkProviderScratch(missionId: string): ParkedProviderScratch {
  if (!SAFE_SEGMENT.test(missionId)) return { restore() {}, drop() {} };
  forgetProviderMediaRoots(missionId);
  const legacy = Object.keys(LEGACY_RUN_DIRS).flatMap((pluginId) => {
    const dir = legacyMissionDir(pluginId, missionId);
    return dir ? [{ dir, pluginId }] : [];
  });
  const base = providerRunsDir();
  const parked: Array<{ dir: string; pluginId: string }> = [];
  // A folder inside a worker slot is parked like the others, and removed without entering a link.
  const foreign = externalFolders(missionId);
  const inSlot = new Set(foreign.map((entry) => entry.dir));
  const remove = (dir: string, pluginId: string): void => (inSlot.has(dir.replace(PARKED_PATTERN, '')) ? removeForeignTree(dir) : removeMissionDir(dir, pluginId));
  forgetOpened(missionId);
  for (const entry of [...legacy, ...listDir(base).map((plugin) => ({ dir: join(base, plugin, missionId), pluginId: plugin })), ...foreign]) {
    const { dir, pluginId } = entry;
    if (!existsSync(dir)) continue;
    try {
      remove(`${dir}${PARKED_SUFFIX}`, pluginId);
      renameSync(dir, `${dir}${PARKED_SUFFIX}`);
      parked.push(entry);
    } catch {
      // A folder that cannot move (a file still held on Windows) goes the way of
      // a dispose: the new CLI must not inherit it. This session is then lost.
      try { remove(dir, pluginId); } catch { /* best effort, like every dispose */ }
    }
  }
  return {
    restore() {
      disposeProviderScratch(missionId);
      for (const { dir } of parked) {
        try { renameSync(`${dir}${PARKED_SUFFIX}`, dir); } catch (error) {
          console.warn(`[provider-scratch] could not put ${dir} back: ${(error as Error).message}`);
        }
      }
    },
    drop() {
      for (const { dir, pluginId } of parked) {
        try { remove(`${dir}${PARKED_SUFFIX}`, pluginId); } catch { /* the retention purge takes it */ }
      }
    },
  };
}

/** Folders no provider writes any more, left on the disk of an install older than the provider plugins. */
const RETIRED_RUN_DIRS: readonly string[] = ['grok-runs'];

/** What the database says of a mission, for the purge: `live` = running, or reopened by a resume. */
export type ScratchMissionLifetime = { live: boolean; endedAt: number | null };

export type ScratchPurgeOutcome = { removed: string[]; keptLive: number; keptRecent: number };

/**
 * Removes the per-mission folders — every plugin's, and the ones the product's providers kept
 * before they became plugins — of missions over for at least `ttlMs`.
 *
 * Never on age alone: a folder is named after its mission and `lifetimeOf` reads the database.
 * A running mission, including one a resume brought back (`reopenMission` clears `ended_at`), is
 * never touched whatever its age: its folder may hold the thread it is about to resume. A folder
 * with no mission row (a one-shot launch, a purged row) falls back on its own date.
 */
export function purgeProviderScratch(
  lifetimeOf: (missionId: string) => ScratchMissionLifetime | null,
  ttlMs: number,
  now: number = Date.now(),
): ScratchPurgeOutcome {
  const out: ScratchPurgeOutcome = { removed: [], keptLive: 0, keptRecent: 0 };
  for (const { root, pluginId } of missionRoots()) {
    for (const missionId of listDir(root)) {
      const dir = join(root, missionId);
      let since: number | null;
      try {
        if (!statSync(dir).isDirectory()) continue;
        const life = lifetimeOf(missionId);
        if (life?.live) { out.keptLive += 1; continue; }
        since = life?.endedAt ?? statSync(dir).mtimeMs;
      } catch { continue; }
      if (now - since < ttlMs) { out.keptRecent += 1; continue; }
      try {
        removeMissionDir(dir, pluginId);
        forgetProviderMediaRoots(missionId);
        out.removed.push(missionId);
      } catch (error) {
        console.warn(`[provider-scratch] could not purge ${dir}: ${(error as Error).message}`);
      }
    }
  }
  // The folders worker slots hold: the same rule, by the mission each is named after. A slot
  // keeps a mission's folder exactly as long as the Timon home would have.
  let foreign: Array<{ dir: string; pluginId: string; missionId: string }> = [];
  try { foreign = placement?.all() ?? []; } catch { /* a slot that cannot be listed is purged at the next pass */ }
  const emptied = new Set<string>();
  for (const { dir, missionId } of foreign) {
    let since: number | null;
    try {
      const life = lifetimeOf(missionId);
      if (life?.live) { out.keptLive += 1; continue; }
      since = life?.endedAt ?? statSync(dir).mtimeMs;
    } catch { continue; }
    if (now - since < ttlMs) { out.keptRecent += 1; continue; }
    try {
      removeForeignTree(dir);
      emptied.add(missionId);
    } catch (error) {
      console.warn(`[provider-scratch] could not purge ${dir}: ${(error as Error).message}`);
    }
  }
  for (const missionId of emptied) {
    try { placement?.tidy(missionId); } catch { /* best effort */ }
    forgetProviderMediaRoots(missionId);
    forgetOpened(missionId);
    if (!out.removed.includes(missionId)) out.removed.push(missionId);
  }
  return out;
}

/** A folder with no mission row (a one-shot launch) may belong to a CLI still running: its caches wait this long. */
const UNKNOWN_MISSION_CACHE_GRACE_MS = 24 * 60 * 60 * 1000;

export type CacheTrimOutcome = { missions: number; bytes: number };

/**
 * Removes, from the folders of missions that are over, the caches their CLI can download again
 * (`SHARED_CACHE_DIRS`), without waiting for the session retention: the conversation next to them
 * stays resumable as long as before, and a resumed mission is linked to the shared caches on its
 * next turn. A running mission is never touched. A link costs nothing and stays; what goes is a
 * real folder a mission filled before the caches were shared, which is how an existing install
 * gets its disk back on the first pass.
 */
export function trimProviderCaches(
  lifetimeOf: (missionId: string) => ScratchMissionLifetime | null,
  now: number = Date.now(),
): CacheTrimOutcome {
  const out: CacheTrimOutcome = { missions: 0, bytes: 0 };
  for (const { root, pluginId } of missionRoots()) {
    const dirs = pluginId ? sharedCacheDirs(pluginId) : [];
    if (!dirs.length) continue;
    for (const missionId of listDir(root)) {
      const missionDir = join(root, missionId);
      try {
        const stat = lstatSync(missionDir);
        if (!stat.isDirectory()) continue;
        const life = lifetimeOf(missionId);
        if (life?.live) continue;
        if (!life && now - stat.mtimeMs < UNKNOWN_MISSION_CACHE_GRACE_MS) continue;
      } catch { continue; }
      let trimmed = false;
      for (const dir of dirs) {
        const at = inMission(missionDir, dir);
        try {
          if (isDirectoryLink(at) || !lstatSync(at).isDirectory()) continue;
        } catch { continue; }
        const bytes = treeBytes(at);
        try {
          rmSync(at, { recursive: true, force: true });
          out.bytes += bytes;
          trimmed = true;
        } catch (error) {
          console.warn(`[provider-scratch] could not trim ${at}: ${(error as Error).message}`);
        }
      }
      if (trimmed) out.missions += 1;
    }
  }
  return out;
}

/** The size of what is under `path`, links counted as themselves: a link to a shared folder is not this folder's. */
function treeBytes(path: string): number {
  let total = 0;
  const pending = [path];
  while (pending.length) {
    const current = pending.pop() as string;
    try {
      const stat = lstatSync(current);
      if (stat.isDirectory()) pending.push(...listDir(current).map((name) => join(current, name)));
      else if (stat.isFile()) total += stat.size;
    } catch { /* gone meanwhile */ }
  }
  return total;
}

/** Every folder that holds per-mission folders, with the plugin whose missions they are (`null`: a retired provider's). */
function missionRoots(): Array<{ root: string; pluginId: string | null }> {
  const roots = [
    ...Object.values(LEGACY_RUN_DIRS).map((name) => ({ root: join(TIMON_HOME, name), pluginId: pluginOfLegacyDir(name) })),
    ...RETIRED_RUN_DIRS.map((name) => ({ root: join(TIMON_HOME, name), pluginId: null })),
  ];
  const base = providerRunsDir();
  for (const plugin of listDir(base)) roots.push({ root: join(base, plugin), pluginId: plugin });
  return roots;
}

function listDir(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
