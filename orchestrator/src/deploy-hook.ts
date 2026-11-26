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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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
 * Whether the checkout docker would build is the approved merge: HEAD is that
 * commit, no tracked file differs and no untracked file lies beside it (an
 * override or a context file changes the build). Files git ignores are not
 * seen here. Anything unreadable is no match.
 */
export async function checkoutIsAt(repoDir: string, sha: string): Promise<boolean> {
  if (!existsSync(repoDir)) return false;
  const host = getHost();
  try {
    const [head, status] = await Promise.all([
      host.execAsync('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD^{commit}'], {}),
      host.execAsync('git', ['-C', repoDir, 'status', '--porcelain', '--untracked-files=normal'], {}),
    ]);
    return head.code === 0 && status.code === 0
      && head.stdout.trim().toLowerCase() === sha.trim().toLowerCase()
      && status.stdout.trim() === '';
  } catch {
    return false;
  }
}

/** The names Compose looks for, in its own order of preference. */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

/** The compose file Compose itself would pick in `repoDir`, or null. */
export function composeFile(repoDir: string): string | null {
  return COMPOSE_FILES.map((f) => join(repoDir, f)).find((f) => existsSync(f)) ?? null;
}

/**
 * `docker compose` arguments of a rebuild. The compose file is named (the one
 * Compose would pick), so no `docker-compose.override.yml` beside it joins in
 * unasked.
 */
export function composeRebuildArgs(repoDir: string, service: string): string[] {
  return ['compose', '-f', composeFile(repoDir) ?? join(repoDir, 'docker-compose.yml'), 'up', '-d', '--build', service];
}

/** `docker compose config` of the same file: the model the rebuild would run. */
export function composeConfigArgs(repoDir: string): string[] {
  return ['compose', '-f', composeFile(repoDir) ?? join(repoDir, 'docker-compose.yml'), 'config'];
}

/**
 * Digest of the resolved Compose model (`docker compose config`): `.env`
 * interpolation (host mounts such as TIMON_HOST_HOME), env files, includes and
 * extends, none of which git sees when they are untracked or ignored. Read
 * before the card and again after the click; any difference refuses the build.
 * Null when Compose cannot resolve it. Not covered: files git ignores inside a
 * build context, and an edit in the moment between this second read and
 * Docker's own read.
 */
async function composeInputs(repoDir: string): Promise<string | null> {
  if (!composeFile(repoDir)) return null;
  try {
    const r = await getHost().execAsync(DOCKER_BIN, composeConfigArgs(repoDir), {
      cwd: repoDir, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    });
    return r.code === 0 && r.stdout.trim() ? createHash('sha256').update(r.stdout).digest('hex') : null;
  } catch {
    return null;
  }
}

function rebuildService(repoDir: string, service: string, task: TaskRow, sha: string): void {
  const key = `${repoDir}::${service}`;
  if (inFlight.has(key)) {
    console.log(`[deploy] rebuild of ${service} already running — skip (the running build includes HEAD)`);
    return;
  }
  inFlight.add(key);
  console.log(`[deploy] rebuild of service \`${service}\` after person approval (merge ${sha.slice(0, 8)}, repo ${repoDir})`);
  void getHost().execAsync(
    DOCKER_BIN,
    composeRebuildArgs(repoDir, service),
    { cwd: repoDir, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 },
  ).then((r) => {
    inFlight.delete(key);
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
    /** Digest of the Compose model this card covers (`composeInputs`). */
    inputs: string;
  }) => Promise<boolean>;
  changedFiles: (repoDir: string, sha: string) => Promise<string[]>;
  rebuildService: (repoDir: string, service: string, task: TaskRow, sha: string) => void;
  /** The checkout is still the approved merge (`checkoutIsAt`). */
  checkoutIsAt: (repoDir: string, sha: string) => Promise<boolean>;
  /** Digest of the resolved Compose model, null when unreadable (`composeInputs`). */
  composeInputs: (repoDir: string) => Promise<string | null>;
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
  composeInputs,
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
  await rebuildAfterApproval({
    enabled: ports.isEnabled(),
    services,
    // Docker builds what is on disk, the card named one merge: checked after
    // the click, a later merge or an edit in between refuses the build. The
    // Compose model (.env, env files) is pinned the same way: read before the
    // card, read again after it, the same digest or no build.
    askPerson: async () => {
      const inputs = await ports.composeInputs(repoDir);
      if (!inputs) {
        console.warn(`[deploy] Compose model of ${repoDir} unreadable — no card, no build`);
        return false;
      }
      if (!(await ports.askPerson({ missionId, task, sha, services, repoDir, inputs }))) return false;
      if (await ports.checkoutIsAt(repoDir, sha) && (await ports.composeInputs(repoDir)) === inputs) return true;
      console.warn(`[deploy] ${repoDir} is no longer at merge ${sha.slice(0, 8)} or its Compose model changed — no build started`);
      notifyUser(
        `Rebuild not started: ${services.join(', ')}`,
        `The checkout in ${repoDir} is no longer merge ${sha.slice(0, 8)} ("${task.title}") or its Compose ` +
          `settings (.env, env files) changed since the card, so the approved ` +
          `rebuild did not start. Manual rebuild: \`docker compose up -d --build ${services.join(' ')}\` (in ${repoDir}).`,
        { taskId: task.id },
      );
      return false;
    },
    rebuild: (service) => ports.rebuildService(repoDir, service, task, sha),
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
