/**
 * Daemon-visible evidence that an automatic close may treat as a completed run.
 *
 * A last chat message alone is never evidence. Explicit closes (agent or person)
 * do not use this module. An error turn never auto-closes to DONE.
 */
import { listTaskAttachments } from './attachments.js';
import {
  branchHeadSha,
  branchWork,
  codeCloseRefusal,
  effectiveMergeSha,
  inspectGitBranch,
  mergeCloseRefusal,
  taskRepo,
} from './code-gate.js';
import { loadConfig } from './agent-config.js';
import { backendCapabilities } from './backends/index.js';
import { dbApi, type TaskRow } from './db.js';
import { turnResultOutcome } from './turn-outcome.js';

export type AutoCloseEvidence = {
  /** Null when DONE is allowed; otherwise the English reason (and way out). */
  refusal: string | null;
  /** Stable code for `blocked_reason_code` when refused. */
  code: 'task_auto_close_no_evidence' | 'task_auto_close_error_turn' | 'task_auto_close_refused' | null;
  /** Params for `daemonMessage(code, params)` (e.g. gate text for `refused`). */
  params: Record<string, string>;
};

function lastResultPayload(missionId: string): unknown | null {
  const rows = dbApi.listEvents(missionId);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.type !== 'result') continue;
    try {
      const payload = JSON.parse(row.payload) as { timon_not_sent?: unknown } | null;
      // A turn refused before it was sent says nothing about the work.
      if (payload?.timon_not_sent === true) continue;
      return payload;
    } catch {
      return null;
    }
  }
  return null;
}

/** The mission's last turn was refused before it was sent. */
export function missionLastTurnNotSent(missionId: string): boolean {
  const last = dbApi.listEvents(missionId).filter((row) => row.type === 'result' || row.type === 'user').at(-1);
  if (last?.type !== 'result') return false;
  try {
    return (JSON.parse(last.payload) as { timon_not_sent?: unknown } | null)?.timon_not_sent === true;
  } catch {
    return false;
  }
}

/** True when the mission's last turn ended as a final failure (not a steered cancel). */
export function missionLastTurnFailed(missionId: string): boolean {
  const payload = lastResultPayload(missionId);
  if (!payload) {
    // A process that exited without a result left nothing to prove success.
    return true;
  }
  // The last result is the last word: a failure announced for replay whose replay
  // left no result is a failure too.
  if ((payload as { timon_steered?: unknown }).timon_steered === true) return false;
  return turnResultOutcome(payload) === 'failed';
}

/** Positive proof a code task produced work the daemon can see (P01 git checks). */
function codeRunEvidence(task: TaskRow): boolean {
  if (task.merged_commit_sha) return true;
  if (!task.branch_name) return false;
  // Commits of a former run are not this one's. Recorded by the dispatcher when the
  // run starts, and kept when an interrupted run is resumed.
  if (task.spawn_head_sha && branchHeadSha(taskRepo(task), task.branch_name) === task.spawn_head_sha) return false;
  const git = inspectGitBranch(
    task.worktree_path,
    task.branch_name,
    task.base_branch,
    task.pipeline,
    task.merged_commit_sha,
  );
  if (git.commitCount !== null && git.commitCount > 0) return true;
  if (git.integratedCommits !== null && git.integratedCommits !== undefined && git.integratedCommits > 0) {
    return true;
  }
  const work = branchWork(taskRepo(task), task.branch_name);
  return !!work && work.commits.length > 0;
}

/** Attachments stored since the run started, or its UI documents. A file that came
 *  with the task is its input, not its result. */
function artefactEvidence(taskId: string, missionId: string): boolean {
  const started = dbApi.getMission(missionId)?.started_at;
  if (started && listTaskAttachments(taskId).some((a) => a.created_at >= started)) return true;
  try {
    return dbApi.countUiDocuments(missionId).total > 0;
  } catch {
    return false;
  }
}

/** Without Timon tools an agent cannot close anything: its last reply is the only
 *  report there will ever be. Never a verdict nor a merged commit, and not for code whose
 *  closure question was refused: the reply may announce a command still running. */
function replyIsReport(task: TaskRow, missionId: string): boolean {
  if (task.type === 'review' || task.type === 'merge') return false;
  try {
    const mission = dbApi.getMission(missionId);
    if (task.type === 'code' && mission?.closure_ignored === 4) return false;
    const backend = mission?.backend_override ?? loadConfig(task.agent_name).backend;
    return !backendCapabilities(backend).timonMcp && !!dbApi.getMissionFinalText(missionId)?.trim();
  } catch {
    return false;
  }
}

const WAY_OUT =
  'Close the task yourself with a report (`timon task done`), or mark it failed with a reason, '
  + 'or unblock it by hand after checking the work.';

/**
 * Whether `autoCloseTask` may set DONE. Refuses when the last turn failed, when
 * P01 merge/code gates refuse, or when this task type has no daemon-visible
 * evidence from the run.
 */
export function autoCloseEvidence(task: TaskRow, missionId: string): AutoCloseEvidence {
  const gate = mergeCloseRefusal(task, effectiveMergeSha(task, null, null)) ?? codeCloseRefusal(task);
  if (gate) {
    return {
      refusal:
        `The mission ended without closing its task, and the automatic close was refused. ${gate}`,
      code: 'task_auto_close_refused',
      params: { refusal: gate },
    };
  }

  if (missionLastTurnFailed(missionId)) {
    return {
      refusal:
        `The mission ended without closing its task, and its last turn failed. ${WAY_OUT}`,
      code: 'task_auto_close_error_turn',
      params: {},
    };
  }

  if (replyIsReport(task, missionId)) return { refusal: null, code: null, params: {} };

  // Closure question refused by the background gate: the agent was never asked
  // whether it is finished, so no proof of work stands for its answer.
  if (dbApi.getMission(missionId)?.closure_ignored === 4) {
    return {
      refusal: `The mission ended without closing its task, and it was not asked whether it had finished. ${WAY_OUT}`,
      code: 'task_auto_close_no_evidence',
      params: { missing: 'answer' },
    };
  }

  switch (task.type) {
    case 'code': {
      if (codeRunEvidence(task)) return { refusal: null, code: null, params: {} };
      return {
        refusal:
          'The mission ended without closing its task, and no commit was proven for this run. '
          + WAY_OUT,
        code: 'task_auto_close_no_evidence',
        params: { missing: 'commit' },
      };
    }
    case 'merge': {
      // mergeCloseRefusal already ran; a merge without a proven sha still has no evidence.
      if (effectiveMergeSha(task, null, null)) return { refusal: null, code: null, params: {} };
      return {
        refusal:
          'The mission ended without closing its task, and no merge commit was proven. '
          + WAY_OUT,
        code: 'task_auto_close_no_evidence',
        params: { missing: 'merge' },
      };
    }
    case 'review': {
      // A review's only durable proof is the agent's own verdict on close — never
      // invent one from chat. Auto-close therefore always needs a person or the agent.
      return {
        refusal:
          'The mission ended without closing its task, and a review has no automatic verdict. '
          + WAY_OUT,
        code: 'task_auto_close_no_evidence',
        params: { missing: 'review' },
      };
    }
    case 'research':
    case 'doc':
    case 'chore': {
      if (artefactEvidence(task.id, missionId)) return { refusal: null, code: null, params: {} };
      return {
        refusal:
          'The mission ended without closing its task, and no artefact of this run is on record '
          + '(attachment or document). A last chat message alone is not enough. '
          + WAY_OUT,
        code: 'task_auto_close_no_evidence',
        params: { missing: 'artefact' },
      };
    }
    default: {
      return {
        refusal:
          `The mission ended without closing its task, and no evidence is defined for type ${String(task.type)}. `
          + WAY_OUT,
        code: 'task_auto_close_no_evidence',
        params: { missing: 'other' },
      };
    }
  }
}
