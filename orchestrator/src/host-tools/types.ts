/**
 * P11 host tool executor — the contract (slice S0).
 *
 * Every other host-tools module builds on these types: the registry (S1), the
 * path guard (S2), the journal (S3), the tools (S4/S6), the executor (S5) and
 * the wiring (S7). This file holds no state and imports nothing from the
 * daemon (no db), so any module and any test may load it.
 *
 * Vocabulary:
 *   - a ToolDefinition is what a tool declares once (name, version, strict
 *     zod input schema, effect, registered class);
 *   - a ToolCallRequest is what an agent asks for one call;
 *   - a ToolCallEnvelope is the request after classification: parsed input,
 *     resolved target and the rule version. Its digest is what an approval
 *     covers and what the journal stores, so any change to it after an
 *     approval voids that approval.
 */
import { createHash } from 'node:crypto';
import type { z } from 'zod';

// ---------------------------------------------------------------------------
// Classes

/**
 * How a call may run, weakest first:
 *   - SAFE: runs, journaled;
 *   - MONITOR: runs, journaled, plus a visible event in the mission thread;
 *   - ASK: one card per call, never remembered, never auto-allowed;
 *   - BLOCK: never runs.
 */
export const TOOL_CLASSES = ['SAFE', 'MONITOR', 'ASK', 'BLOCK'] as const;
export type ToolClass = (typeof TOOL_CLASSES)[number];

const CLASS_RANK: Readonly<Record<ToolClass, number>> = { SAFE: 0, MONITOR: 1, ASK: 2, BLOCK: 3 };

/** The stricter of two classes. The effective class of a call is the fold of this over every rule. */
export function stricterClass(a: ToolClass, b: ToolClass): ToolClass {
  return CLASS_RANK[b] > CLASS_RANK[a] ? b : a;
}

/** True when `a` is strictly stricter than `b`. */
export function isStricter(a: ToolClass, b: ToolClass): boolean {
  return CLASS_RANK[a] > CLASS_RANK[b];
}

// ---------------------------------------------------------------------------
// Effects

/**
 * What a tool does to the host. Required on every definition: a tool that
 * does not say what it does does not compile (see types.contract-check.ts).
 *   - status: reads Timon's own state only (no file, no git, no model call);
 *   - read / write / delete: a file under the mission root;
 *   - git_read: a read-only git command (status, log, diff);
 *   - git_write: a git command that changes the repository (add, commit);
 *   - daemon_route: one of the daemon's own REST routes, called under a token of the
 *     mission (P13 S8, the General's tools): no file, no git; the route's own gates decide.
 *     Not side-effect-free: its output is stored, a retry with the same callId replays it.
 * `delete` is at least ASK, whatever the registration says.
 */
export const TOOL_EFFECTS = ['status', 'read', 'write', 'delete', 'git_read', 'git_write', 'daemon_route'] as const;
export type ToolEffect = (typeof TOOL_EFFECTS)[number];

// ---------------------------------------------------------------------------
// Definitions

/**
 * What a call touches, as the tool reads it from its (already validated)
 * input. Every field is raw, as the agent wrote it; the path guard resolves
 * `paths`, the BLOCK rules read all three. A tool that touches a file but
 * leaves it out of `paths` defeats the path guard: list every one.
 */
export interface RequestedTarget {
  /** Files or directories, relative to the mission root or absolute. */
  readonly paths?: readonly string[];
  /** Git refs or refspecs the call writes to (branch names, refspecs like `HEAD:<b>`, `+<b>`). A protected one is BLOCK. */
  readonly refs?: readonly string[];
  /** Arguments git reads as pathspecs (git_add): wildcards, `.`, `:(magic)` and options are BLOCK. */
  readonly pathspecs?: readonly string[];
}

/** A strict zod object: unknown fields are an error, never stripped. The registry checks it. */
export type ToolInputSchema = z.ZodObject;

export interface ToolDefinition<S extends ToolInputSchema = ToolInputSchema> {
  /** Stable snake_case name the agent calls (`file_read`). */
  readonly name: string;
  /** Positive integer; a change to the input schema or the effect is a new version. */
  readonly version: number;
  /** One or two sentences for the agent. */
  readonly description: string;
  /** Strict (`z.strictObject`) input schema; its JSON Schema hash binds every call. */
  readonly input: S;
  /** Required: what the tool does to the host. */
  readonly effect: ToolEffect;
  /** Registered class; the effective class is never weaker (rules only tighten). */
  readonly class: ToolClass;
  /** What a call touches. Omit only for an effect that touches nothing (`status`). */
  readonly target?: (input: z.output<S>) => RequestedTarget;
}

/** A definition as the registry holds it: plus the hash of its input JSON Schema. */
export interface RegisteredTool extends ToolDefinition {
  readonly schemaHash: string;
}

// ---------------------------------------------------------------------------
// Calls

/** One call as the agent asks it, before anything is checked. */
export interface ToolCallRequest {
  readonly missionId: string;
  /** Owner of the mission; part of the digest so an approval never crosses owners. */
  readonly ownerUserId: string | null;
  /** Agent-chosen idempotency key, unique per mission. Same id + same digest = same call. */
  readonly callId: string;
  readonly tool: string;
  readonly version: number;
  /** The schema hash the agent was shown in `tools`; a mismatch is refused. */
  readonly schemaHash: string;
  readonly input: unknown;
}

/** What a call resolves to on the host: the mission root and every path, resolved by the path guard. */
export interface ResolvedTarget {
  /** Absolute mission root (worktree), or null for a tool that touches no file. */
  readonly root: string | null;
  /** Resolved absolute paths, in the order of `RequestedTarget.paths`. */
  readonly paths: readonly string[];
  readonly refs: readonly string[];
  readonly pathspecs: readonly string[];
}

/** The request after classification: what an approval covers, digest included. */
export interface ToolCallEnvelope {
  readonly missionId: string;
  readonly ownerUserId: string | null;
  readonly callId: string;
  readonly tool: string;
  readonly version: number;
  readonly schemaHash: string;
  /** The input as the schema parsed it (never the raw request input). */
  readonly input: unknown;
  readonly effect: ToolEffect;
  readonly target: ResolvedTarget;
  /** Version of the classification rules that judged it; a rule change voids old approvals. */
  readonly ruleVersion: string;
}

/** Deterministic JSON: keys sorted at every level. Local so this file imports no daemon module. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Digest of the whole envelope: tool, version, schema hash, parsed input,
 * resolved target and root, rule version, mission and owner. `requestDigest`
 * (permissions.ts) covers only name + input; this one is what the journal
 * stores and what an approval is checked against before the effect.
 */
export function envelopeDigest(env: ToolCallEnvelope): string {
  return sha256Hex(canonicalJson({
    missionId: env.missionId,
    ownerUserId: env.ownerUserId,
    callId: env.callId,
    tool: env.tool,
    version: env.version,
    schemaHash: env.schemaHash,
    input: env.input ?? null,
    effect: env.effect,
    target: env.target,
    ruleVersion: env.ruleVersion,
  }));
}

/**
 * The tool_use_id of the n-th card opened for a call. Permissions cache
 * decisions by (mission, tool_use_id, digest), so each card gets its own id
 * and an old answer never serves a new card. The right to run comes only from
 * consuming the approval once in the journal, never from this id.
 */
export function approvalToolUseId(callId: string, attempt: number): string {
  return `p11:${callId}:${attempt}`;
}

// ---------------------------------------------------------------------------
// Errors and results

/**
 * Stable error codes: agents and tests match on these, never on messages.
 *   unknown_tool          no tool with that name and version
 *   invalid_input         input failed the strict schema (unknown field included)
 *   schema_hash_mismatch  the agent's schema hash is not the registered one
 *   no_worktree           the call touches files but the mission has no root
 *   path_escape           a path resolves outside the mission root
 *   blocked               a BLOCK rule or a BLOCK registration
 *   denied                the person (or the gate) refused the card
 *   unattended_denied     ASK in a mission nobody watches: refused, no card
 *   approval_expired      the card timed out
 *   digest_changed        the envelope changed between approval and effect
 *   call_id_conflict      same call id, different digest
 *   already_consumed      the approval was already used once
 *   execution_failed      the tool ran and failed
 *   outcome_unknown       the daemon stopped while the call ran (swept)
 */
export const TOOL_ERROR_CODES = [
  'unknown_tool',
  'invalid_input',
  'schema_hash_mismatch',
  'no_worktree',
  'path_escape',
  'blocked',
  'denied',
  'unattended_denied',
  'approval_expired',
  'digest_changed',
  'call_id_conflict',
  'already_consumed',
  'execution_failed',
  'outcome_unknown',
] as const;
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export interface ToolError {
  readonly code: ToolErrorCode;
  /** Human-readable, never carries file contents or secrets. */
  readonly message: string;
  /** The classification rule behind a refusal, when one applies. */
  readonly ruleId?: string;
}

/**
 * What an effect throws to end a call with a specific code instead of
 * `execution_failed` (a target that changed after approval is
 * `digest_changed`, a protected branch found at the effect is `blocked`).
 * The message is shown and journaled: never put file contents in it.
 */
export class ToolEffectError extends Error {
  constructor(readonly code: ToolErrorCode, message: string, readonly ruleId?: RuleId) {
    super(message);
    this.name = 'ToolEffectError';
  }
}

export type ToolResult =
  | { readonly ok: true; readonly callId: string; readonly state: 'succeeded'; readonly output: unknown }
  | { readonly ok: false; readonly callId: string; readonly state: JournalState; readonly error: ToolError };

// ---------------------------------------------------------------------------
// Classification

/**
 * Rule ids returned by classify, in evaluation order. `registered` means the
 * tool's own class won; any other id names the rule that made it stricter.
 */
export const RULE_IDS = [
  'block.conversion_mission',
  'block.protected_branch',
  'block.add_all',
  'block.git_dir',
  'block.credential_file',
  'delete_needs_ask',
  'registered',
] as const;
export type RuleId = (typeof RULE_IDS)[number];

/** Outcome of the path guard for one call. Injected into classify; S2 builds the real one. */
export type PathCheckResult =
  | { readonly ok: true; readonly resolved: readonly string[] }
  | { readonly ok: false; readonly detail: string };

/** (raw paths, absolute root) -> resolved paths, or the first escape. Must never throw for bad input. */
export type PathCheck = (paths: readonly string[], root: string) => PathCheckResult;

export interface ClassifyContext {
  /** The mission's root (worktree), or null when it has none. */
  readonly root: string | null;
  /** True for a browser-recording conversion mission (users/conversion-mission.ts). */
  readonly conversionMission: boolean;
  /** Branches no tool may write to, on top of main/master. */
  readonly protectedBranches?: readonly string[];
  readonly checkPaths: PathCheck;
  /**
   * Timon's own data folder (TIMON_HOME, real path) and the mission root's real
   * path. Every path inside the home is a credential (daemon token, vault key,
   * database), except (a) inside WORKSPACE_DIR (`workspaceDir`) and (b) inside
   * a task worktree root (`taskWorktree`) that itself lies below the home.
   */
  readonly timonData?: TimonDataContext;
}

export interface TimonDataContext {
  readonly home: string;
  readonly realRoot: string | null;
  /**
   * Real path of WORKSPACE_DIR (`TIMON_HOME/workspace`). Agent working folders
   * live here (e.g. `workspace/home`); they are not Timon credentials.
   */
  readonly workspaceDir?: string;
  /**
   * True only when the mission root is the task's `worktree_path`. A chat
   * rooted under TIMON_HOME (e.g. browser-profiles) must not get this flag.
   */
  readonly taskWorktree?: boolean;
}

export type ClassifyOutcome =
  | { readonly ok: true; readonly class: ToolClass; readonly ruleId: RuleId; readonly envelope: ToolCallEnvelope }
  | { readonly ok: false; readonly error: ToolError };

// ---------------------------------------------------------------------------
// Journal states

/**
 * Life of one call in the journal (host_tool_calls.state):
 *   received -> awaiting_approval (ASK) | approved (SAFE/MONITOR) | blocked | denied | failed
 *   awaiting_approval -> approved | denied (refused, expired, unattended)
 *   approved -> running (the single consumption, CAS + consumed_at) | denied | blocked
 *   running -> succeeded | failed | unknown (daemon stopped mid-call)
 * The last five are terminal. `running` is entered only from `approved`, so
 * every effect has exactly one consumed approval behind it.
 */
export const JOURNAL_STATES = [
  'received',
  'awaiting_approval',
  'approved',
  'running',
  'succeeded',
  'failed',
  'denied',
  'blocked',
  'unknown',
] as const;
export type JournalState = (typeof JOURNAL_STATES)[number];

export const JOURNAL_TRANSITIONS: Readonly<Record<JournalState, readonly JournalState[]>> = Object.freeze({
  received: ['awaiting_approval', 'approved', 'blocked', 'denied', 'failed'],
  awaiting_approval: ['approved', 'denied'],
  approved: ['running', 'denied', 'blocked'],
  running: ['succeeded', 'failed', 'unknown'],
  succeeded: [],
  failed: [],
  denied: [],
  blocked: [],
  unknown: [],
});

export function canTransition(from: JournalState, to: JournalState): boolean {
  return JOURNAL_TRANSITIONS[from].includes(to);
}

export function isTerminalState(state: JournalState): boolean {
  return JOURNAL_TRANSITIONS[state].length === 0;
}
