/**
 * P13 General S0 — shared types and constants (design §0.1, Kap. 2–6; Kap. 11/12 overrides).
 * Pure types only; no runtime I/O.
 */

// --- Surface / mode / turns (Kap. 2, §2.2 v5 adds merged + uncertain) ---

export type Surface = 'desktop' | 'mobile' | 'voice' | 'cli' | 'telegram';

export type GeneralMode = 'off' | 'shadow' | 'on';

export type TurnKind = 'person' | 'system';

/** How a person's turn reaches the General: a new message, or a redirect of the running turn (Kap. 2 step 5). */
export type TurnMode = 'message' | 'steer';

/** §2.2 v5: `merged` and `uncertain` added to the Kap. 2 list. */
export type TurnState =
  | 'reserved'
  | 'linked'
  | 'delivered'
  | 'answered'
  | 'cancelled'
  | 'failed'
  | 'merged'
  | 'uncertain';

// --- Plan states / steps / scope (Kap. 3) ---

export const PLAN_STATES = [
  'draft',
  'researched',
  'approved',
  'running',
  'verified',
  'done',
  'blocked',
  'failed',
] as const;

export type PlanState = (typeof PLAN_STATES)[number];

export type StepKind = 'code' | 'research' | 'doc' | 'chore';

export interface PlanStep {
  readonly id: string;
  readonly title: string;
  readonly kind: StepKind;
  /** Project slug; required for `code` (part of scope). */
  readonly repo: string | null;
  /** Canonical realpath of the project row; daemon-resolved. */
  readonly repoPath: string | null;
  /** Target/base branch; required for `code` (part of scope). */
  readonly targetBranch: string | null;
  /** HEAD of targetBranch when inventory was recorded. */
  readonly baseSha: string | null;
  /** Affected path patterns; empty = whole repo (part of scope). */
  readonly paths: readonly string[];
  /** Executing agent; cfg.cwd must equal repoPath. */
  readonly agentName: string | null;
  /** Required, min. 10 characters, testable wording. */
  readonly acceptance: string;
  /** Step ids; cycles are rejected. */
  readonly dependsOn: readonly string[];
  /** Person-only override from the plan view. */
  readonly userOverride: { backend: string; model: string | null } | null;
  /** Set when approved. */
  readonly taskId: string | null;
}

export interface PlanScope {
  readonly goal: string;
  readonly repos: readonly {
    repo: string;
    targetBranch: string;
    paths: readonly string[];
  }[];
  /** Foreign packages/sources the plan intends to adopt (empty allowed). */
  readonly dependencies: readonly string[];
}

export interface Plan {
  readonly id: string;
  readonly generalId: string;
  readonly goal: string;
  readonly state: PlanState;
  /** Optimistic lock; +1 on every edit and every gate re-run. */
  readonly version: number;
  /** Hash of evidence ids that passed the gate for this version. */
  readonly evidenceSetId: string | null;
  readonly scope: PlanScope;
  readonly scopeDigest: string;
  readonly steps: readonly PlanStep[];
  readonly blockedReason: string | null;
  readonly followsPlanId: string | null;
}

/** Fields `revise` may apply before bumping version and clearing evidence. */
/** Scope and digest are derived in `revise`, never supplied; dependencies are the scope input. */
export type PlanEdit = Partial<
  Pick<Plan, 'goal' | 'steps' | 'blockedReason' | 'followsPlanId'> & { dependencies: readonly string[] }
>;

// --- Evidence / gate (Kap. 4) ---

export type EvidenceKind = 'memory' | 'inventory' | 'upstream' | 'license';

export interface Evidence {
  readonly id: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly kind: EvidenceKind;
  /** Repo (inventory) or dependency (license); unused kinds may be empty. */
  readonly subject: string;
  readonly scopeDigest: string;
  readonly headSha: string | null;
  readonly payload: unknown;
  readonly digest: string;
  readonly recordedBy: string;
  readonly createdAt: number;
}

export type GateRefusal = {
  ok: false;
  missing: readonly ('memory' | 'inventory' | 'upstream' | 'license' | 'acceptance')[];
  uncovered: readonly string[];
  stale: readonly string[];
  detail: string;
};

/** Success or refusal from `planGate` (§0.1 / Kap. 4: success carries evidenceSetId). */
export type GateResult =
  | { ok: true; evidenceIds: readonly string[]; evidenceSetId: string }
  | GateRefusal;

// --- Quota / worker choice (Kap. 5) ---

export type QuotaState = 'open' | 'tight' | 'reserve' | 'dry' | 'unknown';

export interface QuotaReading {
  backend: string;
  accountId: string | null;
  state: QuotaState;
  maxUtilization: number | null;
  window: string | null;
  resetsAt: string | null;
  observedAt: number | null;
}

export type ChoiceSource = 'user' | 'general';

/** Producer backend/model pair used for independence checks (Kap. 5 / 6). */
export interface ProducerRun {
  readonly backend: string;
  readonly model: string | null;
}

/**
 * Result of P15 `independentReviewRoute` (review-independence.ts:67, c1b26d4b), mirrored here
 * because S0 may not import P15; P15 hands it in through a function parameter.
 */
export type ReviewRoute =
  | { ok: true; backend: string; model: string | null; switched: boolean }
  | { ok: false; reason: string; builders: string; cause: 'unknown' | 'none' };

export interface WorkerChoice {
  backend: string;
  model: string | null;
  rule: string;
  reason: string;
  source: ChoiceSource;
  quota: QuotaReading;
  independent: boolean | null;
}

// --- Progress (Kap. 6) ---

export type ProgressPhase = 'researched' | 'approved' | 'built' | 'verified';

// --- Decision (Kap. 3.3 / §0.1 decidePlan) ---

export interface DecisionRequest {
  readonly decision: 'approve' | 'reject';
  readonly version: number;
  readonly evidenceSetId: string;
  readonly idemKey: string;
}

export type DecisionOutcome =
  | { kind: 'shadow_record' }
  | { kind: 'reject' }
  | { kind: 'approve' }
  | { kind: 'replay' }
  | { kind: 'already_decided'; decision: 'approve' | 'reject' }
  | { kind: 'plan_changed' }
  | { kind: 'not_executable' };

// --- Turn reduce (Kap. 2.2 / §0.1 turn-state) ---

export type TurnEvent =
  | { type: 'reserve' }
  | { type: 'link' }
  | { type: 'mission_row' }
  | { type: 'launch_started' }
  | { type: 'user_event' }
  | { type: 'turn_complete'; outcome?: string | null }
  | { type: 'retry_scheduled' }
  /** `into`: the turn id this one is merged into (`general_turns.merged_into`). */
  | { type: 'steer_native'; into?: string }
  | { type: 'steer_queued' }
  /** Written by the caller BEFORE it sends a native steer for this reserved turn. */
  | { type: 'steer_send_started' }
  | { type: 'restart' };

export type TurnAction = 'deliver' | 'wait' | 'resume' | 'mark_uncertain' | 'none';
