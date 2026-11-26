/**
 * Post-merge deploy hook: when a `merge` task goes DONE, optionally deploy what
 * the merge touched, to close the "code merged on main ≠ code deployed" gap.
 *
 * Safety policy (P24.3):
 *  - Off by default (`TIMON_DEPLOY_HOOK_ENABLED`). A merge DONE never starts a
 *    Docker rebuild on its own.
 *  - When switched on, a person must approve the rebuild through the existing
 *    permission card (`requestPermission`). An agent token can neither enable
 *    the setting nor approve the card.
 *  - `orchestrator/` → NEVER automatic. A restart of the orchestrator kills
 *    every living mission. The user is NOTIFIED with the exact command.
 *
 * Trigger: bus `mission_complete` (completed), same hook point as
 * doc-task. To register AFTER the dispatcher (which sets status=DONE).
 */
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync,
  rmSync, statSync, unlinkSync, writeFileSync, type BigIntStats, type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { redactUrlCredentials } from './git-remote-url.js';
import { redactText } from './secrets/redact.js';
import { createHash, randomUUID } from 'node:crypto';

/** docker binary resolved as an absolute path (systemd --user services have a
 *  restricted PATH; we do not depend on PATH resolution). Fallback 'docker'. */
const DOCKER_BIN =
  ['/usr/bin/docker', '/usr/local/bin/docker', '/snap/bin/docker'].find((p) => existsSync(p)) ?? 'docker';
import type { BusEvent } from './bus.js';
import { bus } from './bus.js';
import { dbApi, type TaskRow } from './db.js';
import { loadConfig } from './agent.js';
import { getHost } from './host/index.js';
import { notifyUser } from './notify.js';
import { daemonMessage } from './daemon-message.js';
import { restartStatus } from './onboarding-restart.js';
import { settingBool } from './settings.js';
import { requestPermission } from './permissions.js';

/** top-level folder of the repo → docker compose service to rebuild (gated). */
const DOCKER_DIRS: Record<string, string> = {
  app: 'app',
  channels: 'channels',
  remote: 'remote',
};
/** Top-level folders whose change needs a daemon restart, REPORTED (never automatic). */
const NOTIFY_ONLY_DIRS = new Set(['orchestrator']);

/**
 * The restart line of THIS machine's daemon: the unit, label or task it really
 * runs under (a package's own unit on Linux, launchd, the scheduled task), not
 * the source checkout's systemd unit, which does nothing on any other install.
 */
function restartLine(): string {
  return restartStatus().command ?? 'quit and reopen Timon';
}

/** Builds in progress, key `${repoDir}::${service}` — avoids two concurrent `docker compose
 *  up --build` of the same service (a build already includes the HEAD on disk,
 *  so the build in progress covers the merges that arrived in the meantime). */
const inFlight = new Set<string>();

/** Merge missions already handled — `mission_complete` can be re-emitted for
 *  the same missionId (several finishMission paths, reaper). We deploy
 *  only once per mission. */
const handled = new Set<string>();

/** Files modified by a commit (merge or normal). `<sha>^..<sha>` gives the
 *  first-parent diff (= what the merge brought); fallback `git show` if the
 *  commit has no usable parent. */
function gitChangedFiles(dir: string, sha: string): Promise<string[]> {
  const parse = (out: string) => out.split('\n').map((s) => s.trim()).filter(Boolean);
  const host = getHost();
  const opts = { maxBuffer: 8 * 1024 * 1024 };
  return host.execAsync('git', ['-C', dir, 'diff', '--name-only', `${sha}^`, sha], opts)
    .then((r) => (r.code === 0
      ? parse(r.stdout)
      : host.execAsync('git', ['-C', dir, 'show', '--name-only', '--format=', sha], opts)
        .then((r2) => (r2.code === 0 ? parse(r2.stdout) : []))))
    .catch(() => []);
}

/**
 * Whether the live checkout is still the approved merge: HEAD is that commit,
 * no tracked file differs and no untracked file lies beside it. The build
 * itself comes from the snapshot (`snapshotFiles`), not from this checkout:
 * this check only keeps an approval from deploying a merge the checkout has
 * since moved past (a newer merge, local edits). Anything unreadable is no match.
 */
export async function checkoutIsAt(repoDir: string, sha: string): Promise<boolean> {
  if (!existsSync(repoDir)) return false;
  const host = getHost();
  const want = sha.trim().toLowerCase();
  // One after the other, HEAD read again last: a merge landing between two
  // reads cannot pair the approved commit with a newer, clean tree.
  const headIsWanted = async (): Promise<boolean> => {
    const head = await host.execAsync('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD^{commit}'], {});
    return head.code === 0 && head.stdout.trim().toLowerCase() === want;
  };
  try {
    if (!(await headIsWanted())) return false;
    const status = await host.execAsync('git', ['-C', repoDir, 'status', '--porcelain', '--untracked-files=normal'], {});
    if (status.code !== 0 || status.stdout.trim() !== '') return false;
    return await headIsWanted();
  } catch {
    return false;
  }
}

/** The names Compose looks for, in its own order of preference. */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

/** The compose file Compose itself would pick in `dir`, or null (a link counts as present, so it is judged, not skipped). */
export function composeFile(dir: string): string | null {
  return COMPOSE_FILES.map((f) => join(dir, f)).find((f) => lstatOrNull(f) !== null) ?? null;
}

/**
 * `docker compose` on a snapshot: its compose file named (the one Compose
 * would pick, so no `docker-compose.override.yml` joins in unasked), the live
 * project's name (the rebuild replaces the running containers instead of
 * starting a second project) and the snapshot as project folder.
 */
export function composeArgs(dir: string, project: string, ...rest: string[]): string[] {
  return ['compose', '-f', composeFile(dir) ?? join(dir, 'docker-compose.yml'), '-p', project, '--project-directory', dir, ...rest];
}

/**
 * What an approved rebuild builds from (P24.3): the merge commit's files in a
 * folder of their own, and the digest of the Compose model resolved there.
 */
export type DeploySnapshot = {
  /** The commit's files plus the live `.env` of the moment the card was made. */
  dir: string;
  /** Compose project name of the live checkout. */
  project: string;
  /** Digest of `docker compose config` on `dir` for the services rebuilt. */
  inputs: string;
  /** Removes the snapshot folder. */
  dispose: () => void;
  /** The services the model was resolved for. */
  services?: readonly string[];
};

const SHA_RE = /^[0-9a-f]{7,64}$/i;

function lstatOrNull(p: string): Stats | null {
  try { return lstatSync(p); } catch { return null; }
}

/**
 * The content of `p` if it is a regular file, read through one handle opened
 * once: the handle must be the very file lstat saw (same device and inode),
 * so a swap for a link between the check and the open reads nothing.
 * Undefined when there is no file, null when it is refused.
 */
export function readRegularFile(p: string, hooks: { afterLstat?: () => void } = {}): Buffer | null | undefined {
  let seen: BigIntStats;
  try { seen = lstatSync(p, { bigint: true }); } catch { return undefined; }
  if (!seen.isFile()) return null;
  hooks.afterLstat?.();
  let fd: number;
  // O_NONBLOCK: a FIFO swapped in after the lstat opens at once instead of
  // blocking the daemon until a writer appears; fstat then refuses it.
  // O_NOFOLLOW: a link swapped in is not followed. Windows defines neither
  // and has no FIFOs; the fstat identity check covers the link swap there.
  try { fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * The approved commit's files in a new folder (`base/tree`), read from git's
 * objects through a private index: the live checkout and its index are not
 * touched. Nothing edited, untracked or ignored in the checkout is copied, so
 * a file git ignores (e.g. `app/public/*.glb`) no longer goes into the image:
 * only what the merge committed does. The one exception is the root `.env`,
 * copied at this moment because Compose's settings are never committed.
 *
 * Symlinks in the repo block the rebuild: a merge committing any symbolic
 * link (mode 120000), wherever it points, gives no snapshot, checked before a
 * file is written. The written folder is then scanned: a link, junction or
 * other entry that is not where it lies refuses it too. A string says why
 * there is no snapshot.
 */
export async function snapshotFiles(repoDir: string, sha: string): Promise<{ base: string; tree: string } | string> {
  const broken = `git could not produce merge ${sha.slice(0, 8)}`;
  if (!SHA_RE.test(sha)) return broken;
  const host = getHost();
  const listed = await host.execAsync('git', ['-C', repoDir, 'ls-tree', '-r', '-z', '--full-tree', `${sha}^{tree}`], {
    maxBuffer: 64 * 1024 * 1024,
  }).catch(() => null);
  if (!listed || listed.code !== 0) return broken;
  const link = listed.stdout.split('\0').find((entry) => entry.startsWith('120000 '));
  if (link !== undefined) {
    return `the merge commits a symbolic link (${link.slice(link.indexOf('\t') + 1)}); symlinks in the repo block the rebuild`;
  }
  const base = mkdtempSync(join(tmpdir(), 'timon-deploy-'));
  const tree = join(base, 'tree');
  const fail = (why: string = broken): string => { rmSync(base, { recursive: true, force: true }); return why; };
  try {
    mkdirSync(tree);
    const env = { ...process.env, GIT_INDEX_FILE: join(base, 'index') };
    const read = await host.execAsync('git', ['-C', repoDir, 'read-tree', `${sha}^{tree}`], { env });
    if (read.code !== 0) return fail();
    const out = await host.execAsync('git', ['-C', repoDir, 'checkout-index', '--all', '--force', `--prefix=${tree}/`], {
      env, maxBuffer: 16 * 1024 * 1024,
    });
    if (out.code !== 0) return fail();
    // The live `.env`, never through a link: neither the live one (it would
    // read another file) nor one the merge committed as a link or a folder
    // (the copy would write outside the snapshot). A fresh file, created
    // exclusively, receives it.
    const content = readRegularFile(join(repoDir, '.env'));
    if (content === null) return fail('the live .env is not a regular file');
    if (content !== undefined) {
      const target = join(tree, '.env');
      const committed = lstatOrNull(target);
      if (committed && !committed.isFile()) return fail('the merge commits .env as something other than a file');
      if (committed) unlinkSync(target);
      writeFileSync(target, content, { flag: 'wx' });
    }
    const special = specialEntryIn(tree);
    if (special !== null) return fail(`the merge's files hold a link or special entry (${special}); symlinks in the repo block the rebuild`);
    return { base, tree };
  } catch {
    return fail();
  }
}

/**
 * The first entry below `tree` (relative path) that is not a plain file or
 * folder lying where it is named: a symbolic link, a junction, another
 * reparse point that redirects (its real path differs), a FIFO, socket or
 * device. Null when there is none.
 */
export function specialEntryIn(tree: string): string | null {
  const root = realOrNull(tree);
  if (root === null) return '.';
  const same = process.platform === 'win32'
    ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
    : (a: string, b: string) => a === b;
  const walk = (dir: string, realDir: string): string | null => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatOrNull(p);
      const real = realOrNull(p);
      if (!st || st.isSymbolicLink() || !(st.isFile() || st.isDirectory()) || real === null || !same(real, join(realDir, name))) {
        return relative(tree, p);
      }
      if (st.isDirectory()) {
        const found = walk(p, real);
        if (found !== null) return found;
      }
    }
    return null;
  };
  return walk(tree, root);
}

/** `p` as the file system names it (links and short names resolved), or as given. */
function realOr(p: string): string {
  try { return realpathSync.native(p); } catch { return p; }
}

/** `p` with every link resolved, or null when it does not exist. */
function realOrNull(p: string): string | null {
  try { return realpathSync.native(p); } catch { return null; }
}

/** What kind of entry a build input must be. */
type Kind = 'file' | 'folder';

/** Whether `p` is `root` or below it (`..cache` is a name inside, not a way out). */
function under(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..');
}

/** A context or file source that is not a path: an image, another service, a URL. */
const NOT_A_PATH = /^(?:docker-image:\/\/|service:)/i;
const URL_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i;

/** A refusal goes to the log and to a notification: no credentials in it. */
const clean = (text: string): string => redactText(redactUrlCredentials(text));

/**
 * Why `services` (and what they depend on) cannot be rebuilt from the
 * snapshot `tree`, or null. Two ways out of the snapshot are refused:
 *  - a bind mount into it: the container would run on a folder removed
 *    after the build (judged on the path as given and with links resolved:
 *    either one inside refuses);
 *  - a build input outside it (context, Dockerfile, additional context, env
 *    file, secret or config file): files the card never covered, e.g. the
 *    live checkout, would enter the image while the model digest matches.
 *    An input is judged on what it really is, every link resolved: it must
 *    exist in the snapshot (optional env files too) as a regular file or a
 *    folder, as its kind asks, with its real path inside. A missing one is
 *    refused by its path. A remote context is refused by service name only.
 * The model must come from `snapshotConfigArgs` (--no-env-resolution):
 * Compose's default output resolves env files and drops their paths.
 * Credentials are removed from the answer.
 */
export function snapshotProblem(config: unknown, tree: string, services: readonly string[]): string | null {
  const problem = findSnapshotProblem(config, tree, services);
  return problem === null ? null : clean(problem);
}

function findSnapshotProblem(config: unknown, tree: string, services: readonly string[]): string | null {
  type Build = { context?: unknown; dockerfile?: unknown; additional_contexts?: unknown };
  type Service = { volumes?: unknown; depends_on?: unknown; build?: unknown; env_file?: unknown };
  const model = (config ?? {}) as { services?: Record<string, Service>; secrets?: unknown; configs?: unknown };
  const all = model.services ?? {};
  const base = resolve(tree);
  const realBase = realOr(base);
  const roots = [...new Set([base, realBase])];
  // A bind mount touching the snapshot, as written or as resolved.
  const touches = (p: string): boolean => {
    const abs = resolve(base, p);
    return roots.some((r) => under(r, abs) || under(r, realOr(abs)));
  };
  // Why a build input is not a `kind` of the snapshot, or null: it must exist
  // (a missing one is never judged on its parent: it could appear later, or
  // only in the live checkout), be that kind, and really lie inside.
  const notInside = (p: string, kind: Kind): string | null => {
    const real = realOrNull(resolve(base, p));
    if (real === null) return 'is missing from the merge';
    if (!under(realBase, real)) return 'is outside the merge';
    let st: Stats;
    try { st = statSync(real); } catch { return 'is missing from the merge'; }
    if (kind === 'file' ? !st.isFile() : !st.isDirectory()) return `is not a ${kind} of the merge`;
    return null;
  };
  const strings = (v: unknown): string[] => (typeof v === 'string' ? [v]
    : Array.isArray(v) ? v.flatMap((x) => (typeof x === 'string' ? [x]
      : x && typeof x === 'object' && typeof (x as { path?: unknown }).path === 'string' ? [(x as { path: string }).path] : []))
      : []);
  const seen = new Set<string>();
  const queue = [...services];
  while (queue.length) {
    const name = queue.shift()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const service = all[name];
    if (!service) continue;
    const deps = service.depends_on;
    for (const d of Array.isArray(deps) ? deps : deps && typeof deps === 'object' ? Object.keys(deps) : []) {
      if (typeof d === 'string') queue[queue.length] = d;
    }
    for (const v of Array.isArray(service.volumes) ? service.volumes : []) {
      const { type, source } = (v ?? {}) as { type?: unknown; source?: unknown };
      if (type === 'bind' && typeof source === 'string' && touches(source)) return `${name}: bind mount of ${source}`;
    }
    const build: Build | null = typeof service.build === 'string' ? { context: service.build }
      : service.build && typeof service.build === 'object' ? service.build as Build : null;
    if (build) {
      const context = typeof build.context === 'string' ? build.context : '.';
      // Never printed: a presigned url carries its signature in the query.
      if (URL_LIKE.test(context)) return `${name}: remote build context refused`;
      const contextDir = resolve(base, context);
      const bad = notInside(contextDir, 'folder');
      if (bad) return `${name}: build context ${context} ${bad}`;
      if (typeof build.dockerfile === 'string') {
        const why = notInside(resolve(contextDir, build.dockerfile), 'file');
        if (why) return `${name}: Dockerfile ${build.dockerfile} ${why}`;
      }
      const extra = build.additional_contexts;
      const extras = Array.isArray(extra)
        ? extra.filter((x): x is string => typeof x === 'string').map((x) => x.slice(x.indexOf('=') + 1))
        : extra && typeof extra === 'object' ? Object.values(extra).filter((x): x is string => typeof x === 'string') : [];
      for (const x of extras) {
        if (NOT_A_PATH.test(x)) continue;
        if (URL_LIKE.test(x)) return `${name}: remote additional build context refused`;
        const why = notInside(x, 'folder');
        if (why) return `${name}: additional build context ${x} ${why}`;
      }
    }
    for (const f of strings(service.env_file)) {
      const why = notInside(f, 'file');
      if (why) return `${name}: env file ${f} ${why}`;
    }
  }
  for (const [kind, entries] of [['secret', model.secrets], ['config', model.configs]] as const) {
    if (!entries || typeof entries !== 'object') continue;
    for (const [key, entry] of Object.entries(entries as Record<string, unknown>)) {
      const file = (entry as { file?: unknown } | null)?.file;
      if (typeof file !== 'string') continue;
      const why = notInside(file, 'file');
      if (why) return `${kind} ${key}: file ${file} ${why}`;
    }
  }
  return null;
}

/**
 * `docker compose config` of the snapshot for `services`, as JSON, with env
 * files left as paths (--no-env-resolution, Docker Compose v5.6.1 has it):
 * the default output resolves them into `environment` and drops the paths,
 * which `snapshotProblem` must see.
 */
export function snapshotConfigArgs(dir: string, project: string, services: readonly string[]): string[] {
  return composeArgs(dir, project, 'config', '--format', 'json', '--no-env-resolution', ...services);
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

async function dockerOut(args: string[], cwd: string): Promise<string | null> {
  try {
    const r = await getHost().execAsync(DOCKER_BIN, args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    return r.code === 0 && r.stdout.trim() ? r.stdout : null;
  } catch {
    return null;
  }
}

/** Digest of the snapshot's resolved Compose model, null when Compose cannot resolve it. */
async function modelOf(snap: DeploySnapshot): Promise<string | null> {
  const out = await dockerOut(snapshotConfigArgs(snap.dir, snap.project, snap.services ?? []), snap.dir);
  return out ? sha256(out) : null;
}

/**
 * The snapshot an approval covers, made before the card: the merge's files,
 * the live `.env`, the live project's name, and the digest of the Compose
 * model resolved on them (`.env` interpolation such as TIMON_HOST_HOME, env
 * files, includes). Nothing in the live checkout changes it afterwards. A
 * string says why there is none (no card is shown then).
 */
export async function prepareDeploySnapshot(
  repoDir: string,
  sha: string,
  services: readonly string[],
): Promise<DeploySnapshot | string> {
  const live = composeFile(repoDir);
  if (!live) return 'the checkout has no compose file';
  const liveModel = await dockerOut(['compose', '-f', live, 'config', '--format', 'json', ...services], repoDir);
  let project = '';
  try {
    const name = (JSON.parse(liveModel ?? 'null') as { name?: unknown } | null)?.name;
    if (typeof name === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(name)) project = name;
  } catch { /* unreadable */ }
  if (!project) return 'Compose could not resolve the checkout\'s project name';
  const files = await snapshotFiles(repoDir, sha);
  if (typeof files === 'string') return files;
  const dispose = () => { rmSync(files.base, { recursive: true, force: true }); };
  const refuse = (why: string): string => { dispose(); return why; };
  const recipe = composeFile(files.tree);
  if (!recipe) return refuse('the merge has no compose file');
  // The recipe Compose reads must be the merge's own regular file.
  const recipeReal = realOrNull(recipe);
  if (!lstatOrNull(recipe)?.isFile() || recipeReal === null || !under(realOr(files.tree), recipeReal)) {
    return refuse(`the merge's compose file ${basename(recipe)} is not a regular file of the merge`);
  }
  const out = await dockerOut(snapshotConfigArgs(files.tree, project, services), files.tree);
  if (!out) return refuse('Compose could not resolve the merge\'s model (an env file that is not committed?)');
  let config: unknown = null;
  try { config = JSON.parse(out); } catch { /* unreadable */ }
  if (!config) return refuse('Compose answered no readable model for the merge');
  const problem = snapshotProblem(config, files.tree, services);
  if (problem) return refuse(`the merge cannot be built from its own files alone (${problem})`);
  return { dir: files.tree, project, inputs: sha256(out), dispose, services };
}

function rebuildService(
  repoDir: string,
  service: string,
  task: TaskRow,
  sha: string,
  snap: DeploySnapshot,
  done: () => void,
): void {
  const key = `${repoDir}::${service}`;
  if (inFlight.has(key)) {
    console.log(`[deploy] rebuild of ${service} already running — skip (approve the next merge once it finished)`);
    done();
    return;
  }
  inFlight.add(key);
  console.log(`[deploy] rebuild of service \`${service}\` after person approval (merge ${sha.slice(0, 8)}, snapshot of ${repoDir})`);
  void getHost().execAsync(
    DOCKER_BIN,
    composeArgs(snap.dir, snap.project, 'up', '-d', '--build', service),
    { cwd: snap.dir, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 },
  ).then((r) => {
    if (r.code !== 0) {
      const stderr = r.stderr || r.stdout;
      console.error(`[deploy] rebuild of ${service} failed: ${stderr.trim() || `code ${r.code}`}`);
      notifyUser(
        `Rebuild failed: ${service}`,
        `The Docker rebuild of service \`${service}\` after merge ${sha.slice(0, 8)} ` +
          `("${task.title}") failed.\n\n${stderr.slice(-1500)}\n\n` +
          `Manual rebuild: \`docker compose up -d --build ${service}\` (in ${repoDir}).`,
        {
          taskId: task.id,
          message: daemonMessage('deploy_rebuild_failed', {
            service, sha: sha.slice(0, 8), title: task.title, output: stderr.slice(-1500), dir: repoDir,
          }),
        },
      );
      return;
    }
    console.log(`[deploy] service \`${service}\` rebuilt + restarted (merge ${sha.slice(0, 8)})`);
    notifyUser(
      `Deploy: \`${service}\` rebuilt ✅`,
      `Merge ${sha.slice(0, 8)} ("${task.title}") changed \`${service}/\` → container ` +
        `rebuilt and restarted after your approval. The change is live.`,
      { taskId: task.id, message: daemonMessage('deploy_rebuilt', { service, sha: sha.slice(0, 8), title: task.title }) },
    );
  }).catch((err: unknown) => {
    console.error(`[deploy] rebuild of ${service} could not run: ${(err as Error).message}`);
  }).finally(() => {
    inFlight.delete(key);
    done();
  });
}

/**
 * Pure gate: a rebuild runs only when the hook is enabled AND a person
 * approved. Injectable so tests never start docker.
 */
export async function rebuildAfterApproval(opts: {
  enabled: boolean;
  services: readonly string[];
  askPerson: () => Promise<boolean>;
  rebuild: (service: string) => void;
}): Promise<void> {
  if (!opts.enabled) return;
  if (opts.services.length === 0) return;
  if (!(await opts.askPerson())) {
    console.log('[deploy] person refused or did not approve the rebuild — no build started');
    return;
  }
  for (const service of opts.services) opts.rebuild(service);
}

export type DeployHookPorts = {
  isEnabled: () => boolean;
  askPerson: (ctx: {
    missionId: string;
    task: TaskRow;
    sha: string;
    services: string[];
    repoDir: string;
    /** Digest of the snapshot's Compose model this card covers. */
    inputs: string;
  }) => Promise<boolean>;
  changedFiles: (repoDir: string, sha: string) => Promise<string[]>;
  /** Builds `service` from the snapshot; calls `done` once it finished or was skipped. */
  rebuildService: (repoDir: string, service: string, task: TaskRow, sha: string, snap: DeploySnapshot, done: () => void) => void;
  /** The live checkout is still the approved merge (`checkoutIsAt`). */
  checkoutIsAt: (repoDir: string, sha: string) => Promise<boolean>;
  /** The snapshot an approval covers, or why there is none (`prepareDeploySnapshot`). */
  snapshot: (repoDir: string, sha: string, services: readonly string[]) => Promise<DeploySnapshot | string>;
  /** Digest of the snapshot's model now, null when unreadable. */
  modelOf: (snap: DeploySnapshot) => Promise<string | null>;
};

async function defaultAskPerson(ctx: {
  missionId: string;
  task: TaskRow;
  sha: string;
  services: string[];
  repoDir: string;
  inputs: string;
}): Promise<boolean> {
  const decision = await requestPermission({
    mission_id: ctx.missionId,
    agent: ctx.task.agent_name,
    tool_name: 'deploy_rebuild',
    input: {
      services: ctx.services,
      sha: ctx.sha,
      title: ctx.task.title,
      repo: ctx.repoDir,
      compose_config: ctx.inputs.slice(0, 16),
      message: `Rebuild ${ctx.services.join(', ')} after merge ${ctx.sha.slice(0, 8)} ("${ctx.task.title}")?`,
    },
    tool_use_id: `deploy-rebuild-${ctx.missionId}-${ctx.sha.slice(0, 12)}-${randomUUID().slice(0, 8)}`,
  });
  return decision.behavior === 'allow';
}

const defaultPorts: DeployHookPorts = {
  isEnabled: () => settingBool('TIMON_DEPLOY_HOOK_ENABLED'),
  askPerson: defaultAskPerson,
  changedFiles: gitChangedFiles,
  rebuildService,
  checkoutIsAt,
  snapshot: prepareDeploySnapshot,
  modelOf,
};

/**
 * Handle one completed merge mission. Exported for tests with an injected
 * runner — production goes through `startDeployHook` → these defaults.
 */
export async function handleMergeDeploy(
  missionId: string,
  ports: DeployHookPorts = defaultPorts,
): Promise<void> {
  if (handled.has(missionId)) return;
  const task = dbApi.getTaskByMission(missionId);
  if (!task || task.type !== 'merge' || task.status !== 'DONE') return;
  const sha = task.merged_commit_sha;
  if (!sha) return; // merge guard → no DONE without a sha, but stay defensive
  // Anti-replay: only act on a FRESHLY finished merge. Avoids re-deploying
  // an old merge if a late/replayed mission_complete comes up (e.g. at boot).
  if (Date.now() - (task.updated_at ?? 0) > 10 * 60_000) return;
  handled.add(missionId);

  const repoDir = loadConfig(task.agent_name).cwd;
  if (!repoDir || !existsSync(repoDir)) {
    console.warn(`[deploy] repo not found for task ${task.id} (cwd=${repoDir}) — skip`);
    return;
  }

  const changed = await ports.changedFiles(repoDir, sha);
  if (changed.length === 0) return;
  const topDirs = new Set<string>(changed.map((f) => f.split('/')[0] ?? '').filter(Boolean));

  // Docker containers → rebuild only after person approval. Gated on the
  // presence of a docker-compose.yml at the root of the repo (projects without
  // compose are ignored silently).
  const hasCompose = composeFile(repoDir) !== null;
  const services = hasCompose
    ? [...new Set([...topDirs].filter((d) => DOCKER_DIRS[d]).map((d) => DOCKER_DIRS[d]!))]
    : [];

  // orchestrator/ → notification only (never a build: restart = death of the missions).
  const notifyDirs = [...topDirs].filter((d) => NOTIFY_ONLY_DIRS.has(d));
  if (notifyDirs.length) {
    console.log(`[deploy] merge ${sha.slice(0, 8)} touched ${notifyDirs.join(', ')}/ → orchestrator restart notice`);
    const notice = restartRequiredNotice(sha, task.title, notifyDirs);
    notifyUser(notice.title, notice.body, { taskId: task.id, message: notice.message });
  }

  // Last: it waits for a person, and the notice above must not.
  let snap: DeploySnapshot | null = null;
  let left = services.length;
  await rebuildAfterApproval({
    enabled: ports.isEnabled(),
    services,
    // The card names one merge, so the build is that merge: a snapshot of its
    // commit (and of the .env of that moment) made before the card, which
    // nothing in the live checkout changes afterwards. After the click, the
    // checkout must still be at the merge (no newer one rolled back) and the
    // snapshot must still resolve to the model the card covered.
    askPerson: async () => {
      const prepared = await ports.snapshot(repoDir, sha, services);
      if (typeof prepared === 'string') {
        const why = clean(prepared);
        console.warn(`[deploy] no snapshot of merge ${sha.slice(0, 8)}: ${why} — no card, no build`);
        notifyUser(
          `Rebuild not offered: ${services.join(', ')}`,
          `Merge ${sha.slice(0, 8)} ("${task.title}") cannot be rebuilt from its commit: ${why}. ` +
            `Manual rebuild: \`docker compose up -d --build ${services.join(' ')}\` (in ${repoDir}).`,
          { taskId: task.id },
        );
        return false;
      }
      snap = prepared;
      let go = false;
      try {
        if (!(await ports.askPerson({ missionId, task, sha, services, repoDir, inputs: prepared.inputs }))) return false;
        // The checkout last, after every other await: the build starts right
        // after it, so a merge landing meanwhile is not rolled back.
        go = (await ports.modelOf(prepared)) === prepared.inputs && await ports.checkoutIsAt(repoDir, sha);
        if (go) return true;
        console.warn(`[deploy] ${repoDir} is no longer at merge ${sha.slice(0, 8)} or its snapshot changed — no build started`);
        notifyUser(
          `Rebuild not started: ${services.join(', ')}`,
          `The checkout in ${repoDir} is no longer merge ${sha.slice(0, 8)} ("${task.title}"), or the snapshot ` +
            `made for the card no longer resolves to the same Compose model, so the approved rebuild did not ` +
            `start. Manual rebuild: \`docker compose up -d --build ${services.join(' ')}\` (in ${repoDir}).`,
          { taskId: task.id },
        );
        return false;
      } finally {
        if (!go) prepared.dispose();
      }
    },
    rebuild: (service) => {
      const current = snap!;
      ports.rebuildService(repoDir, service, task, sha, current, () => {
        left -= 1;
        if (left === 0) current.dispose();
      });
    },
  });
}

/** The notice a merge that touched the daemon's own folders posts, with this machine's restart line. */
export function restartRequiredNotice(sha: string, title: string, dirs: readonly string[]): {
  title: string; body: string; message: ReturnType<typeof daemonMessage>;
} {
  const cmds = `  ${restartLine()}`;
  return {
    title: `Orchestrator restart required`,
    body: `Merge ${sha.slice(0, 8)} ("${title}") changed \`${dirs.join('/`, `')}/\` — ` +
      `not deployed until the orchestrator restarts.\n\n` +
      `When you can (it stops the missions in flight):\n${cmds}`,
    message: daemonMessage('orchestrator_restart_required', {
      sha: sha.slice(0, 8), title, dirs: dirs.join('/`, `'), commands: cmds,
    }),
  };
}

export function startDeployHook(): () => void {
  const onBusEvent = (ev: BusEvent) => {
    if (ev.kind !== 'mission_complete' || ev.status !== 'completed') return;
    // No guard on `ev.reason` here: a merge mission killed by the quota
    // exits as `completed` (exit 0) but the dispatcher, registered BEFORE this
    // handler, will already have set its task to BLOCKED — `handleMergeDeploy`
    // filters it on `status === 'DONE'` + sha present. An `ev.reason` guard
    // would even be wrong: if the agent wrote `timon task done --merged-sha`
    // THEN got killed, the merge is real and must still ask before rebuild.
    handleMergeDeploy(ev.missionId).catch((err) =>
      console.error(`[deploy] handler error for ${ev.missionId}: ${(err as Error).message}`),
    );
  };
  bus.on('event', onBusEvent);
  console.log(`[deploy] post-merge deploy-hook started (docker=${DOCKER_BIN}, off by default, person approval required when enabled)`);
  return () => void bus.off('event', onBusEvent);
}
