/**
 * P11 host tools — wiring into the daemon (slice S7).
 *
 * Builds, for ONE mission, the registry and the executor with the daemon's
 * production dependencies, and exposes what a remote driver receives on its
 * host (`RemoteSessionHost.tools` / `callTool`):
 *   - the mission is bound here: the driver's request carries no mission and
 *     no owner (a field it adds is refused by the strict schema below), so a
 *     mission can neither call for another one nor reach its journal rows;
 *   - cards go through `permissionApproval(requestPermission, agent)` only,
 *     never `sessionPermissionGate` (no developer auto-allow, no scopes);
 *   - git runs with the system allowlist of the environment (`systemEnv`),
 *     never the daemon's own environment and its secrets;
 *   - an ASK tool needs a real task worktree: a chat's working folder is a
 *     root for SAFE reads, never for writes.
 * The switch `TIMON_HOST_TOOLS_ENABLED` is read when the session opens
 * (agent.ts attaches nothing when it is off), again at every call, and once
 * more right before each effect, so turning it off stops a session that is
 * already open and the calls waiting in its queue.
 *
 * Timon's own data folder (TIMON_HOME: daemon token, vault key, database) is
 * handed to classify, which blocks it like any credential file. WORKSPACE_DIR
 * under that home is an agent working folder and is not blocked.
 */
import { existsSync, realpathSync } from 'node:fs';
import { z } from 'zod';
import type { PermissionDecision, RequestInput } from '../permissions.js';
import type { HostToolCallRequest, HostToolDescriptor, HostToolResult } from '../backends/types.js';
import { loadConfig } from '../agent-config.js';
import { bus } from '../bus.js';
import { contextResultsEnabled } from '../context/mode.js';
import { createContextResultStore, createResultSnapshotQueue, type ContextResultStore, type ResultSnapshotQueue } from '../context/result-store.js';
import { db, dbApi } from '../db.js';
import { missionFenceMechanism } from '../mission-fence-state.js';
import { TIMON_HOME, WORKSPACE_DIR } from '../paths.js';
import { systemEnv } from '../secrets/env.js';
import { redactText } from '../secrets/redact.js';
import { settingBool } from '../settings.js';
import { conversionMissionById } from '../users/conversion-mission.js';
import { createExecutor, permissionApproval, type MissionContext, type ToolEffectFn } from './executor.js';
import * as journal from './journal.js';
import type { HostToolCallRow } from './journal.js';
import { createPathCheck } from './path-guard.js';
import { ToolRegistry } from './registry.js';
import {
  gitDiffEffect, gitDiffTool, gitLogEffect, gitLogTool, gitStatusEffect, gitStatusTool,
  type GitDiffInput, type GitLogInput, type GitStatusInput,
} from './tools/git-read.js';
import { createGitWriteEffects, gitAddTool, gitCommitTool } from './tools/git-write.js';
import {
  fileListEffect, fileListTool, fileReadEffect, fileReadTool, statusEffect, statusTool,
  type FileListInput, type FileReadInput, type StatusInput,
} from './tools/read.js';
import { toolResultGetEffect, toolResultGetTool, type ToolResultGetInput } from './tools/result-get.js';
import { createWriteEffects, fileDeleteTool, fileWriteTool } from './tools/write.js';
import type { RegisteredTool, ToolResult } from './types.js';

export const HOST_TOOLS_SETTING = 'TIMON_HOST_TOOLS_ENABLED';

/** Off unless a person turned it on. */
export function hostToolsEnabled(): boolean {
  return settingBool(HOST_TOOLS_SETTING) === true;
}

/**
 * Every stage-1 tool, version 1. No push, no remote, no shell. `readOnly` (a General
 * mission, P13 S8 D46): the side-effect-free ones only, a write tool is not even offered.
 * `contextResults` (P14): also `tool_result_get`. Off by default, so the offered list
 * (and the wire) stays as it was until a slice that hands out refs turns it on.
 */
export function createHostToolRegistry(opts: { readOnly?: boolean; contextResults?: boolean } = {}): ToolRegistry {
  const registry = new ToolRegistry();
  const reads = [statusTool, fileReadTool, fileListTool, gitStatusTool, gitLogTool, gitDiffTool,
    ...(opts.contextResults ? [toolResultGetTool] : [])];
  const writes = opts.readOnly ? [] : [fileWriteTool, fileDeleteTool, gitAddTool, gitCommitTool];
  for (const def of [...reads, ...writes]) registry.register(def as Parameters<ToolRegistry['register']>[0]);
  return registry;
}

/** What the agent is shown: the schema hash it must send back with each call. */
export function hostToolDescriptors(registry: ToolRegistry): HostToolDescriptor[] {
  return registry.list().map((t) => Object.freeze({
    name: t.name,
    version: t.version,
    description: t.description,
    inputSchema: z.toJSONSchema(t.input) as Record<string, unknown>,
    schemaHash: t.schemaHash,
  }));
}

/** The environment git runs with: the system allowlist, never the daemon's secrets. */
export function hostToolGitEnv(): NodeJS.ProcessEnv {
  return systemEnv();
}

/** Boot: a call the previous daemon left `running` has an unknown outcome; it is never run again. */
export function sweepHostToolCallsOnBoot(): number {
  return journal.sweepRunning();
}

let resultStore: ContextResultStore | null = null;
let snapshotQueue: ResultSnapshotQueue | null = null;

/** The daemon's result store (P14 S1), on the shared db. */
export function contextResultStore(): ContextResultStore {
  return resultStore ??= createContextResultStore(db);
}

/**
 * P14 S1, only with TIMON_CONTEXT_RESULTS on (never under the content-free
 * shadow mode): queue an immutable snapshot of the string the model gets as
 * `function_call_output` for this successful call. The plan dialect sends
 * `JSON.stringify({ ok: true, output })` (dialect.js runToolCall); the snapshot
 * mirrors it. Errors, `tool_result_get` pages and `private_read` stay out (the
 * store refuses them too). Never throws and never waits: the write happens on a later tick.
 */
function snapshotForModel(missionId: string, ownerUserId: string | null, result: HostToolResult): void {
  try {
    if (!contextResultsEnabled() || !result.ok) return;
    const row = journal.get(missionId, result.callId);
    if (!row || row.state !== 'succeeded' || row.tool === toolResultGetTool.name) return;
    snapshotQueue ??= createResultSnapshotQueue(contextResultStore(), { database: db });
    snapshotQueue.push({
      missionId,
      ownerUserId,
      callId: result.callId,
      tool: row.tool,
      toolClass: row.class,
      isError: false,
      output: JSON.stringify({ ok: true, output: result.output }),
      now: Date.now(),
    });
  } catch { /* a snapshot is never worth a failed call */ }
}

/** What the driver may send: no mission, no owner. A field it adds is an error. */
const callRequestSchema = z.strictObject({
  callId: z.string().min(1).max(200),
  tool: z.string().min(1).max(64),
  version: z.number().int().positive(),
  schemaHash: z.string().min(1).max(128),
  input: z.unknown(),
});

export interface MissionHostToolsOptions {
  readonly missionId: string;
  readonly agentName: string;
  /** Production: permissions.ts `requestPermission` (loaded lazily by the caller). */
  readonly requestPermission: (input: RequestInput) => Promise<PermissionDecision>;
  /** Production: `isAutonomousMission` on the mission row; a missing row counts as unattended. */
  readonly isUnattended: (missionId: string) => boolean;
  /** A General mission (P13 S8 D46): the side-effect-free tools only. */
  readonly readOnly?: boolean;
  /** P14: offer `tool_result_get` (off by default; S1 hands out no refs yet). */
  readonly contextResults?: boolean;
}

export interface MissionHostTools {
  readonly tools: readonly HostToolDescriptor[];
  callTool(request: HostToolCallRequest, signal?: AbortSignal): Promise<HostToolResult>;
  /** The journal rows of THIS mission only. */
  history(): HostToolCallRow[];
}

function refusal(callId: unknown, code: 'invalid_input' | 'unknown_tool' | 'outcome_unknown', message: string): ToolResult {
  return {
    ok: false,
    callId: typeof callId === 'string' ? callId : '',
    state: code === 'outcome_unknown' ? 'unknown' : 'failed',
    error: { code, message },
  };
}

/** A task worktree that exists; a chat's working folder is not one. */
function worktreeOf(missionId: string): string | null {
  const path = dbApi.getTaskByMission(missionId)?.worktree_path ?? null;
  return path && existsSync(path) ? path : null;
}

function realOrSelf(path: string): string {
  try { return realpathSync.native(path); } catch { return path; }
}

function realOrNull(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

function agentCwd(agentName: string): string | null {
  try { return loadConfig(agentName).cwd ?? null; } catch { return null; }
}

/** A git read reports failure as a value; the journal must record it as a failed call. */
async function gitValue<T extends { ok: boolean }>(run: Promise<T>): Promise<T> {
  const r = await run;
  if (!r.ok) throw new Error((r as { error?: string }).error ?? 'git failed');
  return r;
}

export function missionHostTools(opts: MissionHostToolsOptions): MissionHostTools {
  const { missionId, agentName } = opts;
  const registry = createHostToolRegistry({ readOnly: opts.readOnly === true, contextResults: opts.contextResults === true });
  const tools = Object.freeze(hostToolDescriptors(registry));
  // One guard for classify and for the write effects' own re-check.
  const pathCheck = createPathCheck();
  const env = hostToolGitEnv();

  const missionContext = (id: string): MissionContext => {
    const mission = dbApi.getMission(id);
    const conversionMission = conversionMissionById(id) !== null;
    if (!mission) return { root: null, conversionMission };
    const task = dbApi.getTaskByMission(id);
    const taskWt = worktreeOf(id);
    const root = taskWt ?? mission.cwd_override ?? agentCwd(mission.agent_name ?? agentName);
    const taskWorktree = taskWt !== null;
    // Same source as createWorktree / resolveWorktree: the task agent's cfg.cwd.
    const taskSourceRepo = taskWorktree ? agentCwd(task?.agent_name ?? mission.agent_name ?? agentName) : null;
    const base = task?.base_branch ?? null;
    const timonData = {
      home: realOrSelf(TIMON_HOME),
      realRoot: root ? realOrNull(root) : null,
      workspaceDir: realOrSelf(WORKSPACE_DIR),
      ...(taskWorktree ? { taskWorktree: true as const } : {}),
    };
    // The branch a task started from is the one it merges into: never commit there directly.
    return {
      root,
      conversionMission,
      timonData,
      ...(taskWorktree ? { taskWorktree: true as const } : {}),
      ...(taskSourceRepo ? { taskSourceRepo } : {}),
      ...(base ? { protectedBranches: [base] } : {}),
    };
  };

  const statusFacts = (id: string) => {
    const mission = dbApi.getMission(id);
    return {
      missionId: id,
      ownerUserId: mission?.owner_user_id ?? null,
      root: missionContext(id).root,
      agent: agentName,
      ...(mission ? { state: mission.status } : {}),
    };
  };

  // P16d-7: a mission fenced in a Windows worker account gets no git tool (git-run.ts).
  const workerAccount = (missionId: string) =>
    (missionFenceMechanism(missionId) === 'windows-account' ? { fenceMechanism: 'windows-account' as const } : {});

  const gitCtx = (missionId: string) => {
    const m = missionContext(missionId);
    return {
      env,
      ...workerAccount(missionId),
      ...(m.taskWorktree ? {
        taskWorktree: true as const,
        timonHome: realOrSelf(TIMON_HOME),
        ...(m.taskSourceRepo ? { taskSourceRepo: m.taskSourceRepo } : {}),
      } : {}),
    };
  };

  const readEffects: Record<string, ToolEffectFn> = {
    status: async (c) => statusEffect(c.target, c.input as StatusInput, { facts: statusFacts(c.missionId) }),
    file_read: async (c) => fileReadEffect(c.target, c.input as FileReadInput),
    file_list: async (c) => fileListEffect(c.target, c.input as FileListInput),
    git_status: (c) => gitValue(gitStatusEffect(c.target, c.input as GitStatusInput, gitCtx(c.missionId))),
    git_log: (c) => gitValue(gitLogEffect(c.target, c.input as GitLogInput, gitCtx(c.missionId))),
    git_diff: (c) => gitValue(gitDiffEffect(c.target, c.input as GitDiffInput, gitCtx(c.missionId))),
    // The owner is read now, from the mission row: a ref never crosses missions or owners.
    tool_result_get: async (c) => toolResultGetEffect(c.input as ToolResultGetInput, {
      missionId: c.missionId,
      ownerUserId: dbApi.getMission(c.missionId)?.owner_user_id ?? null,
      store: contextResultStore(),
    }),
  };
  const writeEffects: Record<string, ToolEffectFn> = createWriteEffects({ pathCheck });
  const gitWriteEffects: Record<string, ToolEffectFn> = createGitWriteEffects({
    env,
    protectedBranches: (id) => missionContext(id).protectedBranches ?? [],
    forMission: (id) => {
      const m = missionContext(id);
      if (!m.taskWorktree) return workerAccount(id);
      return {
        ...workerAccount(id),
        taskWorktree: true,
        timonHome: realOrSelf(TIMON_HOME),
        ...(m.taskSourceRepo ? { taskSourceRepo: m.taskSourceRepo } : {}),
      };
    },
  });
  const effects = (t: RegisteredTool): ToolEffectFn | undefined =>
    t.version === 1 ? writeEffects[t.name] ?? gitWriteEffects[t.name] ?? readEffects[t.name] : undefined;

  const executor = createExecutor({
    registry,
    effects,
    missionContext,
    pathCheck,
    journal: { record: journal.record, transition: journal.transition, redeem: journal.redeem, finish: journal.finish, get: journal.get },
    requestApproval: permissionApproval(opts.requestPermission, agentName),
    isUnattended: opts.isUnattended,
    hasWorktree: (id) => worktreeOf(id) !== null,
    emitEvent: (id, type, payload) => {
      const row = dbApi.insertEvent(id, type, payload);
      bus.publish({ kind: 'event', missionId: id, type, timestamp: row.timestamp, payload, id: row.id });
    },
    redact: redactText,
    isEnabled: hostToolsEnabled,
  });

  async function callTool(request: HostToolCallRequest, signal?: AbortSignal): Promise<HostToolResult> {
    const raw = request as unknown as Record<string, unknown> | null;
    if (!hostToolsEnabled()) return refusal(raw?.callId, 'unknown_tool', 'host tools are switched off');
    const parsed = callRequestSchema.safeParse(request);
    if (!parsed.success) {
      const where = parsed.error.issues.map((i) => `${i.path.join('.') || '(request)'}: ${i.code}`).join('; ');
      return refusal(raw?.callId, 'invalid_input', `host tool request: ${where}`);
    }
    const mission = dbApi.getMission(missionId);
    if (!mission) return refusal(parsed.data.callId, 'invalid_input', 'the mission no longer exists');
    const ownerUserId = mission.owner_user_id ?? null;
    try {
      const result = await executor.callTool({
        missionId,
        ownerUserId,
        callId: parsed.data.callId,
        tool: parsed.data.tool,
        version: parsed.data.version,
        schemaHash: parsed.data.schemaHash,
        input: parsed.data.input,
      }, signal);
      snapshotForModel(missionId, ownerUserId, result);
      return result;
    } catch (e) {
      // The journal says what happened; the driver must never see a rejection.
      console.warn(`[host-tools:${missionId.slice(0, 8)}] call failed: ${redactText((e as Error).message ?? String(e))}`);
      return refusal(parsed.data.callId, 'outcome_unknown', 'the call could not be completed');
    }
  }

  return { tools, callTool, history: () => journal.listForMission(missionId) };
}
