/**
 * P11 host tools — the executor (slice S5): `callTool`.
 *
 * One call, in this order:
 *   1. classify (pure) to build the envelope and its digest; a refusal before
 *      an envelope exists (unknown tool, bad input, path escape, no root) is
 *      returned without a journal row, so the agent may retry the same callId
 *      with a corrected input;
 *   2. journal `record` (received, digest). Same callId + same digest after
 *      the end returns the stored result; another digest is call_id_conflict;
 *   3. per-mission mutex (calls of one mission run one at a time; missions do
 *      not wait on each other). Inside it the row is read again (a parallel
 *      twin may have finished it) and the call is classified again;
 *   4. BLOCK -> blocked. ASK -> unattended mission or no worktree -> denied
 *      without a card, else one card through `requestApproval` with a unique
 *      tool_use_id (`approvalToolUseId(callId, 1)`), no remembered scopes;
 *      denied / expired -> denied. An approval carrying a changed input is
 *      digest_changed: updatedInput is never applied;
 *   5. right before the effect: classify again (path guard included) and
 *      compare the digest with the recorded one; any change voids the card;
 *   6. switch and (for ASK) unattended state read again -> approve (CAS with
 *      the row digest) -> redeem (one-time, committed before the effect) ->
 *      effect on the RESOLVED target -> finish with a redacted summary and the
 *      digest of the full output. Write effects also store the redacted output
 *      for replay; side-effect-free effects (status / read / git_read) leave
 *      result_output null and a same-callId retry re-runs the read.
 * SAFE and MONITOR skip the card but take the same approve -> redeem path;
 * MONITOR also emits a visible event before the effect.
 *
 * Every dependency is injected: S7 wires the daemon (journal on the shared
 * db, requestPermission, isAutonomousMission, insertEvent), tests drive fakes.
 * This module imports nothing from the daemon at runtime.
 */
import type { PermissionDecision, RequestInput } from '../permissions.js';
import { classify } from './classify.js';
import type { HostToolCallRow, HostToolJournal } from './journal.js';
import type { ToolRegistry } from './registry.js';
import {
  approvalToolUseId, canonicalJson, envelopeDigest, isTerminalState, sha256Hex,
  type ClassifyContext, type ClassifyOutcome, type JournalState, type PathCheck, type RegisteredTool,
  type ResolvedTarget, type TimonDataContext, type ToolCallEnvelope, type ToolCallRequest, type ToolEffect,
  type ToolError, type ToolErrorCode, type ToolResult, TOOL_ERROR_CODES, ToolEffectError,
} from './types.js';

/** Effects that only observe the host: their payload is not stored for replay. */
function isSideEffectFree(effect: ToolEffect): boolean {
  return effect === 'status' || effect === 'read' || effect === 'git_read';
}

/**
 * Audit summary for a side-effect-free call: sizes and flags only, never the
 * payload (file content, porcelain, diff, log subjects). Those would otherwise
 * land in result_summary even when result_output is null.
 */
function sideEffectFreeSummary(output: unknown): string {
  if (output !== null && typeof output === 'object' && !Array.isArray(output)) {
    const src = output as Record<string, unknown>;
    const meta: Record<string, unknown> = {};
    for (const key of ['encoding', 'truncated', 'bytesRead', 'ok'] as const) {
      if (key in src) meta[key] = src[key];
    }
    if (typeof src.content === 'string') meta.contentBytes = src.content.length;
    if (typeof src.porcelain === 'string') meta.porcelainBytes = src.porcelain.length;
    if (typeof src.diff === 'string') meta.diffBytes = src.diff.length;
    if (Array.isArray(src.entries)) meta.entryCount = src.entries.length;
    return canonicalJson(meta);
  }
  return '{"replay":"read"}';
}

// ---------------------------------------------------------------------------
// Contract with the wiring (S7) and the tools (S4/S6)

/** One card for one call. `cardInput` is what the person sees and what the approval covers. */
export interface ApprovalRequest {
  readonly missionId: string;
  /** `p11:<callId>:<n>`: never reused, so no cached decision answers a new card. */
  readonly toolUseId: string;
  /** `host_tool:<name>`: a name no shell or form rule of permissions.ts matches. */
  readonly toolName: string;
  readonly cardInput: unknown;
  readonly envelopeDigest: string;
  readonly signal?: AbortSignal;
}

export type ApprovalOutcome =
  | { readonly kind: 'allow'; readonly updatedInput?: unknown; readonly approvedBy?: string }
  | { readonly kind: 'deny'; readonly message: string }
  | { readonly kind: 'expired' };

/** What an effect is given: the parsed input and the resolved target, never the raw request. */
export interface EffectContext {
  readonly missionId: string;
  readonly callId: string;
  readonly input: unknown;
  readonly target: ResolvedTarget;
  /** The turn's signal (a Stop): an effect that waits on something ends with it. */
  readonly signal?: AbortSignal;
}

export type ToolEffectFn = (ctx: EffectContext) => Promise<unknown>;

/** The mission facts classify needs, minus the path guard (injected separately). */
export interface MissionContext {
  readonly root: string | null;
  readonly conversionMission: boolean;
  readonly protectedBranches?: readonly string[];
  /** Timon's data folder and the root's real path: classify blocks the folder as a credential. */
  readonly timonData?: TimonDataContext;
  /**
   * True when `root` is the task's `worktree_path`. Git metadata may then live
   * in the source repository outside the root; classify's TIMON_HOME exemption
   * applies only with this flag.
   */
  readonly taskWorktree?: boolean;
  /**
   * Absolute path of the task's source repository (agent cwd / createWorktree
   * `repoCwd`). Passed to git-run so metadata must belong to that repo.
   */
  readonly taskSourceRepo?: string;
}

export interface ExecutorDeps {
  readonly registry: ToolRegistry;
  /** The implementation of a registered tool; undefined = not callable (unknown_tool). */
  readonly effects: (tool: RegisteredTool) => ToolEffectFn | undefined;
  /** Read on every classification, so a change between card and effect is seen. */
  readonly missionContext: (missionId: string) => MissionContext;
  readonly pathCheck: PathCheck;
  readonly journal: Pick<HostToolJournal, 'record' | 'transition' | 'redeem' | 'finish' | 'get'>;
  /** Opens one card. Production: `permissionApproval(requestPermission, agent)`, never a gate with auto-allow. */
  readonly requestApproval: (request: ApprovalRequest) => Promise<ApprovalOutcome>;
  /** True when nobody watches the mission (production: isAutonomousMission). */
  readonly isUnattended: (missionId: string) => boolean;
  /** True when the mission runs in its own worktree (a chat cwd is not one). */
  readonly hasWorktree: (missionId: string) => boolean;
  /** A visible event in the mission thread (MONITOR). A throw is ignored. */
  readonly emitEvent: (missionId: string, type: string, payload: unknown) => void;
  /** Removes secrets from text before it is stored or returned as an error. */
  readonly redact: (text: string) => string;
  /**
   * The host tools switch, read again right before each effect: a call that
   * waited in the mission queue while it was turned off never starts.
   * Absent = always on (tests without a switch).
   */
  readonly isEnabled?: () => boolean;
}

export interface HostToolExecutor {
  callTool(request: ToolCallRequest, signal?: AbortSignal): Promise<ToolResult>;
}

export const MONITOR_EVENT_TYPE = 'host_tool_monitor';
const CARD_TOOL_PREFIX = 'host_tool:';
const SUMMARY_MAX = 2000;

// ---------------------------------------------------------------------------
// Production adapter for permissions.ts

/** Start of the deny permissions.ts sends when an autonomous card times out (`autoTimeoutPending`). */
const AUTO_TIMEOUT_PREFIX = 'Permission not granted within the allotted time';

/**
 * Wraps `requestPermission` (not `sessionPermissionGate`): no developer
 * auto-allow, no conversion pre-check (classify blocks that), and neither
 * `timonScopes` nor `scopes`, so no remembered "session"/"always" rule can
 * answer and the card offers "this once" only.
 */
export function permissionApproval(
  requestPermission: (input: RequestInput) => Promise<PermissionDecision>,
  agent: string,
): ExecutorDeps['requestApproval'] {
  return async (r) => {
    const input: RequestInput = {
      mission_id: r.missionId,
      agent,
      tool_name: r.toolName,
      input: r.cardInput,
      tool_use_id: r.toolUseId,
      retireAtOnce: true,
      ...(r.signal ? { signal: r.signal } : {}),
    };
    const decision = await requestPermission(input);
    if (decision.behavior === 'allow') {
      return decision.updatedInput === undefined
        ? { kind: 'allow', approvedBy: 'card' }
        : { kind: 'allow', updatedInput: decision.updatedInput, approvedBy: 'card' };
    }
    if (decision.message.startsWith(AUTO_TIMEOUT_PREFIX)) return { kind: 'expired' };
    return { kind: 'deny', message: decision.message };
  };
}

// ---------------------------------------------------------------------------
// Executor

function err(callId: string, state: JournalState, code: ToolErrorCode, message: string, ruleId?: string): ToolResult {
  const error: ToolError = ruleId ? { code, message, ruleId: ruleId as ToolError['ruleId'] } : { code, message };
  return { ok: false, callId, state, error };
}

function isErrorCode(code: string | null): code is ToolErrorCode {
  return code !== null && (TOOL_ERROR_CODES as readonly string[]).includes(code);
}

/** Where a refusal that has no envelope yet would end: escapes are blocked, the rest failed. */
function refusalState(code: ToolErrorCode): 'blocked' | 'failed' {
  return code === 'path_escape' || code === 'no_worktree' ? 'blocked' : 'failed';
}

/**
 * The stored outcome of a finished call: no second card, no second effect.
 * Succeeded rows with null result_output are side-effect-free reads; the
 * caller re-runs them instead of using this helper.
 */
function storedResult(row: HostToolCallRow): ToolResult {
  if (row.state === 'succeeded') {
    // The redacted output in its original shape: the same value the first call returned.
    if (row.result_output !== null) {
      try {
        return { ok: true, callId: row.call_id, state: 'succeeded', output: JSON.parse(row.result_output) as unknown };
      } catch { /* a damaged row: say so rather than hand back another shape */ }
    }
    return err(row.call_id, 'succeeded', 'outcome_unknown', `call ${row.call_id} succeeded but its output is not stored`);
  }
  const code = isErrorCode(row.error_code) ? row.error_code : row.state === 'unknown' ? 'outcome_unknown' : 'execution_failed';
  return err(row.call_id, row.state, code, `call ${row.call_id} already ended: ${row.state}`);
}

/** What the person is shown and approves: the parsed input and the resolved target, bound to the digest. */
function cardInputOf(env: ToolCallEnvelope, digest: string): unknown {
  return {
    tool: env.tool,
    version: env.version,
    input: env.input,
    root: env.target.root,
    paths: env.target.paths,
    refs: env.target.refs,
    pathspecs: env.target.pathspecs,
    digest,
  };
}

export function createExecutor(deps: ExecutorDeps): HostToolExecutor {
  const { journal } = deps;
  /** Tail of each mission's queue; deleted when the last waiter leaves. */
  const tails = new Map<string, Promise<void>>();

  async function serial<T>(missionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = tails.get(missionId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => mine);
    tails.set(missionId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(missionId) === tail) tails.delete(missionId);
    }
  }

  const classifyNow = (request: ToolCallRequest): ClassifyOutcome => {
    const m = deps.missionContext(request.missionId);
    const ctx: ClassifyContext = {
      root: m.root,
      conversionMission: m.conversionMission,
      ...(m.protectedBranches ? { protectedBranches: m.protectedBranches } : {}),
      ...(m.timonData ? { timonData: m.timonData } : {}),
      checkPaths: deps.pathCheck,
    };
    return classify(deps.registry, request, ctx);
  };

  const safeRedact = (text: string): string => {
    let out: string;
    try { out = deps.redact(text); } catch { return '[redaction failed]'; }
    return out.length <= SUMMARY_MAX ? out : out.slice(0, SUMMARY_MAX);
  };

  /** Every string in the output redacted, the shape kept: what the agent gets, first call and replay alike. */
  const redactOutput = (value: unknown): unknown => {
    if (typeof value === 'string') return deps.redact(value);
    if (Array.isArray(value)) return value.map(redactOutput);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactOutput(v)]));
    }
    return value;
  };

  const enabled = (): boolean => {
    try { return deps.isEnabled ? deps.isEnabled() : true; } catch { return false; }
  };

  /** Ends a refused call in the journal and returns the refusal. */
  const refuse = (
    request: ToolCallRequest, state: 'denied' | 'blocked' | 'failed', code: ToolErrorCode, message: string, ruleId?: string,
  ): ToolResult => {
    const safe = safeRedact(message);
    journal.finish(request.missionId, request.callId, state, null, safe, code);
    return err(request.callId, state, code, safe, ruleId);
  };

  async function underMutex(request: ToolCallRequest, digest: string, signal?: AbortSignal): Promise<ToolResult> {
    const { missionId, callId } = request;
    const row = journal.get(missionId, callId);
    if (!row) return err(callId, 'failed', 'execution_failed', 'journal row vanished');
    if (row.digest !== digest) return err(callId, row.state, 'call_id_conflict', `call ${callId} was recorded with another digest`);
    // A parallel twin with the same callId finished it while this one queued.
    if (isTerminalState(row.state)) {
      if (row.state === 'succeeded' && row.result_output === null) {
        const t = deps.registry.get(request.tool, request.version);
        if (t && isSideEffectFree(t.effect)) return replaySideEffectFree(request);
      }
      return storedResult(row);
    }
    if (row.state !== 'received') {
      // Another process holds it, or a daemon stopped before it ran.
      return err(callId, row.state, 'outcome_unknown', `call ${callId} is already in progress (${row.state})`);
    }

    // Classify again under the mutex: the mission may have changed while queued.
    const cl = classifyNow(request);
    if (!cl.ok) return refuse(request, refusalState(cl.error.code), cl.error.code, cl.error.message, cl.error.ruleId);
    if (envelopeDigest(cl.envelope) !== digest) return refuse(request, 'denied', 'digest_changed', 'the call changed while it was queued');
    if (cl.class === 'BLOCK') return refuse(request, 'blocked', 'blocked', `${cl.envelope.tool} is blocked by ${cl.ruleId}`, cl.ruleId);

    const tool = deps.registry.get(request.tool, request.version)!;
    const effect = deps.effects(tool);
    if (!effect) return refuse(request, 'failed', 'unknown_tool', `${tool.name}@${tool.version} has no implementation`);

    let approvedBy: string;
    let from: JournalState = 'received';
    if (cl.class === 'ASK') {
      if (deps.isUnattended(missionId)) {
        return refuse(request, 'denied', 'unattended_denied', `${tool.name} needs a person's approval and nobody watches this mission`, cl.ruleId);
      }
      if (!deps.hasWorktree(missionId)) {
        return refuse(request, 'denied', 'no_worktree', `${tool.name} needs approval and runs only in a mission worktree`, cl.ruleId);
      }
      if (!journal.transition(missionId, callId, 'received', 'awaiting_approval')) {
        return err(callId, 'received', 'outcome_unknown', `call ${callId} changed state before its card`);
      }
      from = 'awaiting_approval';
      const cardInput = cardInputOf(cl.envelope, digest);
      let outcome: ApprovalOutcome;
      try {
        outcome = await deps.requestApproval({
          missionId,
          toolUseId: approvalToolUseId(callId, 1),
          toolName: `${CARD_TOOL_PREFIX}${tool.name}`,
          cardInput,
          envelopeDigest: digest,
          ...(signal ? { signal } : {}),
        });
      } catch {
        return refuse(request, 'denied', 'denied', 'the approval card could not be opened');
      }
      if (outcome.kind === 'expired') return refuse(request, 'denied', 'approval_expired', 'the approval card timed out');
      if (outcome.kind === 'deny') return refuse(request, 'denied', 'denied', outcome.message || 'denied');
      // updatedInput is never applied: an approval for anything but what was shown is void.
      if (outcome.updatedInput !== undefined && canonicalJson(outcome.updatedInput) !== canonicalJson(cardInput)) {
        return refuse(request, 'denied', 'digest_changed', 'the approval carried a different input');
      }
      approvedBy = outcome.approvedBy ?? 'card';

      // Right before the effect: the target (junctions, files) may have changed while the card was open.
      const again = classifyNow(request);
      if (!again.ok) return refuse(request, 'denied', again.error.code, again.error.message, again.error.ruleId);
      if (again.class === 'BLOCK') return refuse(request, 'denied', 'blocked', `${tool.name} is blocked by ${again.ruleId}`, again.ruleId);
      if (envelopeDigest(again.envelope) !== digest) return refuse(request, 'denied', 'digest_changed', 'the call changed after it was approved');
    } else {
      approvedBy = `class:${cl.class}`;
    }

    // Right before the effect: a call that waited in the queue (or on its card)
    // must not start once host tools are off or nobody watches any more.
    if (!enabled()) return refuse(request, 'denied', 'denied', 'host tools were switched off before the call started');
    if (cl.class === 'ASK' && deps.isUnattended(missionId)) {
      return refuse(request, 'denied', 'unattended_denied', `${tool.name} needs a person's approval and nobody watches this mission any more`, cl.ruleId);
    }

    if (!journal.transition(missionId, callId, from, 'approved', { approval_digest: digest, approved_by: approvedBy })) {
      return err(callId, from, 'outcome_unknown', `call ${callId} changed state before approval`);
    }
    // One-time consumption, committed before the effect.
    const redeemed = journal.redeem(missionId, callId, digest);
    if (!redeemed.ok) {
      const code: ToolErrorCode = redeemed.code === 'digest_changed' ? 'digest_changed' : 'already_consumed';
      return refuse(request, 'denied', code, `approval not redeemable: ${redeemed.code}`);
    }

    if (cl.class === 'MONITOR') {
      try {
        deps.emitEvent(missionId, MONITOR_EVENT_TYPE, {
          call_id: callId, tool: tool.name, version: tool.version, effect: tool.effect,
          paths: cl.envelope.target.paths, refs: cl.envelope.target.refs,
        });
      } catch { /* the journal holds the record; a lost event must not stop the call */ }
    }

    let output: unknown;
    try {
      output = await effect({ missionId, callId, input: cl.envelope.input, target: cl.envelope.target, ...(signal ? { signal } : {}) });
    } catch (e) {
      // A tool may name the code (digest_changed, blocked); anything else is execution_failed.
      const typed = e instanceof ToolEffectError && isErrorCode(e.code) ? e : null;
      const code: ToolErrorCode = typed ? typed.code : 'execution_failed';
      const message = safeRedact(`${tool.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      journal.finish(missionId, callId, 'failed', null, message, code);
      return err(callId, 'failed', code, message, typed?.ruleId);
    }
    let serialized: string;
    try { serialized = canonicalJson(output ?? null); } catch { serialized = 'null'; }
    // The agent gets the redacted output. Write effects store it for replay;
    // side-effect-free tools leave result_output null so a retry re-reads.
    let returned: unknown;
    let stored: string;
    try {
      returned = redactOutput(JSON.parse(serialized) as unknown);
      stored = canonicalJson(returned);
    } catch {
      returned = null;
      stored = 'null';
    }
    const free = isSideEffectFree(tool.effect);
    const summary = free ? safeRedact(sideEffectFreeSummary(returned)) : safeRedact(stored);
    const persistOutput = free ? null : stored;
    journal.finish(missionId, callId, 'succeeded', sha256Hex(serialized), summary, null, persistOutput);
    return { ok: true, callId, state: 'succeeded', output: returned };
  }

  /** Fresh read for a succeeded side-effect-free call whose result_output was not stored. */
  async function replaySideEffectFree(request: ToolCallRequest): Promise<ToolResult> {
    const cl = classifyNow(request);
    if (!cl.ok) {
      return err(request.callId, refusalState(cl.error.code), cl.error.code, cl.error.message, cl.error.ruleId);
    }
    if (cl.class === 'BLOCK') {
      return err(request.callId, 'blocked', 'blocked', `${cl.envelope.tool} is blocked by ${cl.ruleId}`, cl.ruleId);
    }
    const tool = deps.registry.get(request.tool, request.version);
    if (!tool || !isSideEffectFree(tool.effect)) {
      return err(request.callId, 'succeeded', 'outcome_unknown', `call ${request.callId} succeeded but its output is not stored`);
    }
    const effect = deps.effects(tool);
    if (!effect) return err(request.callId, 'failed', 'unknown_tool', `${tool.name}@${tool.version} has no implementation`);
    if (!enabled()) return err(request.callId, 'denied', 'denied', 'host tools were switched off before the call started');
    let output: unknown;
    try {
      output = await effect({
        missionId: request.missionId,
        callId: request.callId,
        input: cl.envelope.input,
        target: cl.envelope.target,
      });
    } catch (e) {
      const typed = e instanceof ToolEffectError && isErrorCode(e.code) ? e : null;
      const code: ToolErrorCode = typed ? typed.code : 'execution_failed';
      const message = safeRedact(`${tool.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      return err(request.callId, 'failed', code, message, typed?.ruleId);
    }
    let returned: unknown;
    try {
      const serialized = canonicalJson(output ?? null);
      returned = redactOutput(JSON.parse(serialized) as unknown);
    } catch {
      returned = null;
    }
    return { ok: true, callId: request.callId, state: 'succeeded', output: returned };
  }

  function terminalReply(request: ToolCallRequest, row: HostToolCallRow): Promise<ToolResult> | ToolResult {
    if (row.state === 'succeeded' && row.result_output === null) {
      const tool = deps.registry.get(request.tool, request.version);
      if (tool && isSideEffectFree(tool.effect)) {
        return serial(request.missionId, () => replaySideEffectFree(request));
      }
    }
    return storedResult(row);
  }

  async function callTool(request: ToolCallRequest, signal?: AbortSignal): Promise<ToolResult> {
    const first = classifyNow(request);
    if (!first.ok) {
      return err(request.callId, refusalState(first.error.code), first.error.code, first.error.message, first.error.ruleId);
    }
    const digest = envelopeDigest(first.envelope);
    const rec = journal.record(request.missionId, request.callId, digest, {
      tool: first.envelope.tool, version: first.envelope.version, class: first.class, rule: first.ruleId,
    });
    if (!rec.ok) return err(request.callId, rec.row.state, 'call_id_conflict', `call ${request.callId} was recorded with another digest`);
    if (isTerminalState(rec.row.state)) return terminalReply(request, rec.row);
    return serial(request.missionId, () => underMutex(request, digest, signal));
  }

  return { callTool };
}
