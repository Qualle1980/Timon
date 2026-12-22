import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { canonicalAgentName, loadConfig } from './agent.js';
import { agentTrashEnabled } from './agent-trash.js';
import { projectOfTask } from './browser-project.js';
import { dbApi, type ProjectRow } from './db.js';
import { auditDeletion, defaultDeps, openDeletionCard, tellGeneral, toTrashItem, type PathDeleteDeps } from './general-path-delete.js';
import { getHost, type ExecResult } from './host/index.js';
import { mainAgentName } from './main-agent.js';
import { projectDir } from './paths.js';
import { changedSince, compareKey, inspectPath, isWithin, pathApiFor, protectionRefusal, syntaxRefusal, type PathSnapshot } from './path-delete-rules.js';
import { requestPermission } from './permissions.js';
import { agentsOfProject, removeProjectInBatches, type RemovedAgent } from './project-removal.js';
import { taskProjectSlug } from './task-project.js';
import { moveToTrashChecked, trashPreflightChecked } from './trash-guard.js';

export const PROJECT_DELETE_TOOL = 'mcp__timon__project_delete';
export const MAX_PROJECTS = 50;
const WAKE_WORD = 'PROJECT-DELETE-ANSWER';
const removing = new Set<string>();

type General = { agent: string; missionId: string };
type Project = Pick<ProjectRow, 'slug' | 'name' | 'cwd' | 'created_at'>;
type GitWarning = 'dirty' | 'localCommits' | 'unknown' | 'dubiousOwnership';
type Folder = { state: 'keep' | 'missing' | 'unavailable' | 'none' } | { state: 'trash'; snapshot: PathSnapshot; warnings: GitWarning[] };
type Review = { project: Project; agents: string[]; folder: Folder };

/** `askingMission`: the General's own conversation, often opened on the very project it is asked to remove, is not work in it. */
function hasRunningWork(project: Project, agents: string[], askingMission: string): boolean {
  const match = (slug: string | null | undefined) => slug?.toLowerCase() === project.slug.toLowerCase();
  const attached = new Set(agents.map((name) => name.toLowerCase()));
  const inFolder = (cwd: string | null | undefined) => !!cwd && !!project.cwd && isWithin(cwd, project.cwd, process.platform);
  return dbApi.listTasks('IN_PROGRESS').some((task) => {
    if (attached.has(task.agent_name.toLowerCase())) return true;
    if (task.project) return match(task.project);
    const cfg = loadConfig(task.agent_name);
    return match(taskProjectSlug(task, cfg)) || inFolder(cfg.cwd);
  }) || dbApi.listRunningMissions().some((mission) => mission.id !== askingMission && (match(mission.memory_project)
    || match(projectOfTask(mission.task_id))
    || attached.has(mission.agent_name.toLowerCase())
    || dbApi.projectsOfConversation(mission.id).some(match)
    || inFolder(mission.cwd_override ?? loadConfig(mission.agent_name).cwd)));
}

async function gitWarnings(path: string): Promise<GitWarning[]> {
  const git = async (args: string[]): Promise<ExecResult> => {
    try {
      return await getHost().execAsync('git', args, { cwd: path, timeout: 5000, windowsHide: true });
    } catch {
      return { code: 1, stdout: '', stderr: '', refused: true };
    }
  };
  const root = await git(['rev-parse', '--show-toplevel']);
  const unreliable = (result: typeof root) => result.refused || result.timedOut || result.signalled || result.outputCapped;
  if (root.code !== 0 || unreliable(root)) {
    if (/dubious ownership/i.test(root.stderr)) return ['dubiousOwnership'];
    return !unreliable(root) && /not a git repository/i.test(root.stderr) ? [] : ['unknown'];
  }
  const [status, commits] = await Promise.all([
    git(['--no-optional-locks', 'status', '--porcelain', '--ignore-submodules=none', '--', '.']),
    git(['rev-list', '--max-count=1', 'HEAD', '--branches', '--tags', '--not', '--remotes']),
  ]);
  const warnings: GitWarning[] = [];
  if (status.code === 0 && status.stdout.trim()) warnings.push('dirty');
  if (commits.code === 0 && commits.stdout.trim()) warnings.push('localCommits');
  if ([status, commits].some((result) => result.code !== 0 || unreliable(result))) warnings.push('unknown');
  return warnings;
}

type Deps = PathDeleteDeps & {
  project: (slug: string) => Project | undefined;
  agents: typeof agentsOfProject;
  main: typeof mainAgentName;
  running: typeof hasRunningWork;
  trashEnabled: typeof agentTrashEnabled;
  git: typeof gitWarnings;
  remove: typeof removeProjectInBatches;
  ask: typeof requestPermission;
  open: typeof openDeletionCard;
  wake: typeof tellGeneral;
  audit: typeof auditDeletion;
};

function projectState(slug: string, general: General, deps: Deps): { project: Project; agents: string[] } {
  if (slug.toLowerCase() === 'timon') throw new Error('The Timon project is protected.');
  const project = deps.project(slug);
  if (!project) throw new Error('The project is no longer registered.');
  const agents = deps.agents(slug);
  const main = deps.main();
  if (main && agents.some((name) => canonicalAgentName(name) === canonicalAgentName(main))) throw new Error('The project includes the main agent.');
  if (deps.running(project, agents, general.missionId)) throw new Error('A mission or task is running for this project.');
  if (agents.length && !deps.trashEnabled()) throw new Error('Agent trash is disabled.');
  if (project.cwd && isWithin(project.cwd, projectDir(slug), process.platform)) {
    throw new Error("The working folder is inside Timon's project records.");
  }
  return { project, agents };
}

function absent(path: string, deps: Deps, platform: NodeJS.Platform): 'missing' | 'unavailable' | null {
  try {
    deps.disk.lstat(path);
    return null;
  } catch (error) {
    if (platform === 'win32') {
      try { deps.disk.lstat(pathApiFor(platform).parse(path).root); } catch { return 'unavailable'; }
    }
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`The folder could not be checked: ${path}`);
    return 'missing';
  }
}

function folderState(project: Project, general: General, deleteFolders: boolean, deps: Deps): Folder {
  if (!project.cwd) return { state: 'none' };
  const ctx = deps.context(general, deleteFolders ? project.slug : undefined);
  const api = pathApiFor(ctx.platform);
  if (deleteFolders) {
    const refusal = syntaxRefusal(project.cwd, ctx.platform) ?? protectionRefusal(api.resolve(project.cwd), ctx);
    if (refusal) throw new Error(refusal);
  }
  // With folders kept, a disk error should never block unregistering the project.
  if (!deleteFolders) {
    try { return { state: absent(project.cwd, deps, ctx.platform) ?? 'keep' }; } catch { return { state: 'keep' }; }
  }
  const gone = absent(project.cwd, deps, ctx.platform);
  if (gone === 'unavailable') throw new Error(`The drive is unavailable: ${api.parse(project.cwd).root}. Reconnect it or request removal with folders kept.`);
  if (gone) return { state: gone };
  const inspected = inspectPath(project.cwd, ctx, deps.disk);
  if (!inspected.ok) throw new Error(inspected.reason);
  const { snapshot } = inspected;
  if (snapshot.kind !== 'directory' || compareKey(snapshot.path, ctx.platform) !== compareKey(api.resolve(project.cwd), ctx.platform)) {
    throw new Error('The path must resolve to exactly the registered working folder.');
  }
  return { state: 'trash', snapshot, warnings: [] };
}

async function carryOut(review: Review, general: General, deleteFolders: boolean, deps: Deps): Promise<string> {
  const { project, agents } = review;
  const recheck = (removed: readonly RemovedAgent[] = []) => {
    const now = projectState(project.slug, general, deps);
    const finished = new Set(removed.map(({ name }) => name));
    const remaining = agents.filter((name) => !finished.has(name));
    if (now.project.created_at !== project.created_at || now.project.cwd !== project.cwd || now.project.name !== project.name
      || now.agents.length !== remaining.length || now.agents.some((name) => !remaining.includes(name))) {
      throw new Error('The project or its agent list changed. Ask for a new card.');
    }
  };
  recheck();
  let detail = 'working folder kept';
  if (deleteFolders) {
    const folder = folderState(project, general, true, deps);
    if (folder.state === 'trash') {
      if (review.folder.state !== 'trash') throw new Error('A folder appeared after approval. Ask for a new card.');
      const before = review.folder;
      const warnings = await deps.git(folder.snapshot.path);
      if (warnings.some((warning) => !before.warnings.includes(warning))) throw new Error('Git reported a new warning. Ask for a new card.');
      recheck();
      const current = folderState(project, general, true, deps);
      if (current.state === 'trash') {
        const changed = changedSince(before.snapshot, current.snapshot);
        if (changed) throw new Error(changed);
        const item = toTrashItem(current.snapshot);
        const platform = deps.context(general).platform;
        // Through the one door to the trash: it reads the disk afterwards, and a folder that
        // vanished without a record stops the drive and reaches the person (`trash-guard.ts`).
        const [moved] = await moveToTrashChecked([current.snapshot], deps, platform);
        if (moved?.outcome === 'lost') {
          throw new Error(`THE WORKING FOLDER IS GONE WITHOUT A RECORD IN THE RECYCLE BIN (${moved.detail}). The project stays listed, Timon moves nothing more on that drive until it is restarted, and the person got an alert: tell the person now`);
        }
        if (moved?.outcome !== 'trashed') throw new Error(moved?.detail ?? 'The Recycle Bin did not confirm the move.');
        if (absent(item.path, deps, platform) !== 'missing') {
          throw new Error('The move reported success but the folder could not be verified gone.');
        }
        detail = 'working folder moved to the Recycle Bin and verified gone';
      } else {
        detail = 'working folder was already missing';
      }
    } else {
      detail = folder.state === 'none' ? 'no working folder registered' : 'working folder was already missing';
    }
  } else {
    const { state } = folderState(project, general, false, deps);
    if (state === 'unavailable') detail = 'drive unavailable; no folder move requested';
    if (state === 'missing') detail = 'working folder already missing';
    if (state === 'none') detail = 'no working folder registered';
  }
  try {
    recheck();
    const removed = await deps.remove(project.slug, recheck);
    return `removed from Timon; ${removed.agents.length} agent(s) moved to agent trash; ${detail}`;
  } catch (error) {
    throw new Error(`${detail}. Timon removal stopped: ${(error as Error).message}`);
  }
}

export async function requestProjectDelete(
  general: General, slugs: string[], deleteFolders: boolean, reason: string, injected: Partial<Deps> = {},
): Promise<{ status: 'refused'; refused: { slug: string; reason: string }[] }
  | { status: 'waiting_for_person'; request_id: string; reused: boolean }> {
  const deps: Deps = {
    ...defaultDeps(), project: (slug) => dbApi.getProjectRow(slug), agents: agentsOfProject, main: mainAgentName,
    running: hasRunningWork, trashEnabled: agentTrashEnabled, git: gitWarnings, remove: removeProjectInBatches,
    ask: requestPermission, open: openDeletionCard, wake: tellGeneral, audit: auditDeletion, ...injected,
  };
  const unique = [...new Set(slugs)];
  const key = JSON.stringify([deleteFolders, [...unique].sort()]);
  const pending = () => deps.open(general.missionId, key, PROJECT_DELETE_TOOL);
  const existing = pending();
  if (existing) return { status: 'waiting_for_person', request_id: existing, reused: true };

  const refused: { slug: string; reason: string }[] = [];
  const reviews: Review[] = [];
  for (const slug of unique) {
    try {
      const state = projectState(slug, general, deps);
      const folder = folderState(state.project, general, deleteFolders, deps);
      if (folder.state === 'trash') {
        folder.warnings = await deps.git(folder.snapshot.path);
        const [answer] = await trashPreflightChecked([toTrashItem(folder.snapshot)], deps.preflight, deps.context(general).platform);
        if (!answer?.ok) throw new Error(answer?.error ?? 'The Recycle Bin could not confirm it can take the folder.');
      }
      reviews.push({ ...state, folder });
    } catch (error) {
      refused.push({ slug, reason: (error as Error).message });
    }
    await setImmediate();
  }
  if (refused.length) return { status: 'refused', refused };
  const raced = pending();
  if (raced) return { status: 'waiting_for_person', request_id: raced, reused: true };
  const items = reviews.map(({ project, agents, folder }) => ({
    slug: project.slug, name: project.name || project.slug, agents: agents.length, state: folder.state,
    path: project.cwd, ...(folder.state === 'trash' ? { bytes: folder.snapshot.bytes, warnings: folder.warnings } : {}),
  }));
  const decision = deps.ask({
    mission_id: general.missionId, agent: general.agent, tool_name: PROJECT_DELETE_TOOL,
    input: { key, reason, items }, tool_use_id: `project-delete-${randomUUID()}`,
  });
  const id = pending() ?? 'pending';
  void decision.then(async (answer) => {
    const lines: string[] = [];
    for (const review of reviews) {
      const slug = review.project.slug;
      let outcome = 'declined';
      let detail = 'the person declined; no changes made';
      if (answer.behavior === 'allow') {
        if (removing.has(slug)) {
          outcome = 'failed';
          detail = 'another approved removal is in progress';
        } else {
          removing.add(slug);
          try {
            detail = await carryOut(review, general, deleteFolders, deps);
            outcome = 'removed';
          } catch (error) {
            outcome = 'failed';
            detail = (error as Error).message;
          } finally {
            removing.delete(slug);
          }
        }
      }
      deps.audit(`project_delete.${outcome}`, `${id} ${slug}: ${detail}`);
      lines.push(`- ${slug}: ${detail}`);
      await setImmediate();
    }
    deps.wake(general, 'project removal results', `${lines.join('\n')}\nLearned lessons stay.`, WAKE_WORD);
  }).catch((error: unknown) => console.error('[project-delete] could not deliver results:', error));
  return { status: 'waiting_for_person', request_id: id, reused: false };
}
