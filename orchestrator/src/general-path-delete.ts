/**
 * The person's yes before the General deletes a folder or a file (`path_delete`).
 *
 * Claude Code's own guard refuses `Remove-Item` on system paths and that stays as it is: the
 * General does not get around it. It asks Timon instead. The call opens an approval card only a
 * person can answer (`PERSON_ONLY_TOOLS`, never a remembered rule) and returns at once
 * (`waiting_for_person`). On Allow the daemon checks everything again, moves exactly the paths
 * the card showed into the trash (never a final delete: `host/recycle-bin.ts`, through the one
 * door of `trash-guard.ts`), checks that they are gone, and wakes the General with the result per
 * path. A second call with the same paths while the card is open opens no second card.
 */
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { dbApi } from './db.js';
import { TIMON_HOME } from './paths.js';
import { listPending, requestPermission, type PermissionDecision } from './permissions.js';
import { loadConfig, missionNeedsWorkdayWait } from './agent.js';
import { settingStr } from './settings.js';
import { messageDateTime } from './message-dates.js';
import { WAKE_SENDER } from './user-origin.js';
import { moveToTrash, trashPreflight, type TrashFn, type TrashItem, type TrashOutcome } from './host/recycle-bin.js';
import { moveToTrashChecked, trashPreflightChecked } from './trash-guard.js';
import { slotCacheRuntimeNames } from './backends/package-cache-env.js';
import {
  OWN_CACHE_EXTRA_RUNTIME_NAMES, OWN_SCRATCH_NAMES,
  changedSince, compareKey, inspectPath, nodeDisk, parseProtectedPaths, pathApiFor,
  type DiskApi, type PathSnapshot, type ProtectionContext,
} from './path-delete-rules.js';

/** The tool name the card carries: person-only whatever its input (`PERSON_ONLY_TOOLS`). */
export const PATH_DELETE_TOOL = 'mcp__timon__path_delete';
/** The word the General's wake-up about a deletion answer opens with. */
export const PATH_DELETE_WAKE_WORD = 'DELETE-ANSWER';

export type PathDeleteRequest =
  | { status: 'waiting_for_person'; request_id: string; reused: boolean }
  | { status: 'refused'; refused: { path: string; reason: string }[] };

/** What the card shows of one path (never the file identity). */
export type PathDeleteCardItem = Omit<PathSnapshot, 'identity' | 'longestPath'>;

export type PathDeleteDeps = {
  /** `asking`: whose own work folder gets the scratch exception (`path-delete-rules.ts`). */
  context: (asking?: ProtectionAsking, ownProject?: string) => ProtectionContext;
  disk: DiskApi;
  trash: TrashFn;
  preflight: (items: TrashItem[]) => Promise<TrashOutcome[]>;
};

function bestRealpath(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

/** A scratch folder that exists as a real folder, not a link, and resolves to itself. */
function isRealFolder(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const real = bestRealpath(path);
    return real !== null && compareKey(real, process.platform) === compareKey(path, process.platform);
  } catch { return false; }
}

/**
 * Who gets the scratch exception in `ownWorkDirs`.
 * - `{ missionId }`: the asking General mission (its cwd), as before.
 * - `{ ownWorkDir }`: a configured work folder when no mission asks (the evening list): same
 *   scratch rules, never a wider exception. Running missions still fill `workDirs`.
 */
export type ProtectionAsking = { missionId: string } | { ownWorkDir: string };

/**
 * Everything the rules compare against, read when it is needed. `asking`: the mission that asks,
 * or a work folder when the evening run lists with no mission. That folder is not in `workDirs`
 * (every other running mission's is) but in `ownWorkDirs`, where only what lies below its scratch
 * folders may go. A second running mission in the very same folder still protects all of it.
 */
export function buildProtectionContext(asking?: ProtectionAsking, ownProject?: string): ProtectionContext {
  const platform = process.platform;
  const withReal = (paths: string[]): string[] => {
    const out = new Set<string>();
    for (const p of paths) {
      if (!p) continue;
      out.add(p);
      const real = bestRealpath(p);
      if (real) out.add(real);
    }
    return [...out];
  };
  const projectRoots: string[] = [];
  const ownProjectRow = ownProject ? dbApi.getProjectRow(ownProject) : undefined;
  for (const row of dbApi.listProjectRows()) if (row.cwd && row.slug !== ownProject) projectRoots.push(row.cwd);
  const workDirs: string[] = [];
  const ownDirs: string[] = [];
  const askingMissionId = asking && 'missionId' in asking ? asking.missionId : undefined;
  // The evening (no mission asks): the General's chat at rest between two messages is still `running`,
  // yet nothing works in its folder. Read as the step `missions` reads it, or that chat keeps every entry.
  const evening = !!asking && 'ownWorkDir' in asking;
  for (const m of dbApi.listRunningMissions()) {
    if (evening && !missionNeedsWorkdayWait(m.id)) continue;
    let dir: string | undefined;
    if (m.cwd_override) dir = m.cwd_override;
    else { try { dir = loadConfig(m.agent_name).cwd; } catch { /* the agent is gone: nothing to protect */ } }
    if (!dir) continue;
    (askingMissionId && m.id === askingMissionId ? ownDirs : workDirs).push(dir);
  }
  if (asking && 'ownWorkDir' in asking && asking.ownWorkDir) ownDirs.push(asking.ownWorkDir);
  const ownWorkDirs = withReal(ownDirs);
  const api = pathApiFor(platform);
  // The folders Timon itself creates in a work folder's cache come from the code that creates them.
  const runtimeNames = [...slotCacheRuntimeNames(), ...OWN_CACHE_EXTRA_RUNTIME_NAMES];
  const ownScratchDirs: string[] = [];
  const runtimeDirs: string[] = [];
  for (const dir of ownWorkDirs) {
    for (const name of OWN_SCRATCH_NAMES) {
      const scratch = api.join(dir, name);
      if (isRealFolder(scratch)) ownScratchDirs.push(scratch);
    }
    for (const name of runtimeNames) runtimeDirs.push(api.join(dir, 'cache', name));
  }
  return {
    platform,
    env: process.env,
    home: homedir(),
    timonHome: TIMON_HOME,
    installDirs: withReal([fileURLToPath(new URL('../../', import.meta.url)), dirname(process.execPath), process.cwd()]),
    projectRoots: withReal(projectRoots),
    ...(ownProjectRow?.cwd ? { ownRepo: ownProjectRow.cwd } : {}),
    workDirs: withReal(workDirs),
    ownWorkDirs,
    ownScratchDirs,
    runtimeDirs: withReal(runtimeDirs),
    configured: withReal(parseProtectedPaths(settingStr('TIMON_PROTECTED_PATHS'))),
  };
}

let testDeps: Partial<PathDeleteDeps> = {};
/** Tests only: what the route uses in place of the machine's disk, trash and rules. */
export function setPathDeleteDepsForTest(deps: Partial<PathDeleteDeps>): void {
  testDeps = deps;
}

/** The machine's own disk, trash and rules, with the tests' replacements: the evening adviser moves its leftovers the same way. */
export const defaultDeps = (): PathDeleteDeps => ({
  context: buildProtectionContext,
  disk: nodeDisk,
  trash: (items) => moveToTrash(items),
  preflight: (items) => trashPreflight(items),
  ...testDeps,
});

export const toTrashItem = (s: PathSnapshot): TrashItem => ({ path: s.path, kind: s.kind, bytes: s.bytes, longestPath: s.longestPath });

/** One key for a set of requested paths, whatever their order or letter case. */
export function requestKey(paths: string[], platform: NodeJS.Platform = process.platform): string {
  const api = pathApiFor(platform);
  const keys = [...new Set(paths.map((p) => compareKey(api.resolve(p), platform)))].sort();
  return createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 24);
}

export function openDeletionCard(missionId: string, key: string, tool = PATH_DELETE_TOOL): string | null {
  for (const p of listPending(missionId)) {
    if (p.tool_name !== tool) continue;
    const input = p.input as { key?: unknown } | null;
    if (input && input.key === key) return p.id;
  }
  return null;
}

/**
 * What happened to one path after the person answered. `lost`: it is gone, or gone in part,
 * without the trash confirming the move (`trash-guard.ts`). `noBin`: nothing was moved because
 * the trash of its whole drive cannot be relied on.
 */
export type PathResult = { path: string; outcome: 'trashed' | 'failed' | 'refused' | 'changed' | 'lost'; detail?: string; noBin?: true };

export function tellGeneral(general: { agent: string; missionId: string }, title: string, body: string, wakeWord = PATH_DELETE_WAKE_WORD): void {
  dbApi.enqueueMessage({
    id: randomUUID(),
    fromMission: general.missionId,
    fromAgent: WAKE_SENDER,
    toAgent: general.agent,
    toMission: general.missionId,
    kind: 'notification',
    payload: JSON.stringify({ kind: 'wake_recap', title: `${wakeWord}: ${title}`, body, task_id: null }),
  });
}

/** What the General reads once the person answered. */
export function answerMessage(
  decision: PermissionDecision,
  results: PathResult[],
  answeredAt: number = Date.now(),
  newCard = false,
): { title: string; body: string } {
  const when = messageDateTime(answeredAt);
  if (decision.behavior === 'deny') {
    return {
      title: 'the person declined the deletion',
      body: `${PATH_DELETE_WAKE_WORD} The person declined deleting these paths at ${when}: nothing was deleted. `
        + `Their reason: ${decision.message || 'none given'}. Do not try another way to delete them.`,
    };
  }
  const lines = results.map((r) => {
    const word = r.outcome === 'trashed' ? 'moved to the Recycle Bin (checked: gone)'
      : r.outcome === 'lost' ? `GONE WITHOUT A RECORD IN THE RECYCLE BIN: ${r.detail}`
      : r.outcome === 'changed' ? `NOT deleted, it changed since the card: ${r.detail}`
      : r.outcome === 'refused' ? `NOT deleted, refused: ${r.detail}`
      : `NOT deleted: ${r.detail}`;
    return `- ${r.path}: ${word}`;
  });
  const done = results.filter((r) => r.outcome === 'trashed').length;
  const lost = results.filter((r) => r.outcome === 'lost').length;
  return {
    title: lost > 0 ? `${lost} of ${results.length} paths vanished without a record in the Recycle Bin`
      : done === results.length ? 'the paths were moved to the Recycle Bin' : `${done} of ${results.length} paths moved to the Recycle Bin`,
    body: `${PATH_DELETE_WAKE_WORD} The person allowed it at ${when}.\n${lines.join('\n')}\n`
      // The promise "nothing for good" is only made when every path is accounted for.
      + (lost > 0
        ? 'What is marked GONE may be deleted for good: the Recycle Bin holds no record of it. Timon moves nothing more on that drive until it is restarted, and the person got an alert. Tell the person now, with these paths, and do not try to delete anything else there. '
        : 'Nothing was deleted for good: what moved can be restored from the Recycle Bin. ')
      + (newCard ? 'For the paths that changed, a new card is open for the person: do not call path_delete for them again. ' : '')
      + (lost > 0 ? 'Then go on with the job.' : 'Report it to the person in one line and go on with the job.'),
  };
}

export function auditDeletion(action: string, target: string): void {
  try { dbApi.insertAuditLog({ actor: 'daemon', action, target: target.slice(0, 500) }); } catch (err) {
    console.error(`[path-delete] audit failed: ${(err as Error).message}`);
  }
}

/** Carries out what the card showed, after the person's yes. Every path is looked at again first. */
export async function carryOut(snapshots: PathSnapshot[], deps: PathDeleteDeps, asking: ProtectionAsking, stopped?: () => boolean): Promise<{ results: PathResult[]; changed: string[] }> {
  const results: PathResult[] = [];
  const changed: string[] = [];
  const ready: PathSnapshot[] = [];
  const ctx = deps.context(asking);
  for (const before of snapshots) {
    if (stopped?.()) return { results, changed };
    const now = inspectPath(before.path, ctx, deps.disk);
    if (!now.ok) { results.push({ path: before.path, outcome: 'refused', detail: now.reason }); continue; }
    const diff = changedSince(before, now.snapshot);
    if (diff) { results.push({ path: before.path, outcome: 'changed', detail: diff }); changed.push(before.path); continue; }
    ready.push(now.snapshot);
  }
  // The tool's word is not enough: the one door to the trash reads the disk afterwards, stops
  // the drive when something vanished without a record and tells the person (`trash-guard.ts`).
  if (ready.length > 0 && !stopped?.()) results.push(...await moveToTrashChecked(ready, deps, ctx.platform));
  return { results, changed };
}

/**
 * Puts the General's deletion in front of the person. Every dependency is injected for the
 * tests; the route passes none.
 */
export async function requestPathDelete(
  general: { agent: string; missionId: string },
  paths: string[],
  reason: string,
  injected: Partial<PathDeleteDeps> = {},
): Promise<PathDeleteRequest> {
  const deps: PathDeleteDeps = { ...defaultDeps(), ...injected };
  const ctx = deps.context(general);
  const key = requestKey(paths, ctx.platform);
  const open = openDeletionCard(general.missionId, key);
  if (open) return { status: 'waiting_for_person', request_id: open, reused: true };

  const refused: { path: string; reason: string }[] = [];
  const snapshots: PathSnapshot[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const r = inspectPath(raw, ctx, deps.disk);
    if (!r.ok) { refused.push({ path: raw, reason: r.reason }); continue; }
    if (seen.has(compareKey(r.snapshot.path, ctx.platform))) continue;
    seen.add(compareKey(r.snapshot.path, ctx.platform));
    snapshots.push(r.snapshot);
  }
  if (refused.length === 0) {
    // The trash itself must be able to take them: on Windows the shell would delete for good
    // what the Recycle Bin cannot hold, and everything on a drive where the account has no bin.
    const asked = await trashPreflightChecked(snapshots.map(toTrashItem), deps.preflight, ctx.platform);
    for (const a of asked) if (!a.ok) refused.push({ path: a.path, reason: a.error ?? 'the trash cannot take it' });
  }
  if (refused.length > 0) return { status: 'refused', refused };

  // The preflight awaited: a second call may have opened the card meanwhile.
  const raced = openDeletionCard(general.missionId, key);
  if (raced) return { status: 'waiting_for_person', request_id: raced, reused: true };

  const cardItems: PathDeleteCardItem[] = snapshots.map(({ identity: _identity, longestPath: _longest, ...rest }) => rest);
  const decision = requestPermission({
    mission_id: general.missionId,
    agent: general.agent,
    tool_name: PATH_DELETE_TOOL,
    input: { reason: reason.trim().slice(0, 300), key, trash: true, items: cardItems },
    tool_use_id: `path-delete-${randomUUID()}`,
  });
  void decision.then(async (answer) => {
    const target = snapshots.map((s) => s.path).join(' | ');
    let results: PathResult[] = [];
    let newCard = false;
    if (answer.behavior === 'allow') {
      try {
        const done = await carryOut(snapshots, deps, general);
        results = done.results;
        if (done.changed.length > 0) {
          // What changed after the card needs its own card, with what is there now.
          const again = await requestPathDelete(general, done.changed, reason, injected);
          newCard = again.status === 'waiting_for_person';
          if (again.status === 'refused') {
            for (const r of results) {
              const why = again.refused.find((x) => x.path === r.path);
              if (why && r.outcome === 'changed') r.detail = `${r.detail}; and now refused: ${why.reason}`;
            }
          }
        }
      } catch (err) {
        console.error(`[path-delete] after the person's yes: ${(err as Error).message}`);
        results = snapshots.map((s) => ({ path: s.path, outcome: 'failed' as const, detail: 'it stopped with an unexpected error (see the daemon log)' }));
      }
      for (const r of results) auditDeletion(`path_delete.${r.outcome}`, r.path);
    } else {
      auditDeletion('path_delete.declined', target);
    }
    const { title, body } = answerMessage(answer, results, Date.now(), newCard);
    tellGeneral(general, title, body);
  });
  const id = openDeletionCard(general.missionId, key);
  return { status: 'waiting_for_person', request_id: id ?? 'pending', reused: false };
}
