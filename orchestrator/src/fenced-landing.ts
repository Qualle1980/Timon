/**
 * The start of a fenced code/merge mission (P16 §2.5, P16d-5).
 *
 * A task that runs as a worker account never gets a worktree of the user's
 * repository: Timon writes a bundle of its base, the mission clones it inside
 * its slot, and hands its result back as `out\result.bundle` with
 * `timon task done --merged-sha` (a submission, `landing-pump.ts` lands it).
 *
 * Every mission works in a folder of its own, `<slot>\missions\<mission>\work`
 * with `in`, `repo` and `out` (`missionWorkFolder`): two missions that run one
 * after the other in the same slot never share, overwrite or delete each
 * other's clone or result (App-Test 8, 05/12/2026: one `<slot>\repo` for all,
 * and a brief that told the next worker to delete it).
 *
 * The slot is only known inside the fence's `wrap()`, at the launch itself:
 * the dispatcher decides the mission id, writes the base bundle into Timon's
 * own folder and leaves a pending start here; the slot hook (set on import)
 * copies the bundle into the mission's `work\in\` and opens the landing row
 * when the launch of that mission takes its slot. Every later launch of the
 * mission starts in its clone, `work\repo`, once it exists.
 *
 * Everything here hangs on `host.isolation.windows.enabled`: off, no start is
 * fenced, no row is opened and the hook answers nothing.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FILE_WRITE_RULE, WORKER_COMMAND_RULE } from './agent-roles.js';
import { config } from './config/load.js';
import { db, dbApi, generalStore, type TaskRow } from './db.js';
import { mainAgentName } from './main-agent.js';
import { WORK_CHANNELS as SHARED_WORK_CHANNELS } from './general-permission-ceiling.js';
import { getHost } from './host/index.js';
import { createBaseBundle, type BundleHead } from './host/windows-bundle.js';
import { setGeneralMissionHook, setSlotChoiceHook, setSlotLaunchHook, type SlotChoice, type SlotGitIdentity, type SlotLaunch } from './host/windows-slot-launch.js';
import { requiresClone } from './host/windows-slots.js';
import { TIMON_HOME } from './paths.js';
import { boundSlotsOfLiveMissions, landingsOfMissionPrefix, openLanding } from './task-landings.js';
import { WORKTREES_ROOT, type WorktreeInfo } from './worktree.js';

/** `host.isolation.windows.enabled`, read live. */
export function windowsFenceOn(): boolean {
  return config().host.isolation.windows.enabled === true;
}

/** Timon's own folder for the fence's git: base bundles, quarantine, staging repository. */
export function winfenceGitDir(): string {
  return join(TIMON_HOME, 'winfence');
}

/** Timon's own copy of a task's base bundle (`createBaseBundle` writes `base.bundle` there). */
export function baseBundleDir(taskId: string): string {
  return join(winfenceGitDir(), 'base', taskId);
}

/** Whether this task's next start runs as a worker account and so goes through a landing. */
export function fencedStartApplies(task: Pick<TaskRow, 'type'>): boolean {
  if (!windowsFenceOn() || !requiresClone(task.type)) return false;
  if (config().host.isolation.filesystem === 'off') return false;
  return getHost().fence?.mechanism === 'windows-account';
}

/** `review`: a fenced review, which reads the commit and hands nothing back (no landing row). */
type PendingStart = { taskId: string; baseBranch: string; baseSha: string; bundle: string; kind: 'work' | 'review' };

/**
 * Whether a review starts as a worker account and so needs the reviewed commit brought to it. Cycle
 * test 3c (04/12/2026): a fenced review was pointed at a worktree on the user's drive, which its
 * account cannot read, and asked for changes because "the commit is not in my slot".
 */
export function fencedReviewApplies(task: Pick<TaskRow, 'type'>): boolean {
  if (!windowsFenceOn() || task.type !== 'review') return false;
  if (config().host.isolation.filesystem === 'off') return false;
  return getHost().fence?.mechanism === 'windows-account';
}

/** A fenced review's own folder in its slot, never the slot's `repo` (a coder's clone may lie there). */
export function reviewFolder(slotRoot: string, missionId: string): string {
  return join(slotRoot, 'missions', missionId, 'review');
}

/**
 * A fenced code/merge mission's own folder in its slot: `in` (the base bundle), `repo` (its clone),
 * `out` (its result bundle). Not `missions\<id>\in` itself: that folder holds the copies a launch
 * makes (`prepareSlotLaunch`) and is swept at every launch in the slot (`clearSlotMirrors`).
 */
export function missionWorkFolder(slotRoot: string, missionId: string): string {
  return join(slotRoot, 'missions', missionId, 'work');
}

/**
 * Where the landing reads a mission's result. A mission that started before missions had folders
 * of their own (a result submitted across the update, not landed yet) wrote it to the slot's `out`.
 */
export function resultBundlePath(slotRoot: string, missionId: string): string {
  const work = missionWorkFolder(slotRoot, missionId);
  return existsSync(work) ? join(work, 'out', 'result.bundle') : join(slotRoot, 'out', 'result.bundle');
}

/** Starts the dispatcher prepared, by mission id, until their launch takes a slot. */
const pending = new Map<string, PendingStart>();

/**
 * The project repository's commit identity, by mission id, for every launch of the mission. The
 * outbox lets only commits authored and committed as that identity reach GitHub (`checkIdentity`
 * in `pr-open.ts`); a worker that committed as its slot (`timon-w3`) held the PR for good (plan
 * test run 07/12/2026). Lost with the daemon: a later turn then commits as the slot again.
 */
const identities = new Map<string, SlotGitIdentity>();

/** `user.name` and `user.email` as git resolves them in `repo`, as `pr-open.ts` compares them; null when one is missing. */
export async function projectGitIdentity(repo: string): Promise<SlotGitIdentity | null> {
  return gitConfigIdentity(['-C', repo, 'config']);
}

/** `user.name` and `user.email` of the daemon account's own global git configuration; null when one is missing. */
export async function daemonGitIdentity(): Promise<SlotGitIdentity | null> {
  return gitConfigIdentity(['config', '--global']);
}

async function gitConfigIdentity(prefix: readonly string[]): Promise<SlotGitIdentity | null> {
  const read = async (key: string): Promise<string> => {
    try {
      const r = await getHost().execAsync('git', [...prefix, '--get', key], { timeout: 30_000, windowsHide: true });
      return r.code === 0 ? r.stdout.trim() : '';
    } catch {
      return '';
    }
  };
  const name = await read('user.name');
  const email = await read('user.email');
  return name && email ? { name, email } : null;
}

/**
 * The daemon account's global identity, for the launches the project names none for: the
 * General's own (its slot is no fenced start, so it committed as `timon-wg`, PR #277 on
 * 07/12/2026), and a later turn of a worker after a daemon restart. The slot hook is synchronous,
 * so it is read ahead: primed when the dispatcher starts (`primeDaemonGitIdentity`), read again
 * after every launch for the next one. Never primed (tests, fence off): no git is run for it.
 */
let daemonIdentity: SlotGitIdentity | null = null;
let daemonIdentityPrimed = false;
let daemonIdentityReading: Promise<void> | null = null;

export function primeDaemonGitIdentity(read: () => Promise<SlotGitIdentity | null> = daemonGitIdentity): Promise<void> {
  daemonIdentityPrimed = true;
  daemonIdentityReading ??= read()
    .then((identity) => { daemonIdentity = identity; })
    .catch(() => { /* kept as it was: the next launch reads it again */ })
    .finally(() => { daemonIdentityReading = null; });
  return daemonIdentityReading;
}

/** Tests: forget the daemon identity read so far. */
export function resetDaemonGitIdentityForTest(): void {
  daemonIdentity = null;
  daemonIdentityPrimed = false;
}

async function rememberIdentity(missionId: string, repo: string): Promise<void> {
  const identity = await projectGitIdentity(repo);
  if (identity) identities.set(missionId, identity);
}

/** `carried`: the project's base riding along in the bundle, read-only (`createBaseBundle`). */
export type FencedStart = { missionId: string; baseSha: string; worktree: WorktreeInfo; carried: BundleHead | null };

/**
 * Writes the base bundle of `base` from `repo` into Timon's own folder and
 * leaves the start pending for the mission id it returns (to pass to the
 * spawn). The worktree it returns is an empty folder of Timon's: the daemon's
 * side of the launch works there, the mission itself in its slot.
 * `carryBase`: the project's base branch, put in the bundle too when `base` is
 * the task's own branch, so the worker can merge it after a conflict.
 */
export async function prepareFencedStart(task: Pick<TaskRow, 'id'>, repo: string, base: string, opts: { carryBase?: string | null } = {}): Promise<FencedStart> {
  const missionId = randomUUID();
  const { path: bundle, baseSha, carried } = await createBaseBundle({
    repo, baseRef: base, inDir: baseBundleDir(task.id), missionId, alsoRef: opts.carryBase ?? null,
  });
  const stage = join(WORKTREES_ROOT, `winfence-${task.id}`);
  mkdirSync(stage, { recursive: true });
  await rememberIdentity(missionId, repo);
  pending.set(missionId, { taskId: task.id, baseBranch: base, baseSha, bundle, kind: 'work' });
  return { missionId, baseSha, carried, worktree: { taskId: task.id, path: stage, branch: base, base, sourceRepo: repo } };
}

/**
 * The reviewed branch, with the project's base riding along, as one bundle pending for the
 * review's mission. `baseSha` is the branch head the bundle holds: the commit under review.
 */
export async function prepareFencedReview(task: Pick<TaskRow, 'id'>, repo: string, branch: string, base: string): Promise<FencedStart> {
  const missionId = randomUUID();
  const { path: bundle, baseSha, carried } = await createBaseBundle({
    repo, baseRef: branch, inDir: baseBundleDir(task.id), missionId, alsoRef: projectBaseOf(base),
  });
  const stage = join(WORKTREES_ROOT, `winfence-${task.id}`);
  mkdirSync(stage, { recursive: true });
  await rememberIdentity(missionId, repo);
  pending.set(missionId, { taskId: task.id, baseBranch: branch, baseSha, bundle, kind: 'review' });
  return { missionId, baseSha, carried, worktree: { taskId: task.id, path: stage, branch, base, sourceRepo: repo } };
}

const TASK_BRANCH = /^timon\/task\/(.+)$/;

/**
 * The project branch under `base`. A code task may be based on another task's
 * branch (`timon/task/<id>`, a fix of that branch): its project base is that
 * task's base, climbed until a branch that is no task's. The base itself when
 * it is none, or when the climb finds no task that names one.
 */
export function projectBaseOf(base: string): string {
  let current = base;
  const seen = new Set<string>();
  for (let match = TASK_BRANCH.exec(current); match && !seen.has(current); match = TASK_BRANCH.exec(current)) {
    seen.add(current);
    const next = dbApi.getTask(match[1]!)?.base_branch;
    if (!next) return current;
    current = next;
  }
  return current;
}

/** A spawn that failed before its launch: its pending start goes. */
export function forgetFencedStart(missionId: string): void {
  pending.delete(missionId);
  identities.delete(missionId);
}

/** The identity a launch of `missionId` commits as, when its project repository names one. */
function withIdentity(missionId: string, told: { cwd?: string }): { cwd?: string; gitIdentity?: SlotGitIdentity } {
  const gitIdentity = identities.get(missionId);
  return gitIdentity ? { ...told, gitIdentity } : told;
}

/** `<instance>-mission-<8 chars of the id>-<seq>.policy` (`missionScopeUnit`). */
const MISSION_UNIT = /-mission-([0-9a-f-]{8})-[0-9a-z]+\.policy$/i;

/**
 * The slot hook: binds a pending start to the slot its first launch got, and
 * names the clone as working folder for the later launches. Throws (the
 * launch is refused, the slot freed) when the base cannot reach the slot.
 */
export function fencedSlotLaunch(launch: SlotLaunch): { cwd?: string; gitIdentity?: SlotGitIdentity; fallbackGitIdentity?: SlotGitIdentity } {
  if (!windowsFenceOn()) return {};
  const told = fencedSlotPlace(launch);
  const fallback = daemonIdentity;
  if (daemonIdentityPrimed) void primeDaemonGitIdentity();
  return !told.gitIdentity && fallback ? { ...told, fallbackGitIdentity: fallback } : told;
}

/** Where a launch works and, when its project names one, the identity it commits as. */
function fencedSlotPlace(launch: SlotLaunch): { cwd?: string; gitIdentity?: SlotGitIdentity } {
  const unit = MISSION_UNIT.exec(basename(launch.policyFile));
  if (!unit) return {};
  const prefix = unit[1]!.toLowerCase();
  const waiting = [...pending].filter(([id]) => id.toLowerCase().startsWith(prefix));
  if (waiting.length > 1) throw new Error(`two fenced starts share the mission prefix ${prefix}; the launch is refused, retry it`);
  if (waiting.length === 1) {
    const [missionId, start] = waiting[0]!;
    if (start.kind === 'review') {
      const dir = reviewFolder(launch.root, missionId);
      mkdirSync(dir, { recursive: true });
      copyFileSync(start.bundle, join(dir, 'base.bundle'));
      pending.delete(missionId);
      return withIdentity(missionId, { cwd: dir });
    }
    const work = missionWorkFolder(launch.root, missionId);
    const inDir = join(work, 'in');
    mkdirSync(inDir, { recursive: true });
    mkdirSync(join(work, 'out'), { recursive: true });
    copyFileSync(start.bundle, join(inDir, 'base.bundle'));
    if (!openLanding({ task_id: start.taskId, mission_id: missionId, slot: launch.slot, base_branch: start.baseBranch, base_sha: start.baseSha })) {
      pending.delete(missionId);
      throw new Error(`task ${start.taskId} holds a submitted result that has not landed yet: a new mission would erase it; the launch is refused`);
    }
    pending.delete(missionId);
    // First launch: the mission's own folder, where it clones `repo`.
    return withIdentity(missionId, { cwd: work });
  }
  const rows = landingsOfMissionPrefix(prefix);
  if (rows.length !== 1) return laterReviewLaunch(launch.root, prefix);
  if (rows[0]!.slot !== launch.slot) {
    console.warn(`[fenced-landing] mission ${rows[0]!.mission_id.slice(0, 8)} cloned in ${rows[0]!.slot} but this launch got ${launch.slot}: it starts in the slot root`);
    return withIdentity(rows[0]!.mission_id, {});
  }
  const own = rows[0]!.mission_id;
  const work = missionWorkFolder(launch.root, own);
  const clone = join(work, 'repo');
  if (existsSync(clone)) return withIdentity(own, { cwd: clone });
  return withIdentity(own, existsSync(work) ? { cwd: work } : {});
}

/**
 * A later turn of a fenced review: it starts where its first turn cloned, in this slot. Another
 * slot holds no folder of it, and the turn starts in the slot root as before.
 */
function laterReviewLaunch(slotRoot: string, prefix: string): { cwd?: string } {
  const missions = join(slotRoot, 'missions');
  if (!existsSync(missions)) return {};
  const own = readdirSync(missions).filter((name) => name.toLowerCase().startsWith(prefix));
  if (own.length !== 1) return {};
  const dir = reviewFolder(slotRoot, own[0]!);
  if (!existsSync(dir)) return {};
  const clone = join(dir, 'repo');
  return { cwd: existsSync(clone) ? clone : dir };
}

setSlotLaunchHook(fencedSlotLaunch);

/**
 * The slot choice hook: a mission with a landing row keeps its slot (its
 * clone is there); a new fenced start avoids slots bound to another live
 * mission, so that mission finds its slot free at its next turn.
 */
export function fencedSlotChoice(policyFile: string): SlotChoice {
  if (!windowsFenceOn()) return {};
  const unit = MISSION_UNIT.exec(basename(policyFile));
  if (!unit) return {};
  const prefix = unit[1]!.toLowerCase();
  const rows = landingsOfMissionPrefix(prefix);
  if (rows.length === 1 && rows[0]!.result_sha === null) return { only: rows[0]!.slot };
  const waiting = [...pending].filter(([id]) => id.toLowerCase().startsWith(prefix));
  // A review works in a folder of its own: another mission's clone in the slot is no obstacle.
  if (waiting.length > 0 && waiting.every(([, start]) => start.kind === 'review')) return {};
  if (waiting.length > 0) {
    return { avoid: boundSlotsOfLiveMissions() };
  }
  return {};
}

setSlotChoiceHook(fencedSlotChoice);

/**
 * The General hook: which launches are the General's, so that with `host.isolation.windows.generalSlot`
 * they run in its own slot and account and no other mission does. A full id is asked as it is; the
 * eight characters of a request file match the General's missions that start with them (the fence checks
 * the full id again when it binds the launch).
 */
export function fencedGeneralMission(missionIdOrPrefix: string): boolean {
  if (!windowsFenceOn()) return false;
  return generalStore.isGeneralMission(missionIdOrPrefix)
    || (missionIdOrPrefix.length <= 8 && generalStore.isGeneralMissionPrefix(missionIdOrPrefix))
    || mainAgentConversation(missionIdOrPrefix);
}

/**
 * Channels that start work on someone's behalf rather than a conversation with the user: a task the
 * dispatcher hands out, a sub-agent, a routine, a workflow node, a wake, the librarian, a fork, and the
 * daemon's own placeholder rows (`system`). Their missions run in the worker slots even when the main
 * agent runs them.
 */
// One list, shared with the permission ceiling (`general-permission-ceiling.ts`).
const WORK_CHANNELS = SHARED_WORK_CHANNELS;

const MAIN_CONVERSATION_SQL = `
  SELECT 1 FROM missions
  WHERE lower(substr(id, 1, length(@key))) = @key
    AND lower(agent_name) = lower(@agent)
    AND parent_mission_id IS NULL AND task_id IS NULL AND routine_id IS NULL AND workflow_run_id IS NULL
    AND (source_channel IS NULL OR source_channel NOT IN (${WORK_CHANNELS.map((c) => `'${c}'`).join(', ')}))
  LIMIT 1`;

/**
 * The main agent IS the General when the General has a slot of its own: a conversation the user holds
 * with it (no parent, task, routine or workflow, and not started by a work channel) runs in the
 * General's slot. Its delegated work does not: that stays in the worker slots like everyone else's.
 * A start the dispatcher prepared (`pending`) is a task's, whatever its row says yet.
 */
export function mainAgentConversation(missionIdOrPrefix: string): boolean {
  if (!missionIdOrPrefix) return false;
  const key = missionIdOrPrefix.toLowerCase();
  if ([...pending.keys()].some((id) => id.toLowerCase().startsWith(key))) return false;
  const agent = mainAgentName();
  if (!agent) return false;
  return db.prepare(MAIN_CONVERSATION_SQL).get({ key, agent }) !== undefined;
}

setGeneralMissionHook(fencedGeneralMission);

/**
 * How the worker reaches a ref carried in its bundle once it cloned it: a
 * clone maps the bundle's branches to `origin/<name>` and leaves every other
 * ref out, which then has to be fetched from the bundle by its full name.
 */
export function carriedRefAfterClone(ref: string): { name: string; fetch: string | null } {
  const head = /^refs\/heads\/(.+)$/.exec(ref);
  if (head) return { name: `origin/${head[1]}`, fetch: null };
  return { name: 'FETCH_HEAD', fetch: `git fetch ..\\in\\base.bundle ${ref}` };
}

/** What a fenced mission's brief says instead of the worktree directive. */
export function fencedDirective(branch: string, baseSha: string, carried: BundleHead | null = null): string {
  const own = branch.startsWith('timon/task/');
  const base = carried ? carriedRefAfterClone(carried.ref) : null;
  // Live test F8 (04/12/2026): a worker asked to fix a conflict with main found no
  // main in its copy. The base rides along read-only; only a merge keeps the
  // branch's start in the result, which the landing requires.
  const baseLine = carried && base
    ? `   The bundle also holds the project's base as it is now, read-only: \`${base.name}\` (${carried.sha}, \`${carried.ref}\`)`
      + `${base.fetch ? `, after \`${base.fetch}\` in \`repo\`` : ''}. When your task needs the base's newest state `
      + `(to bring your branch up to date, to resolve a conflict with it), merge it into your branch: \`git merge ${base.name}\`, `
      + 'resolve, commit. Do not rebase or reset: Timon only takes a result that still contains your branch\'s start, and only your branch.\n'
    : '';
  return '\n\n## Worker slot: base bundle in, result bundle out\n\n'
    + 'You run as a separate Windows worker account in your own slot folder; the user\'s repository is out of reach, and there is no remote.\n'
    // A6 (App-Test 8, 05/12/2026): one `repo` per slot, and a brief that told the next
    // worker to delete it. Each mission has a folder of its own now: nothing to delete.
    + '1. You start in this mission\'s own folder: `in` holds the base, `out` takes your result. '
    + 'If a `repo` folder is already here, it is this mission\'s from an earlier turn: work in it. '
    + `Otherwise run \`git clone --branch ${branch} in\\base.bundle repo\` and work in \`repo\`. Later turns start in \`repo\`. `
    + 'Remove no folder, here or elsewhere in the slot: what you did not create belongs to other work.\n'
    + `2. Commit your work in \`repo\` on ${own ? `your task branch ${branch}` : branch} (it was ${baseSha} when this task started). Stay on it: do not switch to, merge into or create another branch, and do not push.\n`
    + baseLine
    // B7 (05/12/2026): there is no `timon` CLI in the slot (exit 127); every worker
    // fell back on the MCP tool, and the one close without a sha skipped the landing.
    + '3. Deliver from `repo`: `git bundle create ..\\out\\result.bundle HEAD`, then close with the MCP tool '
    + '`kanban_mark_as_done` and all three of `comment`, `summary` and `merged_sha` (the FULL sha `git rev-parse HEAD` prints). '
    + 'There is no `timon` command in the slot. A close without `merged_sha` is refused: the sha is how your result is handed in.\n'
    + (own
      ? `Timon imports the bundle onto ${branch} and closes the task itself; a review follows, and only the General integrates the branch into its base.\n`
      : `Timon imports the bundle, lands it on ${branch} and closes the task itself; until then it stays in progress.\n`)
    // Fable analysis 09/12/2026: heredoc and script writes are outside the envelope, so
    // each one became a permission request to the General.
    + `4. ${FILE_WRITE_RULE}\n`
    + `5. ${WORKER_COMMAND_RULE}\n`;
}

/**
 * What a fenced review's brief says instead of the worktree directive: clone the bundle in its own
 * folder, check the head is the commit under review, read the change against the base, and hand
 * back nothing but the verdict.
 */
export function fencedReviewDirective(branch: string, sha: string, carried: BundleHead | null = null): string {
  const head = carried ? /^refs\/heads\/(.+)$/.exec(carried.ref) : null;
  // The bundle lies next to `repo` here, not in the slot's `in` folder.
  const base = !carried ? null : head
    ? { name: `origin/${head[1]}`, fetch: null }
    : { name: 'FETCH_HEAD', fetch: `git fetch ..\\base.bundle ${carried.ref}` };
  return '\n\n## Worker slot: the commit under review\n\n'
    + 'You run as a separate Windows worker account. The user\'s repository and its worktrees are out of reach: ignore any path on another drive.\n'
    + `1. You start in your own review folder. Run \`git clone --branch ${branch} base.bundle repo\` and work in \`repo\` (later turns start there).\n`
    + `2. The commit you judge is ${sha}. Check that \`git rev-parse HEAD\` in \`repo\` says so; if it does not, close with \`verdict: cannot_review\` and say what you found.\n`
    + (base
      ? `3. The project's base is \`${base.name}\`${base.fetch ? ` after \`${base.fetch}\` in \`repo\`` : ''}: read the change with \`git diff ${base.name}...HEAD\`.\n`
      : '3. Read the change with `git log` and `git show` on the branch.\n')
    + `4. Run the checks the task names, in \`repo\`. Change nothing, commit nothing, deliver nothing but your verdict. ${WORKER_COMMAND_RULE}\n`
    // Fable analysis 09/12/2026: a reviewer followed the `--comment-file` hint, wrote its
    // verdict with a heredoc and had to ask the General for it.
    + `5. ${FILE_WRITE_RULE} Put the review verdict directly into the done comment: close with the MCP tool \`kanban_mark_as_done\`, the whole verdict in its \`comment\` field. `
    + 'There is no `timon` command here: ignore any `timon task done`, `--comment-file` or `--comment-stdin` hint, and write no file for the verdict.\n';
}
