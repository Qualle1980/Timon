import { composePrompt } from './prompt-presentation.js';
/**
 * Wake-loop: wakes the orchestrator (TIMON.main / _main) at the right time.
 *
 * Problem solved: the orchestrator is fire-and-forget — it creates tasks
 * then its mission dies. `notifyParentOnComplete` (agent.ts) already queues
 * recaps in its inbox, but NOTHING wakes it to read them → messages
 * pile up on a dead agent. This module listens on the bus and re-spawns
 * the orchestrator (resuming ITS session, hence its plan context) when:
 *
 *   - `task_blocked`      → near-immediate wake with the blockage recap.
 *                           The orchestrator then decides (re-queue, reassign,
 *                           spawn a diagnostic coder, abandon, escalate to the user).
 *   - `task_done`         → the work return is sent AT TASK CLOSURE
 *                           (handleTaskDone), not at the death of the process
 *                           that ran it: that death sometimes arrives 10 min
 *                           later (reviewer missions, which stay `running`
 *                           until the idle reap). `notifyParentOnComplete`
 *                           (agent.ts) becomes the fallback for missions without
 *                           a task, and stays silent when the return has already
 *                           been delivered (`tasks.return_notified`).
 *   - end of batch        → `evaluateGroupCompleteForTask`, called by
 *                           `task-chain.ts` at closure of the group's last task:
 *                           if THIS group has no active task left
 *                           (`groupHasActiveTasks` false, scoped to the group) and
 *                           has not already been notified (`isGroupNotified`) → wake
 *                           with a consolidated recap (N done / M blocked), then
 *                           `markGroupNotified`. Tasks without a group_id do NOT
 *                           trigger a DONE wake (legacy unchanged).
 *   - `mission_complete`  → safety net for end-of-batch only, and therefore a no-op
 *                           in the nominal case (`isGroupNotified` already set).
 *   - General merge ready → `handleGeneralMergeReady` on `task_created` (and at
 *                           boot): a passed review's merge waits for the General.
 *   - silent worker       → `noticeStalledGeneralWorkers` on the recurring sweep:
 *                           a worker the General delegated to has stopped making
 *                           progress mid-turn.
 *
 * Routing by mission (2026-07-28) — FIRST RULE:
 *   A message that carries a `to_mission` is delivered IN THAT MISSION, not in
 *   a new one. That mission launched the work, so it alone has the plan in
 *   context. It is resurrected if needed (`respawnWithResume`, same missionId,
 *   same provider session) regardless of its age.
 *   Founding incident (2026-07-27): `acme.main` splits a project into
 *   4 sub-missions; at the end of the 1st, the wake-loop spawns a NEW `.main`
 *   which, lacking the plan, derives its own "mission 2/4" different from the
 *   one that had just been launched. Three concurrent orchestrators, diverging
 *   plan. `to_mission` had been stored in the database all along
 *   (`notifyParentOnComplete`) — nobody was reading it.
 *   Spawning a fresh wake mission remains the fallback: messages without
 *   `to_mission`, target mission without a resumable session, or target busy
 *   for too long (see MAX_ROUTE_DEFERRALS).
 *
 * Hard guards:
 *   - Single-flight: a wake mission already in flight for this agent blocks
 *     any new flush (entry in `wakeMissions`). WARNING: this is NOT an
 *     `isRunning` test — a live chat mission of the same agent blocks
 *     nothing (see flushWakeInner). That is exactly what allowed the fork in
 *     the incident above; routing by mission is what fixes it, not this guard.
 *   - Debounce: events in a short window are aggregated before waking,
 *     to absorb bursts of task completions (MAX_PARALLEL=3).
 *   - Anti-infinite-wake: blocked-wake counter per group + cooldown reset.
 *     Past the threshold → escalate to the user directly (notifyUser) instead of
 *     re-waking, to break a re-queue → re-block → wake loop.
 *   - Wake economy: a return that calls for no decision (the chain continues
 *     on its own, or it is a `doc` task) does not consume an orchestrator turn
 *     by itself — it is HELD and merged into the next digest (see
 *     splitByUrgency / DEFERRED_HOLD_MS). A BLOCKED task, a `changes_requested`
 *     verdict or a merge always wake.
 *
 * The wake-loop NEVER rebuilds/restarts the orchestrator: it spawns a mission
 * UNDER the current orchestrator.
 *
 * Wiring: `startWake()` at boot, after `startRecovery()` / `startDispatcher()`.
 */
import { reserveStart } from './admission.js';
import { clearLaunchDeferral, recordLaunchDeferral } from './launch-deferrals.js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { bus, type BusEvent } from './bus.js';
import { CRASH_LOOP_HARD_CEILING, MAX_SYSTEM_REQUEUES, dbApi, generalStore, type TaskRow, type AgentMessageRow, type MissionRow, type IntegrationRow, type IntegrationNotice } from './db.js';
import { diedOfSystemCause } from './crash-loop.js';
import { isRequeueableInterruption, requeueBackoffMs, toInterruptionReason } from './interruption.js';
import { presentInboxDigest, isUrgentReturn, returnPayloadOf, type ReturnPayload } from './wake-digest.js';
import { landingOf } from './task-landings.js';
import { hookWake, observe, runFieldsOf } from './supervision/hooks.js';
import { planTodoClosure } from './todo-closure.js';
import { originOfDigest, type UserEventOrigin } from './user-origin.js';
import { completeRequestReplies, latestRequestMission, reconcileRequestReplies, requestDeliveryBatch } from './agent-request-replies.js';
import { awaitChainBarriers } from './chain-barrier.js';
import {
  canResumeForeignSession,
  canSpawnMission,
  getTurnState,
  isAutonomousMission,
  MissionStoppedError,
  isRunning,
  missionHasPendingPermission,
  missionLiveness,
  isResumableBackend,
  isResumableBackendName,
  respawnWithResume,
  sendToAgent,
  spawnAgent,
  stoppedByPerson,
  isStopping,
  switchMissionBackend,
  loadConfig,
  generalRolloverActive,
  underGeneralRollover,
  turnPreparing,
  readsInputMidTurn,
  claimGeneralForDelivery,
  generalWorkingUnattended,
  GeneralPlaceTakenError,
  steerMission,
} from './agent.js';
import { GENERAL_PERMISSION_WAKE_WORD, setGeneralPermissionWake } from './permissions.js';
import { enqueueMissionReturn, isQuietDocReturn } from './mission-return.js';
import { cooldownReason, isBackendCoolingDown, redirectIfStillDry } from './backend-fallback.js';
import { agentDir } from './paths.js';
import { canonicalAgentName } from './agent-config.js';
import { BackendAccountError } from './backends/account-launch.js';
import { daemonMessage, decodeDaemonMessage } from './daemon-message.js';
import { notifyUser } from './notify.js';
import { createNotification } from './notifications.js';
import { sandboxCascadeNotice } from './sandbox-cascade.js';
import { mainAgentName, mainAgentNameOrSeed } from './main-agent.js';
import { generalKeepsBackend } from './general-fallback.js';
import { settingNum } from './settings.js';
import { STALL_NOTICE_DEFAULT_MS, stallNoticeMs, stalledSince } from './mission-stall.js';
import { missionStepProgress, progressLine } from './mission-progress.js';
import { admitAgentMessage, clearAgentPairs, isHumanInput, resetAgentPairs } from './agent-pair-breaker.js';
import { isMirrorTask } from './task-mirror.js';
import { missionLastTurnFailed } from './task-close-evidence.js';
import { rateLimitFromEvent } from './rate-limit.js';
import { type BeforeLaunch, assertBackgroundCallStillAllowed, BackgroundCallWithdrawnError, backgroundCallStillAllowed, backgroundCallAllowed, backgroundCallMade, backgroundCallUnknown } from './background-model-calls.js';
import { integrationOfTask } from './chain-landing.js';
import { awaitsGeneral } from './general-integrate.js';
import { LaunchRefusedError } from './launch-boundary.js';
import { integrationTargetLabel, usesIntegrationBranch } from './git-integration.js';
import { isGeneralConversation } from './general-conversation.js';
import { type ProjectHome, markProjectHomeUnusable, projectHome, projectHomeOfMessage, projectOfMessage, projectOfTaskRow } from './project-home.js';
import { noteDelivered } from './project-notices.js';

/** Aggregation window before a wake — absorbs bursts of task completions.
 *  Short (1 s) to keep the SLA "every inbox processed within a minute" while
 *  still grouping near-simultaneous completions from the same group. */
const DEBOUNCE_MS = 1_000;
/** How long to wait on chaining barriers before deciding a batch's urgency
 *  (see chain-barrier.ts). Generous in front of the only slow step in a chain
 *  (the verification-loop `git diff --stat`, 5 s timeout) and a no-op in
 *  normal operation, where barriers lift in milliseconds. Overrunning does
 *  not block anything: we decide from the current database state. */
const CHAIN_WAIT_MAX_MS = 15_000;
/** Recurring DELIVERY sweep: every SWEEP_INTERVAL_MS(), (re-)wake ALL agents
 *  that have deliverable messages waiting, IN PARALLEL (one mission each, up
 *  to the global cap). Safety net that holds the <1 min SLA even if a live
 *  event was missed (back-pressure, race, short downtime) — the previous
 *  purely event-driven wake-loop never retried a failed delivery: the message
 *  rotted until expiry (deleted UNREAD). */
const SWEEP_INTERVAL_MS = (): number => settingNum('TIMON_WAKE_SWEEP_MS');
/** A pending message WITHOUT `to_mission` older than this is STALE: we never
 *  wake for it and we expire it. Prevents a fresh orchestrator from surfacing
 *  an obsolete backlog (old notifications of finished tasks) on every
 *  boot/wake.
 *
 *  Messages that DO carry a live `to_mission` escape this expiry
 *  (see deliverablePending / expireStalePending): they are addressed to a
 *  specific mission that has the context, so their age does not matter. Without
 *  this exemption, an orchestrator down for 2 h silently lost the returns of
 *  its sub-missions. */
const MESSAGE_STALE_MS = 2 * 60 * 60_000; // 2 h
/** Consecutive flushes during which we accept deferring a delivery because
 *  the target mission has a turn in progress. Past this, we fall back to
 *  spawning a wake mission: a fresh orchestrator is better than returns that
 *  are never delivered (a mission can stay busy for hours, or lose its process
 *  without `getTurnState` noticing). At 30 s per sweep, 20 attempts ≈ 10 min
 *  of waiting. */
const MAX_ROUTE_DEFERRALS = 20;
/** Interval of the reaper that expires stale pending messages. */
const STALE_REAP_MS = 30 * 60_000; // 30 min
/** Past this many closely spaced blocked-wakes on the same group, escalate
 *  to the user instead of re-waking the orchestrator (anti-loop). */
const MAX_BLOCKED_WAKES_PER_GROUP = 5;
/** If the group has had no blockage for this long, the counter resets to zero —
 *  a healthy group that re-blocks once an hour must not escalate. */
const GROUP_COUNTER_RESET_MS = 10 * 60_000;
/** Map size from which stale counters are swept (the sweep is O(n)). */
const BLOCKED_WAKES_SWEEP_AT = 256;
/** Interval at which to retry the flush when under back-pressure. */
const BACKPRESSURE_RETRY_MS = 30_000;
/** Past this many consecutive back-pressure re-arms (≈ 10×30s = 5 min without
 *  being able to wake), escalate to the user: the machine is lastingly saturated or
 *  a paused mission is blocking the cap. Otherwise the wake-loop would spin a
 *  30 s timer forever with nobody told (silent stall). */
const MAX_BACKPRESSURE_RETRIES = 10;
/** Backoff after a failed wake spawn: base × 2^(failures-1), capped. Before this,
 *  a spawn that threw (agent gone, Claude account refused for the mission's
 *  owner) was retried by every 30 s sweep — 989 failed missions in a day
 *  (TIM-0109), 481 in two hours after a team was deleted (TIM-0112). */
const SPAWN_RETRY_BASE_MS = 30_000;
const SPAWN_RETRY_MAX_MS = 10 * 60_000;
/** Failed spawns after which the batch is given up (messages expired, user told
 *  once). An account refusal does not fix itself in minutes: it gives up sooner. */
const MAX_SPAWN_FAILURES = 5;
const MAX_ACCOUNT_FAILURES = 3;
/** Hold ceiling for a NON-urgent return. Normally it rides along with the next
 *  urgent return (end of chain: merge, blockage, verdict to arbitrate); this
 *  ceiling exists only for the case where that urgent return never arrives —
 *  otherwise a deferred return would rot until MESSAGE_STALE_MS (2 h) and be
 *  deleted UNREAD. A held return stays `pending`: it is re-evaluated on every
 *  sweep (30 s) and merged into the next digest. */
const DEFERRED_HOLD_MS = 10 * 60_000;

/** System mission (finished, invisible to spinners) used as `from_mission`
 *  when a recap has no real source mission. FK NOT NULL requires one. */
const WAKE_SYSTEM_MISSION_ID = '00000000-0000-4000-8000-0000000000bb';
let wakeSystemReady = false;

const managerAgent = mainAgentNameOrSeed;

/** Sender of the recaps the wake-loop writes itself (`task_blocked`, end of
 *  group). */
const WAKE_SENDER = 'orchestrator-wake';

/** A recap the daemon wrote has no agent behind it: the chat shows it under
 *  the main orchestrator rather than a pseudo-sender nobody knows. */
function digestDisplayName(sender: string): string {
  if (sender !== WAKE_SENDER && sender !== 'orchestrator') return sender;
  return mainAgentName() ?? sender;
}

/** The orchestrator that launched this task = its mission's parent_agent, or
 *  the singleton manager as a fallback. */
function orchestratorForTask(task: TaskRow): string {
  if (task.mission_id) {
    const m = dbApi.getMission(task.mission_id);
    if (m?.parent_agent) return m.parent_agent;
  }
  return managerAgent();
}

function ensureWakeSystemMission(): string {
  if (!wakeSystemReady) {
    if (!dbApi.getMission(WAKE_SYSTEM_MISSION_ID)) {
      dbApi.createMission(WAKE_SYSTEM_MISSION_ID, managerAgent(), '[system] wake-loop recaps', {
        channel: 'system',
      });
      dbApi.finishMission(WAKE_SYSTEM_MISSION_ID, 'completed', 0);
    }
    wakeSystemReady = true;
  }
  return WAKE_SYSTEM_MISSION_ID;
}

/** Queue a recap in the orchestrator's inbox. `fromMission`, if valid, is used
 *  as the source (otherwise the system mission). */
function enqueueRecap(
  toAgent: string,
  fromMission: string | null,
  title: string,
  body: string,
  taskId: string | null,
  ownerUserId?: string | null,
  /** `toMission`: the mission that must read it when the source alone cannot
   *  name it (a task that never ran). `fields`: extra payload keys, the durable
   *  memory a watchdog reads back (`wakeRecapHistory`). */
  more: { toMission?: string | null; fields?: Record<string, string> } = {},
): void {
  const src = fromMission && dbApi.getMission(fromMission) ? fromMission : ensureWakeSystemMission();
  dbApi.enqueueMessage({
    id: randomUUID(),
    fromMission: src,
    // The system mission has no owner to inherit: the work's own owner stands in.
    ownerUserId: ownerUserId ?? undefined,
    fromAgent: WAKE_SENDER,
    toAgent,
    toMission: more.toMission ?? null,
    kind: 'notification',
    payload: JSON.stringify({ ...more.fields, kind: 'wake_recap', title, body, task_id: taskId }),
  });
}

/**
 * A recap the daemon writes to an agent outside any task return, and the wake
 * that makes it read it (phase 3: the end-of-plan report request).
 */
export function sendDaemonRecap(
  toAgent: string,
  title: string,
  body: string,
  opts: { toMission?: string | null; ownerUserId?: string | null; fields?: Record<string, string> } = {},
): void {
  enqueueRecap(toAgent, null, title, body, null, opts.ownerUserId, { toMission: opts.toMission ?? null, fields: opts.fields });
  scheduleWake(toAgent);
}

/** True if at least one of this agent's missions has a process actually alive. */
function isAgentLive(agent: string): boolean {
  for (const m of dbApi.listMissions(50, [agent])) {
    if (isRunning(m.id)) return true;
  }
  return false;
}

type WakeState = {
  timer: NodeJS.Timeout | null;
  /** Timestamp of the last wake spawn — used as a bound so we only re-wake on
   *  messages that are genuinely new (anti-loop). */
  lastWakeAt: number;
  /** Consecutive flush re-arms caused by back-pressure (global cap / overload).
   *  Reset to 0 as soon as a wake actually goes out. Past
   *  MAX_BACKPRESSURE_RETRIES → escalate to the user (otherwise a mute loop of 30 s
   *  timers that never progresses and never tells anyone). */
  backpressureRetries: number;
  /** True once the back-pressure escalation has been sent, to avoid spam. */
  backpressureEscalated: boolean;
  /** Number of returns currently HELD (non-urgent, waiting to be merged into
   *  the next digest). Used only so we log the hold when it changes — otherwise
   *  the recurring sweep would write a line every 30 s. */
  heldCount: number;
  /** SYNCHRONOUS in-flight flag: set at the top of flushWake before any `await`,
   *  cleared in finally. `wakeMissions` is only populated AFTER `await spawnAgent`:
   *  without this flag, a 2nd flush (debounce timer or recurring sweep) that
   *  fires while the 1st is suspended on spawnAgent would pass the single-flight
   *  (wakeMissions still empty) → two wake missions for the same agent, same
   *  content. The flag closes that window. */
  flushing: boolean;
  /** Consecutive failed wake spawns for this agent; reset by a spawn that works
   *  or when nothing is left to deliver. */
  spawnFailures: number;
  /** No spawn attempt before this instant (exponential backoff). */
  retryAfter: number;
  /** Messages that were waiting when a person stopped a launching wake: no reason
   *  to launch another. They go out with the next message. In memory: lost on a restart. */
  stoppedBatch: Set<string>;
};
const wakeStates = new Map<string, WakeState>();
/** Missions spawned by the wake-loop: missionId → agentName.
 *  Used to (1) detect a wake already in flight for this agent (anti-duplicate
 *  guard), (2) recover the agent at mission_complete to clean the entry. */
const wakeMissions = new Map<string, string>();
/** Blocked-wake counter per group (key = group_id or `task:<id>`). */
const blockedWakes = new Map<string, { count: number; lastAt: number }>();
/** Deferred delivery attempts, PER TARGET MISSION (not per agent: with two
 *  target missions of which one is lastingly busy, a per-agent counter would
 *  be reset by the other one's deliveries and the fallback would never fire).
 *  Purged on delivery or fallback. */
const routeDeferrals = new Map<string, number>();
/** Launches of a target mission the fence refused (slot taken, fence not
 *  ready), PER TARGET MISSION: the next attempt waits `notBefore` (growing
 *  pause) instead of the 30 s sweep, and past MAX_LAUNCH_REFUSALS the messages
 *  are set aside and the General is told (phase 3, B2). In memory: a restart
 *  simply tries again. */
const launchRefusals = new Map<string, { tries: number; notBefore: number }>();
/** Fence refusals of one target mission before its messages are set aside:
 *  30 s, 1, 2, 4, 8 min of pauses, about a quarter of an hour in all. */
export const MAX_LAUNCH_REFUSALS = 6;
/** When this loop started: an older message may have been delivered by a daemon that died before it noted so. */
let loopStartedAt = 0;

function stateFor(agent: string): WakeState {
  let st = wakeStates.get(agent);
  if (!st) {
    st = {
      timer: null,
      lastWakeAt: 0,
      backpressureRetries: 0,
      backpressureEscalated: false,
      heldCount: 0,
      flushing: false,
      spawnFailures: 0,
      retryAfter: 0,
      stoppedBatch: new Set(),
    };
    wakeStates.set(agent, st);
  }
  return st;
}


function scheduleWake(agent: string): void {
  const st = stateFor(agent);
  if (st.timer) return; // a flush is already scheduled in the window
  st.timer = setTimeout(() => {
    st.timer = null;
    flushWake(agent).catch((err) =>
      console.error(`[wake] flush error for ${agent}: ${(err as Error).message}`),
    );
  }, DEBOUNCE_MS);
}

/** Sender whose messages are HUMAN ESCALATIONS (notifyUser): they show up in
 *  the Inbox UI and wait for the user to click "Pick". The wake-loop must NEVER
 *  deliver them to an agent or mark them picked — otherwise we would spawn an
 *  agent to "read" a message meant for the human, and we would clear the alert
 *  before they saw it. `orchestrator-wake` (task_blocked / group-complete recaps),
 *  on the other hand, IS meant for the agent → delivered normally. */
const HUMAN_ESCALATION_SENDER = 'orchestrator';

/** Does this message justify a turn for its recipient? A `request` (an answer
 *  is owed), a work return or wake recap, and a `response` correlated to a
 *  request (`in_reply_to`: a mission waits for it). A free `msg`, a
 *  `notification` and an uncorrelated `response` are informational: they stay
 *  in the inbox for the agent to read, and never spawn or resume a mission.
 *  Letting them wake their recipient is what made two agents ping each other
 *  into a loop (tester incident of 07/10/2026). */
/**
 * Whether resuming `session` carries on a conversation a person had with the
 * agent: the chat binds to the agent's latest mission, so the wake that
 * resumes it becomes where they keep talking, and must read as theirs
 * (`missions.user_engaged`) or "Only my conversations" hides it.
 */
export function resumesUserConversation(session: string | null): boolean {
  if (!session) return false;
  const resumed = dbApi.getMissionBySessionId(session);
  return !!resumed && dbApi.getMissionOrigin(resumed.id) === 'user';
}

export function callsForTurn(msg: AgentMessageRow): boolean {
  if (msg.kind === 'request') return true;
  if (msg.kind === 'response' && msg.in_reply_to) return true;
  return isWorkReturn(msg);
}

/** Messages actually deliverable to an agent: pending, not meant for a human,
 *  calling for a turn, not stale. This is the single source for every delivery
 *  path (live event, boot sweep, recurring sweep). */
function deliverablePending(agent: string): AgentMessageRow[] {
  const cutoff = Date.now() - MESSAGE_STALE_MS;
  return dbApi
    .listInbox(agent, { status: 'pending', limit: 200 })
    .filter(
      (m) =>
        m.from_agent !== HUMAN_ESCALATION_SENDER &&
        !m.id.startsWith('workflow-report:') &&
        callsForTurn(m) &&
        (m.created_at >= cutoff || ownerMissionOf(m, agent) !== null || projectHomeRoute(m, null) !== null),
    );
}

/** Destination mission of a message, if it is routable: `to_mission` is set,
 *  exists, and actually belongs to the targeted agent (a message must never be
 *  injected into another agent's mission — save a work return, which belongs to
 *  its series pilot, see `pilotServes`). Returns null otherwise → the message
 *  takes the "spawn a wake mission" path. */
function isPinnedExchange(msg: AgentMessageRow): boolean {
  return Boolean(msg.to_mission && (msg.kind === 'request' || (msg.kind === 'response' && msg.in_reply_to)));
}

function ownerMissionOf(msg: AgentMessageRow, agent: string): string | null {
  if (msg.kind === 'request' && !msg.to_mission) {
    const previous = latestRequestMission(agent, msg.owner_user_id);
    if (previous && isRunning(previous)) return previous;
  }
  if (isPinnedExchange(msg)) {
    const target = dbApi.getMission(msg.to_mission!);
    return target && sameAgent(target.agent_name, agent) && target.owner_user_id === msg.owner_user_id
      ? target.id : null;
  }
  // The SERIES PILOT takes precedence over `to_mission`. `to_mission` is frozen at
  // the message's birth (via the task mission's `parent_mission_id`),
  // whereas the pilot is the CURRENT truth: it is what we replace when
  // the orchestrator switches backend or a wake mission takes the
  // helm. Routing on `to_mission` would resurrect a stale pilot and we would
  // end up with two orchestrators on the same project — exactly the
  // divergence that routing-by-mission is supposed to eliminate.
  const pilot = seriesPilotOf(msg, agent)?.pilotMissionId;
  if (pilot) return pilot;
  if (msg.to_mission) {
    const m = dbApi.getMission(msg.to_mission);
    if (m && sameAgent(m.agent_name, agent) && m.owner_user_id === msg.owner_user_id) return m.id;
  }
  return null;
}

/**
 * The General's current conversation when `missionId` is an older General
 * mission of the same General, `missionId` otherwise.
 *
 * A General keeps one conversation at a time (`general_instances.conversation_mission_id`,
 * moved by `linkGeneralMission` on every fresh start). A plan made by an earlier
 * conversation still names that mission as its creator, so a return of the plan
 * (a pull request closed, a task done) was routed there: resuming it needs the
 * General's slot, which the current conversation holds, and the launch was
 * refused until the message expired (live 2026-12-07, "Pull request closed" lost
 * after 6 `slot_busy` refusals). The current conversation is the one the person
 * talks to: it receives the message, or defers it while its turn runs.
 */
function currentGeneralConversation(missionId: string): string {
  const generalId = generalStore.generalOfMission(missionId);
  if (!generalId) return missionId;
  const current = generalStore.getInstance(generalId)?.conversationMissionId ?? null;
  if (!current || current === missionId) return missionId;
  const from = dbApi.getMission(missionId);
  const to = dbApi.getMission(current);
  if (!from || !to || !sameAgent(from.agent_name, to.agent_name) || from.owner_user_id !== to.owner_user_id) {
    return missionId;
  }
  return current;
}

/** Where a message for a conversation goes; null: nowhere, take the wake-mission path. */
type ConversationRoute = { readonly missionId: string; readonly redirected: boolean } | null;

/**
 * The conversation that receives what is addressed to `missionId` (owner decision
 * 2026-12-08, "way B"). A General conversation is superseded as soon as the person
 * writes into or starts another one (`current_main_conversation`, set by
 * `notePersonTurn`): a return for work it started goes to the current one, the
 * window the person has open. Live test 4 (2026-12-07): a return resumed the
 * superseded 9e71dfb8 on its old session, it held the General's slot and every new
 * message of the person failed with `slot_busy`.
 *
 * A superseded conversation is never resumed. When no current one may take its
 * place (none noted yet, deleted, another agent or owner, stopped by the person),
 * the answer is null and the message takes the new-wake-mission path. A P13 General
 * mission linked to an instance keeps the instance's answer then
 * (`currentGeneralConversation`), which a fresh start moves. Any other mission
 * (a worker, a wake mission, an ordinary orchestrator) is answered as it is.
 */
function currentConversationRoute(missionId: string): ConversationRoute {
  const linked = currentGeneralConversation(missionId);
  const route = { missionId: linked, redirected: linked !== missionId };
  if (!isGeneralConversation(linked)) return route;
  const mission = dbApi.getMission(linked);
  if (!mission) return route;
  const current = dbApi.currentMainConversation(mission.owner_user_id);
  if (current === linked) return route;
  // Nothing noted yet (a fresh install, the first minutes after an update): no conversation
  // is known to be superseded, so the return goes where it always went (CI 2026-12-08: a
  // killed Codex conversation woken in place, #607).
  if (!current) return route;
  if (current && mayTakeOver(mission, current)) return { missionId: current, redirected: true };
  if (generalStore.generalOfMission(linked)) return route;
  return null;
}

/** May the noted current conversation `id` receive what was meant for `from`? */
function mayTakeOver(from: MissionRow, id: string): boolean {
  const to = dbApi.getMission(id);
  return !!to && sameAgent(from.agent_name, to.agent_name) && from.owner_user_id === to.owner_user_id &&
    isGeneralConversation(id) && !stoppedByPerson(id);
}

/** A General conversation that is not the current one: no wake path resumes it. */
function supersededConversation(missionId: string): boolean {
  return isGeneralConversation(missionId) && currentConversationRoute(missionId)?.missionId !== missionId;
}

/** Project (series) this message is returning from, and the mission currently
 *  piloting it if that mission may receive this message (see `pilotServes`).
 *  Null when the message does not come from a task, or from a task outside a
 *  series. */
function seriesPilotOf(
  msg: AgentMessageRow,
  agent: string,
): { seriesId: string; pilotMissionId: string | null } | null {
  const from = msg.from_mission ? dbApi.getMission(msg.from_mission) : null;
  const task = from?.task_id ? dbApi.getTask(from.task_id) : null;
  if (!task?.series_id) return null;
  const pilot = task.creator_mission_id ? dbApi.getMission(task.creator_mission_id) : null;
  return {
    seriesId: task.series_id,
    pilotMissionId: pilot && pilotServes(msg, agent, pilot) ? pilot.id : null,
  };
}

/**
 * May the series pilot receive `msg`, addressed to `agent`?
 *
 * Its own agent's messages, always. Case-insensitive comparison: the same agent
 * exists in the database under two spellings (`Nimbus.main` created by hand,
 * `nimbus.main` derived from the project slug). A strict equality then declared
 * the series "has no pilot of this agent" and the return went off to found a
 * fresh wake mission, which stole the helm from the chat in progress (incident
 * 2026-08-22).
 *
 * Another agent's messages, only when they are WORK RETURNS of the series. The
 * series is derived from the task of `from_mission`, so its pilot is by
 * construction the one legitimate reader of what that task produced; the
 * agent the return was addressed to is a guess frozen at dispatch, and it can
 * be wrong — a project-less agent (`TIMON.librarian`) used to resolve to
 * `_main` while the series was piloted by `timon.main`. Dropping the pilot on
 * that mismatch spawned a wake mission that adopted the series, and the next
 * return, addressed to the other agent, did the same in reverse: 14 wake
 * missions alternating between the two (2026-10-01).
 *
 * What stays out: a request or a free message an agent sends to another agent
 * from a task mission is meant for THAT agent, not for whoever pilots the
 * series — it is never redirected. Two orchestrators running side by side are
 * unaffected: each series names its own pilot. And the owner must match, as on
 * the `to_mission` path, so a return never crosses users.
 */
function pilotServes(msg: AgentMessageRow, agent: string, pilot: MissionRow): boolean {
  if (sameAgent(pilot.agent_name, agent)) return true;
  return isWorkReturn(msg) && pilot.owner_user_id === msg.owner_user_id;
}

/** A task or mission return (`task_closed`, `mission_complete`), or a recap
 *  the wake-loop wrote about a task (`task_blocked`, end of group). */
function isWorkReturn(msg: AgentMessageRow): boolean {
  if (returnPayloadOf(msg)) return true;
  if (msg.from_agent !== WAKE_SENDER) return false;
  try {
    const p: unknown = JSON.parse(msg.payload);
    return typeof p === 'object' && p !== null && (p as { kind?: unknown }).kind === 'wake_recap';
  } catch {
    return false;
  }
}

/** Do two agent names designate the same actor? Case-insensitive. */
function sameAgent(a: string | null | undefined, b: string | null | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

/**
 * Make `newMissionId` the pilot of every series these messages come from.
 *
 * Called AFTER spawning a wake mission: without this remap, the new mission
 * handles this wake then disappears, and the next return spawns yet another
 * one. Each orchestrator then rediscovers the project from scratch and makes
 * it diverge — that is no longer orchestration. After the remap, later returns
 * of the series all land in that same mission, which is resurrected in place
 * as needed (`respawnWithResume`).
 */
function adoptSeries(messages: AgentMessageRow[], agent: string, newMissionId: string): void {
  const seen = new Set<string>();
  for (const msg of messages) {
    // Only a work return hands over a series. A wake spawned to answer a
    // request an agent sent from one of its task missions is not piloting
    // anything: taking the helm there stole it from the real pilot, by
    // another door than the ping-pong of 2026-10-01.
    if (!isWorkReturn(msg)) continue;
    const s = seriesPilotOf(msg, agent);
    if (!s || seen.has(s.seriesId) || s.pilotMissionId === newMissionId) continue;
    seen.add(s.seriesId);
    // A superseded General conversation stays the series' record of who started
    // it, and routing sends each return to the person's current conversation
    // (`currentConversationRoute`). Handing the helm to this wake mission would
    // keep later returns away from the window the person has open.
    if (s.pilotMissionId && supersededConversation(s.pilotMissionId)) {
      console.log(
        `[wake] series ${s.seriesId.slice(0, 8)} : pilot ${s.pilotMissionId.slice(0, 8)} is a superseded ` +
        `General conversation — mission ${newMissionId.slice(0, 8)} only handles this batch`,
      );
      continue;
    }
    // The outgoing pilot keeps the helm if it can still be resumed in place:
    // it is the one that has the project's plan in its head. Without this refusal, a single
    // mis-routed message was enough to transfer an entire series to a wake
    // mission born from nothing, and the chat that was piloting the project ended up
    // a spectator of its own work — with nothing to signal it.
    const keep = resumablePilot(s.pilotMissionId);
    if (keep) {
      console.log(
        `[wake] series ${s.seriesId.slice(0, 8)} : pilot ${keep.slice(0, 8)} kept ` +
        `(resumable) — mission ${newMissionId.slice(0, 8)} only handles this batch`,
      );
      continue;
    }
    const moved = dbApi.remapSeriesOrchestratorMission(s.seriesId, s.pilotMissionId, newMissionId);
    console.log(
      `[wake] series ${s.seriesId.slice(0, 8)} piloted by mission ` +
      `${newMissionId.slice(0, 8)} (${moved} task(s) repointed, ` +
      `outgoing pilot ${s.pilotMissionId?.slice(0, 8) ?? 'unknown'})`,
    );
  }
}

/** Id of the pilot if it can be resurrected in place (`respawnWithResume`), null
 *  otherwise. A missing session or a one-shot backend make resume
 *  impossible: then handing over the helm is the only way out. */
function resumablePilot(pilotMissionId: string | null): string | null {
  if (!pilotMissionId || supersededConversation(pilotMissionId)) return null;
  const m = dbApi.getMission(pilotMissionId);
  if (!m?.session_id) return null;
  try {
    // The mission's override wins: a pilot already switched onto a
    // one-shot backend is no longer resumable, whatever the agent's config says.
    const backend = m.backend_override ?? loadConfig(m.agent_name).backend ?? null;
    if (!isResumableBackendName(backend)) return null;
  } catch {
    return null;
  }
  return m.id;
}

/**
 * The closed task behind `missionId`, or null when the mission may still be
 * woken (phase 3, B2). A reviewer or worker whose task is DONE has nothing
 * left to do: resuming it for a late message started a whole turn, under the
 * fence even a slot, to answer about finished work. The pilot of a series is
 * the exception: it created tasks of its own and keeps the plan.
 */
export function closedRecipientTask(missionId: string): TaskRow | null {
  const mission = dbApi.getMission(missionId);
  if (!mission?.task_id) return null;
  const task = dbApi.getTask(mission.task_id);
  if (task?.status !== 'DONE') return null;
  if (dbApi.seriesIdForMission(missionId)) return null;
  return task;
}

/**
 * Set aside the messages for a mission whose task is closed, and tell each
 * sender once, so a late but real answer is not lost without a word.
 */
function expireForClosedTask(agent: string, missionId: string, task: TaskRow, msgs: AgentMessageRow[]): void {
  const n = dbApi.expirePendingMessages(msgs.map((m) => m.id));
  console.warn(
    `[wake] ${agent}: mission ${missionId.slice(0, 8)} belongs to closed task ${task.id.slice(0, 8)} — ` +
    `${n} msg(s) expired instead of resuming it`,
  );
  const told = new Set<string>();
  for (const m of msgs) {
    // A recap of the wake-loop itself answers nobody: telling it would loop.
    if (m.from_agent === WAKE_SENDER || told.has(m.from_mission)) continue;
    told.add(m.from_mission);
    enqueueRecap(
      m.from_agent, m.from_mission, `Recipient's task is closed: ${task.title}`,
      [
        `Your message to \`${agent}\` was not delivered: the recipient's task \`${task.id}\` is closed (DONE),`,
        `so its mission is not resumed. The message was set aside (status \`expired\`).`,
        `If the work needs more, start a new task or reopen the existing review instead of writing to it.`,
      ].join('\n'),
      task.id, m.owner_user_id, { toMission: m.from_mission, fields: { wake_reason: 'recipient_closed' } },
    );
    scheduleWake(m.from_agent);
  }
}

/**
 * The fence refused to launch the target mission. Wait a growing pause before
 * the next attempt; past MAX_LAUNCH_REFUSALS set the messages aside and tell
 * the General that delegated the task (or the person). Before this, a taken
 * slot made the 30 s sweep retry the same launch forever.
 */
function deferAfterLaunchRefusal(agent: string, missionId: string, msgs: AgentMessageRow[], err: LaunchRefusedError, keep = false): void {
  const seen = (launchRefusals.get(missionId)?.tries ?? 0) + 1;
  // A project's return (`keep`) is never given up over a taken place: it goes on at the longest pause.
  const tries = keep ? Math.min(seen, MAX_LAUNCH_REFUSALS - 1) : seen;
  if (tries < MAX_LAUNCH_REFUSALS) {
    const pause = spawnRetryDelayMs(tries);
    launchRefusals.set(missionId, { tries, notBefore: Date.now() + pause });
    console.warn(
      `[wake] ${agent}: launch of mission ${missionId.slice(0, 8)} refused (${err.code}, ${tries}/${MAX_LAUNCH_REFUSALS}) — ` +
      `next attempt in ${Math.round(pause / 1000)} s`,
    );
    return;
  }
  launchRefusals.delete(missionId);
  const n = dbApi.expirePendingMessages(msgs.map((m) => m.id));
  console.warn(`[wake] ${agent}: launch of mission ${missionId.slice(0, 8)} refused ${tries} times — ${n} msg(s) expired`);
  const mission = dbApi.getMission(missionId);
  const task = mission?.task_id ? dbApi.getTask(mission.task_id) : null;
  const general = task ? generalPilotOf(task) : null;
  const body = [
    `Messages for \`${agent}\` (mission \`${missionId}\`) were set aside (status \`expired\`): the fence refused`,
    `to launch that mission ${tries} times in a row.`,
    `Last refusal: ${err.reason} Next step: ${err.nextStep}`,
  ].join('\n');
  if (general) {
    enqueueRecap(general.agent_name, missionId, `Delivery given up: ${agent}`, body, task?.id ?? null, task?.owner_user_id, {
      toMission: general.id,
      fields: { wake_reason: 'launch_refused', mission_id: missionId },
    });
    scheduleWake(general.agent_name);
    return;
  }
  notifyUser(`Delivery given up: ${agent}`, body, {
    message: daemonMessage('wake_abandoned', { agent, ceiling: tries, expired: n, error: err.reason }),
  });
}

/** Test-only: when the next launch of this mission may be tried, null without a refusal. */
export function launchRefusalOf(missionId: string): { tries: number; notBefore: number } | null {
  return launchRefusals.get(missionId) ?? null;
}

/**
 * Deliver the messages into the mission that is waiting for them (`to_mission`).
 *
 * Returns the UNDELIVERED messages: those with no owner mission, and those
 * whose target could not be reached (no session to resume, spawn error).
 * The caller handles them on the historical path. Merely DEFERRED messages
 * (busy mission) are in neither list: they stay `pending` and the recurring
 * sweep presents them again.
 */
async function routeToOwnerMissions(
  agent: string,
  messages: AgentMessageRow[],
  /** The ones that need no decision (`splitByUrgency`): they ride along, they wake nobody. */
  held: ReadonlySet<string> = new Set(),
): Promise<AgentMessageRow[]> {
  // Backend whose session does not survive the process: NO routing by
  // mission. Resuming it would crash the turn ASYNCHRONOUSLY, after
  // sendToAgent/respawnWithResume returned true and the messages were marked
  // `picked` for a dead mission. The spawn path re-injects the digest into a
  // fresh prompt instead: nothing is lost. (Codex used to be such a backend,
  // until its CODEX_HOME outlived a kill — #607. A rollout lost all the same
  // is caught by `session.notFound`, which replays the SAME turn, digest
  // included, on a fresh thread.)
  //
  // The criterion is `sessionResumable`, not "one-shot": grok respawns on
  // every turn but keeps its session on disk, so its missions
  // wake IN PLACE like claude's — that is the whole point, the
  // task return comes back into the mission that launched the work.
  let resumable: boolean;
  try { resumable = isResumableBackend(agent); }
  catch { resumable = false; } // unreadable config → historical path

  const unrouted: AgentMessageRow[] = [];
  const byMission = new Map<string, AgentMessageRow[]>();
  // Messages that reach another conversation than the one that started the work.
  const redirected = new Set<string>();
  // Chats that receive something as the main chat of its project (`project-home.ts`).
  const projectHomes = new Map<string, string>();
  for (const msg of messages) {
    const found = ownerMissionOf(msg, agent);
    const home = projectHomeRoute(msg, found);
    if (home) projectHomes.set(home.missionId, home.project);
    const route = home
      ? { missionId: home.missionId, redirected: found !== home.missionId }
      : found ? currentConversationRoute(found) : null;
    if (found && !route) {
      // A superseded General conversation with no current one to take its place.
      unrouted.push(msg);
      continue;
    }
    const owner = route?.missionId ?? null;
    if (route?.redirected) redirected.add(msg.id);
    // A series pilot of ANOTHER agent (see `pilotServes`) runs on its own
    // backend: the recipient's says nothing about whether it can be resumed.
    // Judge that mission itself; when it cannot be resumed, the return falls
    // back to a wake mission, which then takes the helm (`adoptSeries`).
    const target = owner ? dbApi.getMission(owner) : null;
    const routable = isPinnedExchange(msg) ||
      (target && !sameAgent(target.agent_name, agent) ? resumablePilot(target.id) !== null : resumable);
    if (!routable) {
      unrouted.push(msg);
      continue;
    }
    if (!owner) {
      if (!isPinnedExchange(msg)) unrouted.push(msg);
      continue;
    }
    const bucket = byMission.get(owner);
    if (bucket) bucket.push(msg);
    else byMission.set(owner, [msg]);
  }

  for (const [missionId, batch] of byMission) {
    let msgs = requestDeliveryBatch(batch);
    const exactReply = msgs.some(isPinnedExchange);
    const homeOf = projectHomes.get(missionId);
    const chat = isGeneralConversation(missionId);
    // Split over several chats, the returns that need no decision may be all there is for this one:
    // no turn for them. Same end as in `flushWakeInner` when they get old.
    if (chat && !exactReply && msgs.every((m) => held.has(m.id))) {
      const old = msgs.filter((m) => Date.now() - m.created_at >= DEFERRED_HOLD_MS);
      for (const m of old) dbApi.pickMessage(m.id);
      continue;
    }
    // Written into this thread before a crash that came ahead of the receipt: delivered, not again.
    if (chat) {
      const again = msgs.filter((m) => m.created_at < loopStartedAt && dbApi.missionReadMessage(missionId, m.id));
      for (const m of again) dbApi.pickMessage(m.id);
      msgs = msgs.filter((m) => !again.includes(m));
      if (msgs.length === 0) continue;
    }
    // A mission a person stopped is not woken by what comes back to it, nor is
    // its work handed to a new wake mission: the messages stay pending until
    // the person writes to it again (`reopenMission` clears the cause).
    if (stoppedByPerson(missionId)) continue;
    const closed = closedRecipientTask(missionId);
    if (closed) {
      expireForClosedTask(agent, missionId, closed, msgs);
      continue;
    }
    // A General conversation whose process is being replaced (backend switch, fresh start, move
    // to a new conversation): the messages wait for the replacement, never for a wake mission.
    if (isGeneralConversation(missionId) && (underGeneralRollover(missionId) || turnPreparing(missionId))) continue;
    // The fence refused this mission's launch a moment ago: its pause first.
    const refused = launchRefusals.get(missionId);
    if (refused && refused.notBefore > Date.now()) continue;
    // Turn in progress: injecting now would clobber the turn accounting
    // (turnActive/turnSince), the very one the hung and turn budget reaps read. We
    // defer — unless it lasts too long, in which case we fall back to spawn.
    if (getTurnState(missionId)?.turnActive) {
      // L7-4: a worker waits on a permission request (live test 7: up to 7 min). It goes INTO the
      // General's running turn, as a person's steer does; the rest still waits for the turn's end.
      const urgent = isGeneralConversation(missionId) && readsInputMidTurn(missionId)
        ? msgs.filter(isPermissionRequestMessage) : [];
      if (urgent.length > 0 && await deliverIntoRunningTurn(agent, missionId, urgent)) {
        msgs = msgs.filter((m) => !urgent.includes(m));
        if (msgs.length === 0) continue;
      }
      const tries = (routeDeferrals.get(missionId) ?? 0) + 1;
      routeDeferrals.set(missionId, tries);
      // A live owner inside an active turn is making progress (a parent long in `mission_wait`): a second
      // mission of the same agent next to it would duplicate the work. The fallback below is for an owner
      // that is dead or idle; a really hung turn is ended by the reaper in agent.ts (silence past
      // TIMON_REAP_HUNG_MS, or the turn budget), which frees the batch.
      if (isRunning(missionId)) {
        // Quiet: the first deferral, then once per ceiling, not every sweep.
        if (tries === 1 || tries % MAX_ROUTE_DEFERRALS === 0) {
          console.log(
            `[wake] ${agent}: mission ${missionId.slice(0, 8)} busy - owner alive in an active turn, ` +
            `delivery deferred (${tries} sweeps, ${msgs.length} msg)`,
          );
        }
        continue;
      }
      if (exactReply || tries <= MAX_ROUTE_DEFERRALS) {
        console.log(
          `[wake] ${agent}: mission ${missionId.slice(0, 8)} busy — delivery deferred ` +
          `(${tries}/${MAX_ROUTE_DEFERRALS}, ${msgs.length} msg)`,
        );
        continue;
      }
      console.warn(
        `[wake] ${agent}: mission ${missionId.slice(0, 8)} busy after ${tries} ` +
        `attempts; falling back to a new wake mission`,
      );
      routeDeferrals.delete(missionId);
      unrouted.push(...msgs);
      continue;
    }

    // Fable analysis 09/12/2026: at 13 wakes a run, the header is paid on every one;
    // and the General answered each status-only return with a sentence in the chat.
    const instruction = [
      homeOf
        ? `Mission return for project ${homeOf} (into that project's chat; the person may have another one open).`
        : msgs.some((m) => redirected.has(m.id))
        ? `Mission return (into the conversation open now; an earlier one started the work).`
        : `Mission return for work you started.`,
      `Act where a decision is needed, then go on with the plan; no chat reply to a status-only return.`,
      ``,
    ].join('\n') + '\n';
    // T-5 (Testlauf 09/12/2026): a held bare hand-in ("[code] IN_PROGRESS", nothing else)
    // rode along with every real message. It is delivered with the batch, not shown.
    const shown = msgs.filter((m) => !isBareHandIn(m));
    const digest = presentInboxDigest(shown.length > 0 ? shown : msgs, { displayName: digestDisplayName });
    const composed = composePrompt([
      { kind: 'instruction', text: instruction },
      ...digest.presentation.parts,
    ], digest.presentation.segments);
    const prompt = composed.text;

    let place: { release: () => void } | null = null;
    try {
      // The General works in one chat at a time: an idle other one makes room, a working one is
      // waited for (the end of its turn wakes this agent again).
      place = await claimGeneralForDelivery(missionId);
      // Read or withdrawn while the other chat stopped.
      if (msgs.some((m) => dbApi.getMessage(m.id)?.status !== 'pending')) {
        scheduleWake(agent);
        continue;
      }
      // Quota exhausted on this mission's backend: resuming it as-is
      // would make it die of the usage limit without having read the message.
      // Switch it FIRST — same id, transcript replayed — and the return
      // becomes the first-turn prompt on the new CLI.
      const origin = { ...originOfDigest(msgs), presentation: composed.presentation };
      let delivered = await deliverViaFallbackIfExhausted(
        missionId,
        prompt,
        dbApi.seriesIdForMission(missionId),
        origin,
      );
      // The chat names the real author of the return, not the human.
      if (!delivered) delivered = (await sendToAgent(missionId, prompt, undefined, origin)) === 'delivered';
      if (!delivered) {
        // Dead process (idle reap, crash, orchestrator restart): resume
        // the mission IN PLACE — same id, same session — to recover the
        // plan context. Age does not matter: that is the whole point.
        delivered = await respawnWithResume(missionId, prompt, undefined, origin);
      }
      if (!delivered) {
        console.warn(
          `[wake] ${agent}: mission ${missionId.slice(0, 8)} not resumable ` +
          (exactReply ? '(no session) — reply remains pending in its original mission' : '(no session) — falling back to a wake mission'),
        );
        if (homeOf) {
          leaveProjectHome(agent, missionId);
          continue;
        }
        if (!exactReply) unrouted.push(...msgs);
        continue;
      }
      for (const m of msgs) dbApi.pickMessage(m.id);
      if (chat) noteDelivered(missionId, homeOf ?? projectOfMessage(msgs[0]!, dbApi.getMission(missionId) ?? null));
      routeDeferrals.delete(missionId);
      launchRefusals.delete(missionId);
      recordWakeEvidence(agent, msgs, 'delivered', `direct:${missionId}:${msgs.map((m) => m.id).join(',')}`);
      console.log(
        `[wake] ${agent}: ${msgs.length} msg(s) delivered into mission ${missionId.slice(0, 8)}`,
      );
    } catch (err) {
      // Stopped while its agent was being restarted: same as above.
      if (err instanceof MissionStoppedError) continue;
      if (err instanceof GeneralPlaceTakenError) {
        // However long the other chat works, the wait must not expire the return.
        for (const m of msgs) dbApi.pinPendingMessage(m.id, missionId);
        continue;
      }
      // Refused by the fence (slot taken): the same launch works later, and a
      // fresh wake mission would need a slot just the same.
      if (err instanceof LaunchRefusedError) {
        if (homeOf) for (const m of msgs) dbApi.pinPendingMessage(m.id, missionId);
        deferAfterLaunchRefusal(agent, missionId, msgs, err, !!homeOf);
        continue;
      }
      console.error(
        `[wake] ${agent}: delivery to ${missionId.slice(0, 8)} : ` +
        `${(err as Error).message} — ${exactReply ? 'reply remains pending in its original mission' : 'falling back to a wake mission'}`,
      );
      if (homeOf) leaveProjectHome(agent, missionId);
      else if (!exactReply) unrouted.push(...msgs);
    } finally {
      place?.release();
    }
  }
  return unrouted;
}

/**
 * The chat of its project a message goes to instead of the person's current one, or null for the
 * route without projects. A request and the answer to one keep their exact conversation. A worker's
 * permission request stays with the current conversation, the one that decides them
 * (`decideAsGeneral`), unless the project's chat is in the middle of a turn: it holds the General's
 * place, may decide for its own project, and may be waiting for this very worker.
 */
function projectHomeRoute(msg: AgentMessageRow, found: string | null): ProjectHome | null {
  if (msg.kind === 'request' || isPinnedExchange(msg)) return null;
  const home = projectHomeOfMessage(msg, found ? dbApi.getMission(found) ?? null : null);
  if (!home || !isPermissionRequestMessage(msg)) return home;
  return isRunning(home.missionId) && getTurnState(home.missionId)?.turnActive && readsInputMidTurn(home.missionId) ? home : null;
}

/** The project's chat could not take its returns: they stay pending and go the route without projects next. */
function leaveProjectHome(agent: string, missionId: string): void {
  markProjectHomeUnusable(missionId);
  scheduleWake(agent);
}

/** A worker's permission request routed to its General (`permissions.ts` `askGeneral`). */
function isPermissionRequestMessage(msg: AgentMessageRow): boolean {
  if (msg.from_agent !== WAKE_SENDER) return false;
  try {
    const payload = JSON.parse(msg.payload) as { kind?: unknown; title?: unknown };
    return payload.kind === 'wake_recap' && typeof payload.title === 'string' && payload.title.startsWith(GENERAL_PERMISSION_WAKE_WORD);
  } catch {
    return false;
  }
}

/** Writes the permission requests into the General's running turn; false when it would not take them. */
async function deliverIntoRunningTurn(agent: string, missionId: string, msgs: AgentMessageRow[]): Promise<boolean> {
  const instruction = [
    'Permission request of a worker — delivered INTO your running turn because the worker waits on it.',
    'Decide it now with permission_decide (reason in German, nothing about it in the chat), then go on with what you were doing.',
    '',
  ].join('\n') + '\n';
  const digest = presentInboxDigest(msgs, { displayName: digestDisplayName });
  const composed = composePrompt([{ kind: 'instruction', text: instruction }, ...digest.presentation.parts], digest.presentation.segments);
  try {
    const steered = await steerMission(missionId, composed.text, { ...originOfDigest(msgs), presentation: composed.presentation }, undefined, composed.presentation);
    if (steered.outcome !== 'steered') return false;
  } catch (err) {
    console.warn(`[wake] ${agent}: permission request into the running turn of ${missionId.slice(0, 8)} failed: ${(err as Error).message}`);
    return false;
  }
  for (const m of msgs) dbApi.pickMessage(m.id);
  recordWakeEvidence(agent, msgs, 'delivered', `midturn:${missionId}:${msgs.map((m) => m.id).join(',')}`);
  console.log(`[wake] ${agent}: ${msgs.length} permission request(s) delivered into the running turn of mission ${missionId.slice(0, 8)}`);
  return true;
}

/**
 * Switch the mission onto the fallback backend if its own has no quota left,
 * delivering `prompt` as the first message. Returns false if there was nothing
 * to do (quota intact, no fallback available) or if the switch failed: the
 * caller then resumes its normal path.
 */
async function deliverViaFallbackIfExhausted(
  missionId: string,
  prompt: string,
  seriesId: string | null,
  inputOrigin?: UserEventOrigin,
): Promise<boolean> {
  const m = dbApi.getMission(missionId);
  if (!m) return false;
  const current = m.backend_override ?? loadConfig(m.agent_name).backend ?? null;
  const currentModel = m.model_override ?? loadConfig(m.agent_name).model ?? null;
  // The General never changes provider on its own; it waits, the person is told.
  if (current && isBackendCoolingDown(current) && generalKeepsBackend(m.agent_name, current)) return false;
  // `orchestrator` scope: THIS mission is the one that receives alerts for
  // the whole project; its fallback is chosen independently of the tasks'.
  const target = await redirectIfStillDry(current, {
    seriesId,
    scope: 'orchestrator',
    fromModel: currentModel,
    missionOwnerUserId: m.owner_user_id ?? null,
  });
  if (!target) return false;
  try {
    const switched = await switchMissionBackend(missionId, {
      backend: target.backend,
      model: target.model,
      message: prompt,
      inputOrigin,
      cause: 'fallback',
      causeDetail: `${current ?? 'default backend'} ${cooldownReason(current)}`,
    });
    if (!switched || switched.mode !== 'backend') return false;
    console.warn(
      `[wake] mission ${missionId.slice(0, 8)} switched to ${target.backend} ` +
      `(backend ${current ?? 'default'} exhausted) — context preserved`,
    );
    return true;
  } catch (err) {
    // The normal path would resume the mission a person has just stopped.
    if (err instanceof MissionStoppedError) throw err;
    console.warn(
      `[wake] could not swap ${missionId.slice(0, 8)}: ${(err as Error).message}`,
    );
    return false;
  }
}

/**
 * A wake = one orchestrator turn. Split pending messages into those that
 * justify a turn RIGHT NOW and those that can ride along with the next one.
 *
 * Why (2026-08-21): a single `code` task produces up to FOUR returns
 * — code, its review, its merge, its doc — and each one woke the pilot. Three
 * of those four turns had no decision to make: the chain continues on its own
 * (verification-loop creates the review, then the merge; the doc leads
 * nowhere). Hence the burst the user described.
 *
 * Anything that is NOT a work return (blockage recap, request, correlated
 * response) stays urgent by construction: the wake-loop has no way to judge
 * its contents, and we never drop a signal by default. Informational messages
 * never get here (see `callsForTurn`).
 */
function splitByUrgency(messages: AgentMessageRow[]): {
  urgent: AgentMessageRow[];
  held: AgentMessageRow[];
} {
  const urgent: AgentMessageRow[] = [];
  const held: AgentMessageRow[] = [];
  for (const m of messages) {
    const ret = returnPayloadOf(m);
    if (!ret) { urgent.push(m); continue; }
    if (!returnIsUrgent(ret)) { held.push(m); continue; }
    // Task of a BATCH still in progress: the wake-loop will send a
    // consolidated recap anyway when the whole group is finished (evaluateGroupComplete).
    // Waking on top of that for every slice is N turns for a batch of N — the
    // burst of 10 returns on 2026-08-21. A blockage is not concerned: it
    // goes through the `task_blocked` recap, which is not a work return.
    if (ret.task_status === 'DONE' && ret.group_id && dbApi.groupHasActiveTasks(ret.group_id)) {
      held.push(m);
      continue;
    }
    urgent.push(m);
  }
  return { urgent, held };
}

/** `isUrgentReturn` with what only the database knows: a follow-up, a handed-in result. */
function returnIsUrgent(ret: ReturnPayload): boolean {
  const followUp = ret.task_id ? dbApi.hasFollowUpTask(ret.task_id) : false;
  return isUrgentReturn(ret, followUp, ret.task_id ? resultHandedIn(ret.task_id) : false);
}

/** The worker handed its result in: a fenced landing holds its sha, or the task closed since. */
function resultHandedIn(taskId: string): boolean {
  const task = dbApi.getTask(taskId);
  if (!task) return false;
  if (task.status === 'DONE') return true;
  if (task.status !== 'IN_PROGRESS') return false;
  const row = landingOf(taskId);
  return !!row?.result_sha && row.state !== 'landing_failed';
}

/**
 * A fenced worker's return after its hand-in: the task still says IN_PROGRESS until the
 * landing, the return holds nothing to read. The landing's own close or block follows.
 */
export function isBareHandIn(m: AgentMessageRow): boolean {
  const ret = returnPayloadOf(m);
  return !!ret?.task_id && ret.task_status === 'IN_PROGRESS' && resultHandedIn(ret.task_id) && !returnIsUrgent(ret);
}

/** A message that calls for a turn of its own: anything but a work return held as "no decision". */
function wouldWake(m: AgentMessageRow): boolean {
  const ret = returnPayloadOf(m);
  return !ret || returnIsUrgent(ret);
}

/** Task ids of a task's `deps` column, or none when it does not parse. */
function depsOfTask(task: TaskRow): string[] {
  let deps: unknown;
  try { deps = JSON.parse(task.deps ?? '[]'); } catch { return []; }
  return Array.isArray(deps) ? deps.filter((d): d is string => typeof d === 'string') : [];
}

/**
 * A merge below this task (in its own chain) closed DONE with its sha: the work
 * the task belongs to is integrated already.
 */
function chainIntegrated(taskId: string): boolean {
  const lineage = dbApi.listTaskLineage(taskId);
  if (!lineage) return false;
  const below = new Set([taskId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of lineage) {
      if (below.has(t.id) || !depsOfTask(t).some((d) => below.has(d))) continue;
      below.add(t.id);
      grew = true;
    }
  }
  return lineage.some((t) => t.id !== taskId && below.has(t.id) && t.type === 'merge' && t.status === 'DONE' && !!t.merged_commit_sha);
}

/**
 * A message about work the General already integrated: a return of a step of the
 * chain (a review's pass arriving after `task_integrate` landed the branch), or a
 * "ready to integrate" for a merge task no longer waiting. Live run 09/12/2026: the
 * General was woken once more for a review pass of a branch it had already landed.
 * A BLOCKED return is never one of them.
 */
export function aboutIntegratedWork(m: AgentMessageRow): boolean {
  const ret = returnPayloadOf(m);
  if (ret) {
    if (!ret.task_id || ret.task_status === 'BLOCKED' || ret.task_type === 'merge') return false;
    return chainIntegrated(ret.task_id);
  }
  let payload: unknown;
  try { payload = JSON.parse(m.payload); } catch { return false; }
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, unknown>;
  if (p.kind !== 'wake_recap' || p.wake_reason !== 'merge_ready' || typeof p.task_id !== 'string') return false;
  const merge = dbApi.getTask(p.task_id);
  return !!merge && merge.status === 'DONE' && !!merge.merged_commit_sha;
}

/**
 * Takes messages about already-integrated work out of delivery: marked read
 * (`picked`), kept on record. Returns what is left to deliver.
 */
function dropIntegratedReturns(agent: string, messages: AgentMessageRow[]): AgentMessageRow[] {
  const left: AgentMessageRow[] = [];
  let dropped = 0;
  for (const m of messages) {
    if (aboutIntegratedWork(m) && dbApi.pickMessage(m.id)) { dropped++; continue; }
    left.push(m);
  }
  if (dropped > 0) console.log(`[wake] ${agent}: ${dropped} return(s) about work already integrated — marked read, not delivered`);
  return left;
}

async function flushWake(agent: string): Promise<void> {
  const st = stateFor(agent);
  // Synchronous in-flight guard: closes the race window before
  // `wakeMissions` is populated (see WakeState.flushing). Set BEFORE any await.
  if (st.flushing) return;
  st.flushing = true;
  try {
    await flushWakeInner(agent, st);
  } finally {
    st.flushing = false;
  }
}

async function flushWakeInner(agent: string, st: WakeState): Promise<void> {
  // Single-flight: a wake mission is already in flight for this agent (entry
  // present = spawned and not yet completed → its pick at completion will drain
  // the queue). We do NOT test `isRunning`: one-shot backends (codex) have
  // no live process between their turn and mission_complete, which would reopen
  // the double-spawn window. The entry is cleaned in handleMissionComplete,
  // and the reaper finalizes any orphan (→ mission_complete) within ~60 s.
  for (const ag of wakeMissions.values()) {
    if (ag === agent) return;
  }

  const queued = deliverablePending(agent);
  if (queued.length === 0) {
    st.spawnFailures = 0;
    st.retryAfter = 0;
    return;
  }

  // The recipient may be gone (team deleted while returns were in flight).
  // Spawning it can only fail, every sweep: give the messages up once.
  if (!agentExists(agent)) {
    const n = dbApi.expirePendingMessages(queued.map((m) => m.id));
    console.warn(`[wake] ${agent} no longer exists: ${n} undeliverable message(s) expired`);
    return;
  }
  if (Date.now() < st.retryAfter) return; // backing off after a failed spawn
  // The General's conversation is being compacted in place or moving to a person's new chat: what
  // comes back waits, pending, and goes to the current conversation once it runs again (its next
  // turn's end wakes this agent again). Never a wake mission meanwhile: it would take over the
  // General's session (live test 5, 2026-12-08).
  if (generalRolloverActive(agent)) {
    console.log(`[wake] ${agent}: its General conversation is compacting or moving — ${queued.length} msg(s) wait for it`);
    return;
  }

  // Wait until this batch's follow-up chains have been EVALUATED before
  // judging their urgency. Without this rendezvous, `hasFollowUpTask`
  // answers on a Kanban where the review is not yet created and the return looks
  // terminal: the pilot wakes for a chain that was going to continue on its
  // own. The old version bet on DEBOUNCE_MS (1 s) > duration of the
  // chain, whereas the chain starts with a `git diff` that has a 5 s timeout.
  const chained = await awaitChainBarriers(
    queued.map((m) => returnPayloadOf(m)?.task_id).filter((id): id is string => !!id),
    CHAIN_WAIT_MAX_MS,
  );
  if (!chained) {
    console.warn(
      `[wake] ${agent}: follow-up chain(s) not evaluated after ${CHAIN_WAIT_MAX_MS / 1000}s — ` +
      `urgency decided from the current Kanban state`,
    );
  }
  // Re-read after the wait: in normal operation it lasts a few ms, but
  // nothing guarantees an agent has not consumed a message in the meantime
  // (`agent_pick_message`). We only deliver what is STILL pending.
  const pending = dropIntegratedReturns(agent, deliverablePending(agent));
  if (pending.length === 0) return;

  // Nothing urgent in the batch → do not spend an orchestrator turn on
  // this. Messages stay `pending` and will go out, grouped, with the first
  // return that actually calls for a decision. The hold ceiling guarantees
  // they will not rot if that urgent return never arrives.
  const { urgent, held } = splitByUrgency(pending);
  if (urgent.length === 0) {
    const oldest = Math.min(...held.map((m) => m.created_at));
    if (Date.now() - oldest < DEFERRED_HOLD_MS) {
      if (st.heldCount !== held.length) {
        st.heldCount = held.length;
        console.log(
          `[wake] ${agent}: ${held.length} return(s) require no decision — ` +
          `merged into the next digest (no wake)`,
        );
      }
      return;
    }
    // Fable analysis 09/12/2026: forcing these in woke the General ten minutes after
    // the run for two documentation returns. Nothing in them needs a decision (that
    // is why they were held): they are marked read and stay on record.
    const read = held.filter((m) => dbApi.pickMessage(m.id)).length;
    console.log(
      `[wake] ${agent}: ${read} return(s) held for ` +
      `${Math.round((Date.now() - oldest) / 60_000)} min need no decision — marked read, not delivered`,
    );
    st.heldCount = 0;
    return;
  }
  st.heldCount = 0;

  // FIRST RULE: deliver into the mission that commissioned the work. What
  // comes back has no precise destination (or could not be delivered) and
  // takes the historical path: spawn a wake mission.
  const unrouted = await routeToOwnerMissions(agent, pending, new Set(held.map((m) => m.id)));
  if (unrouted.every((m) => st.stoppedBatch.has(m.id))) return;
  // Something new arrived: what the stop held back goes out too, in its order.
  st.stoppedBatch.clear();
  const deliverable = requestDeliveryBatch(unrouted);
  if (deliverable.length === 0) return;
  // A wake mission needs the General's place too: while a project's chat works in it, wait.
  if (generalWorkingUnattended(deliveryOwner(deliverable), agent)) {
    for (const m of deliverable) {
      const found = ownerMissionOf(m, agent);
      if (found) dbApi.pinPendingMessage(m.id, found);
    }
    return;
  }

  // Back-pressure (anti-freeze): at the global cap / under overload, defer and
  // retry in BACKPRESSURE_RETRY_MS (the recurring sweep retries too).
  // The General's own turn takes no worker place: a full set of workers must still be able to wake it.
  let mainName: string | null = null;
  try { mainName = mainAgentName(); } catch { mainName = null; }
  const adm = canSpawnMission({ placeExempt: !!mainName && agent.toLowerCase() === mainName.toLowerCase() });
  noteWakeHold(agent, adm);
  if (!adm.ok) {
    st.backpressureRetries += 1;
    recordWakeEvidence(
      agent,
      deliverable,
      st.backpressureRetries > 1 ? 'retry' : 'backlog',
      `backpressure:${agent}:${deliverable.map((m) => m.id).sort().join(',')}`,
    );
    console.log(`[wake] wake ${agent} deferred (${st.backpressureRetries}×): ${adm.reason}`);
    if (st.backpressureRetries >= MAX_BACKPRESSURE_RETRIES && !st.backpressureEscalated) {
      st.backpressureEscalated = true;
      const minutes = Math.round((st.backpressureRetries * BACKPRESSURE_RETRY_MS) / 60_000);
      notifyUser(
        `Wake loop blocked by back-pressure: ${agent}`,
        [
          `Wake for agent \`${agent}\` has been deferred for ${st.backpressureRetries}`,
          `attempt(s) (~${minutes} min).`,
          `Reason: ${adm.reason}.`,
          ``,
          `${deliverable.length} message(s) are waiting in its inbox and cannot be processed.`,
          `Likely cause: global mission cap reached (paused/zombie mission?) or`,
          `high machine load. Check the state of live missions.`,
        ].join('\n'),
        {
          message: daemonMessage('wake_backpressure_stalled', {
            agent,
            attempts: st.backpressureRetries,
            minutes,
            reason: adm.reason ?? '',
            waiting: deliverable.length,
          }),
        },
      );
    }
    if (!st.timer) {
      st.timer = setTimeout(() => {
        st.timer = null;
        flushWake(agent).catch((err) =>
          console.error(`[wake] flush error for ${agent}: ${(err as Error).message}`),
        );
      }, BACKPRESSURE_RETRY_MS);
    }
    return;
  }
  // Admission OK → start again on a clean back-pressure counter.
  st.backpressureRetries = 0;
  st.backpressureEscalated = false;

  const spawnedAt = Date.now();
  // T-5: a bare hand-in is picked with the rest, not shown (`isBareHandIn`).
  const bare = deliverable.filter((m) => !isBareHandIn(m));
  const shownDeliverable = bare.length > 0 ? bare : deliverable;
  const instruction = [
    `${shownDeliverable.length} inbox message(s) below, already picked for you.`,
    `Act where a decision is needed, then go on with the plan; no chat reply to a status-only return.`,
    ``,
  ].join('\n') + '\n';
  const digest = presentInboxDigest(shownDeliverable, { displayName: digestDisplayName });
  const composed = composePrompt([
    { kind: 'instruction', text: instruction },
    ...digest.presentation.parts,
  ], digest.presentation.segments);
  const prompt = composed.text;
  const ownerUserId = deliveryOwner(deliverable);
  // Reserved in the same synchronous run as the admitting check above (nothing
  // awaited in between), until the mission is live or its launch failed.
  const releaseSlot = reserveStart();
  try {
    // Resume only if (a) the agent does not already have an active mission (otherwise
    // collision on the --resume transcript) AND (b) its backend knows how to resume
    // ANOTHER mission's session. A per-mission scratch (codex, grok) does not
    // know how: the wake mission is born with an empty HOME, --resume finds
    // nothing and the turn is lost (codex crashes in ~200 ms "no rollout
    // found" — that is what prevented ANY wake of TIMON.main). With the content
    // injected into the prompt, a fresh session loses nothing essential.
    const latest =
      !deliverable.some((m) => m.kind === 'request') && !isAgentLive(agent) && canResumeForeignSession(agent)
        ? dbApi.getLatestSessionForAgent(agent, ownerUserId)
        : null;
    // Never the session of a superseded General conversation: resuming it in a
    // wake mission is resuming that conversation all the same.
    const latestMission = latest ? dbApi.getMissionBySessionId(latest) : null;
    const session = latestMission && supersededConversation(latestMission.id) ? null : latest;
    // Agent backend exhausted: the wake would be born dead. Spawn it on the
    // fallback — this is exactly the case that produced the cascade of dead
    // missions on 2026-08-20 (each return woke a `.main` with no quota).
    // The series these returns come from may carry an orchestrator-specific
    // fallback plan; failing that we fall back to the global setting.
    const wakeSeries = deliverable.map((m) => seriesPilotOf(m, agent)?.seriesId).find(Boolean) ?? null;
    // The General is never redirected to another provider on its own.
    const generalStays = isBackendCoolingDown(loadConfig(agent).backend ?? null)
      && generalKeepsBackend(agent, loadConfig(agent).backend ?? null);
    const redirect = generalStays ? null : await redirectIfStillDry(loadConfig(agent).backend ?? null, {
      seriesId: wakeSeries,
      scope: 'orchestrator',
      fromModel: loadConfig(agent).model ?? null,
      ownerUserId,
    });
    if (redirect) {
      console.warn(`[wake] wake ${agent} redirected to ${redirect.backend} (backend exhausted)`);
    }
    // Read before the spawn, which may give the new row the same session id.
    const resumesUserSession = !redirect && resumesUserConversation(session);
    const missionId = await spawnAgent(
      agent,
      prompt,
      { channel: 'wake', meta: { parent_agent: agent } },
      {
        // A session belongs to its provider: we do not resume it on a
        // different CLI (resume would fail, silently empty conversation).
        explicitResume: redirect ? null : session,
        backendOverride: redirect?.backend ?? null,
        modelOverride: redirect?.model ?? null,
        // The chat names the real author of the digest, not the human.
        origin: { ...originOfDigest(deliverable), presentation: composed.presentation },
        ownerUserId,
        // Dropped when the mission is live: the start then counts as running, not twice.
        admissionSlot: releaseSlot,
        // Short human title: without it the UI takes the first prompt line
        // ("N inbox message(s) below…") as the mission name.
        title: `New message for ${agent}`,
      },
    );
    if (resumesUserSession) dbApi.markMissionUserEngaged(missionId);
    // Delivery = injection into the prompt. `spawnAgent` did NOT throw → the first
    // turn was dispatched → the content is in the agent's transcript (durable).
    // So we mark picked RIGHT NOW: that is the correct "delivered" signal.
    //
    // Why NOT wait for the mission to complete: a wake mission is
    // AUTONOMOUS (channel `wake`) → it does its turn, goes idle, and the reaper
    // kills it at 10 min → it ends as `failed`, NEVER `completed`. Picking only
    // on `completed` therefore never fired → messages stayed pending
    // → the recurring sweep re-delivered every 30 s = spam loop (observed bug).
    // Residual risk (mission dies BEFORE acting) is rare: the known cause
    // (stale codex resume) is neutralized by `canResumeForeignSession` above, and the
    // content of a recap remains re-derivable from durable state (Kanban tasks) at boot.
    for (const m of deliverable) dbApi.pickMessage(m.id);
    // THIS mission becomes the pilot of the projects these
    // returns come from: later ones will be delivered INTO it instead of spawning others.
    adoptSeries(deliverable, agent, missionId);
    wakeMissions.set(missionId, agent);
    st.lastWakeAt = spawnedAt;
    st.spawnFailures = 0;
    st.retryAfter = 0;
    recordWakeEvidence(
      agent,
      deliverable,
      'delivered',
      `spawn:${missionId}:${deliverable.map((m) => m.id).join(',')}`,
    );
    console.log(`[wake] wake ${agent} (mission ${missionId.slice(0, 8)}, ${deliverable.length} msg delivereds)`);
  } catch (err) {
    if (err instanceof MissionStoppedError) {
      st.stoppedBatch = new Set(unrouted.map((m) => m.id));
      console.log(`[wake] wake ${agent} stopped by a person while it launched: ${unrouted.length} msg(s) wait for the next one`);
      return;
    }
    recordWakeEvidence(
      agent,
      deliverable,
      'error',
      `spawn-fail:${agent}:${deliverable.map((m) => m.id).sort().join(',')}:${st.spawnFailures + 1}`,
    );
    recordSpawnFailure(agent, st, deliverable, err);
  } finally {
    releaseSlot();
  }
}

/**
 * A wake held back by the launch boundary has a `launch_deferrals` row with
 * the reason (subject `wake:<agent>`); an admitted one drops it. Every refusal
 * of `canSpawnMission` carries one (also the global cap and high load).
 */
export function noteWakeHold(agent: string, adm: ReturnType<typeof canSpawnMission>): void {
  const id = `wake:${agent}`;
  if (adm.ok) { clearLaunchDeferral('mission', id); return; }
  if (!adm.refusal) return;
  recordLaunchDeferral({ subjectKind: 'mission', subjectId: id, code: adm.refusal.code, reason: adm.refusal.reason, nextStep: adm.refusal.nextStep });
}

function agentExists(agent: string): boolean {
  try {
    return existsSync(agentDir(canonicalAgentName(agent)));
  } catch {
    return false; // a name that cannot even be a directory is not an agent
  }
}

/** Account a wake mission acts as. A message carries its owner from insertion
 *  (`enqueueMessage`); one that predates that, or came from a system sender, is
 *  attributed from what produced it, so a user's Claude account is not refused
 *  to a mission "without an owner". A request keeps its own: its replies are
 *  matched on that exact owner. Null stays null — an instance account is a
 *  legitimate launcher, and accounts are never loosened to make a wake pass. */
function deliveryOwner(batch: AgentMessageRow[]): string | null {
  const first = batch[0]!;
  if (first.owner_user_id || first.kind === 'request') return first.owner_user_id ?? null;
  for (const m of batch) {
    const task = returnPayloadOf(m)?.task_id ? dbApi.getTask(returnPayloadOf(m)!.task_id!) : null;
    const owner = task?.owner_user_id
      ?? dbApi.missionOwnerId(m.from_mission)
      ?? (m.to_mission ? dbApi.missionOwnerId(m.to_mission) : null);
    if (owner) return owner;
  }
  return null;
}

/** Verified owner of one cause (message); null when unknown. */
function causeOwner(m: AgentMessageRow): string | null {
  if (m.owner_user_id) return m.owner_user_id;
  // A request carries its owner itself (as in the batch owner above): never inferred from missions.
  if (m.kind === 'request') return null;
  const task = returnPayloadOf(m)?.task_id ? dbApi.getTask(returnPayloadOf(m)!.task_id!) : null;
  return task?.owner_user_id
    ?? dbApi.missionOwnerId(m.from_mission)
    ?? (m.to_mission ? dbApi.missionOwnerId(m.to_mission) : null);
}

function causeKeyOf(m: AgentMessageRow): string {
  return returnPayloadOf(m)?.task_id ?? (m.kind === 'request' ? `request:${m.id}` : `msg:${m.id}`);
}

/**
 * One wake evidence row per cause. Mixed/unclear owner across the batch →
 * a single unassigned bump (null owner) and no per-cause rows.
 * Supervision-only: lookups and hooks run inside observe so a throw never
 * turns a delivered wake into a spawn failure.
 */
export function recordWakeEvidence(
  agent: string,
  batch: AgentMessageRow[],
  wakeClass: 'delivered' | 'error' | 'backlog' | 'retry',
  deliveryId: string,
): void {
  observe('wake.recordWakeEvidence', () => {
    const owners = new Set<string>();
    let unclear = false;
    for (const m of batch) {
      const o = causeOwner(m);
      if (!o) { unclear = true; break; }
      owners.add(o);
    }
    if (unclear || owners.size !== 1) {
      hookWake({
        deliveryId,
        ownerUserId: null,
        agent,
        causeKey: 'mixed',
        class: wakeClass,
      });
      return;
    }
    const owner = [...owners][0]!;
    const seen = new Set<string>();
    for (const m of batch) {
      const cause = causeKeyOf(m);
      if (seen.has(cause)) continue;
      seen.add(cause);
      const task = returnPayloadOf(m)?.task_id ? dbApi.getTask(returnPayloadOf(m)!.task_id!) : null;
      hookWake({
        deliveryId: `${deliveryId}:${cause}`,
        ownerUserId: owner,
        agent,
        causeKey: cause,
        class: wakeClass,
        ...runFieldsOf(task?.mission_id ?? m.to_mission ?? m.from_mission),
      });
    }
  });
}

/** A wake spawn threw. Back off, and past the ceiling give the batch up: the
 *  messages are expired and the user is told ONCE. The message used to stay
 *  pending and be re-delivered by every sweep, forever. */
function recordSpawnFailure(agent: string, st: WakeState, batch: AgentMessageRow[], err: unknown): void {
  const reason = (err as Error).message;
  st.spawnFailures += 1;
  const ceiling = err instanceof BackendAccountError ? MAX_ACCOUNT_FAILURES : MAX_SPAWN_FAILURES;
  console.error(`[wake] failed to spawn wake ${agent} (${st.spawnFailures}/${ceiling}): ${reason}`);
  if (st.spawnFailures < ceiling) {
    st.retryAfter = Date.now() + spawnRetryDelayMs(st.spawnFailures);
    return;
  }
  const n = dbApi.expirePendingMessages(batch.map((m) => m.id));
  st.spawnFailures = 0;
  st.retryAfter = 0;
  notifyUser(
    `Wake abandoned: ${agent}`,
    [
      `${agent} could not be woken ${ceiling} times in a row, so ${n} message(s) addressed to it`,
      `were set aside (status \`expired\`) instead of being retried.`,
      ``,
      `Last error: ${reason}`,
    ].join('\n'),
    { message: daemonMessage('wake_abandoned', { agent, ceiling, expired: n, error: reason }) },
  );
}

/** Test-only. */
export function spawnRetryDelayMs(failures: number): number {
  return Math.min(SPAWN_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), SPAWN_RETRY_MAX_MS);
}

/** Test-only: lets a test skip the wait of the backoff. */
export function expediteWakeRetry(agent: string): void {
  const st = wakeStates.get(agent);
  if (st) st.retryAfter = 0;
}

/** Count a blocked-wake for this group and return the current total. The
 *  counter resets to zero if the last blockage is older than
 *  GROUP_COUNTER_RESET_MS. */
export function bumpBlockedCounter(key: string): number {
  const now = Date.now();
  // A counter past the window restarts at 1 on its next bump anyway: dropping
  // it now is the same behaviour, minus one entry per task that ever blocked.
  if (blockedWakes.size >= BLOCKED_WAKES_SWEEP_AT) {
    for (const [k, v] of blockedWakes) if (now - v.lastAt > GROUP_COUNTER_RESET_MS) blockedWakes.delete(k);
  }
  const cur = blockedWakes.get(key);
  if (!cur || now - cur.lastAt > GROUP_COUNTER_RESET_MS) {
    blockedWakes.set(key, { count: 1, lastAt: now });
    return 1;
  }
  cur.count += 1;
  cur.lastAt = now;
  return cur.count;
}

/** Test-only. */
export function blockedWakeEntries(): number {
  return blockedWakes.size;
}

/** Said to the pilot BEFORE it tries a requeue the route would refuse
 *  (TIM-0065, crash-loop.ts): otherwise it learns the rule from a 409. */
function crashLoopNotice(task: TaskRow): string {
  if (!diedOfSystemCause(task)) return '';
  const deaths = task.requeue_count ?? 0;
  if (deaths >= CRASH_LOOP_HARD_CEILING) {
    return `Crash loop: ${deaths} system deaths. A requeue by an agent is refused; only a human can restart it — escalate, do not recreate it as a new task.`;
  }
  if (deaths >= MAX_SYSTEM_REQUEUES) {
    return `Crash loop: ${deaths} system deaths, automatic retries exhausted. Requeuing it unchanged is refused: `
      + `change its agent, backend or model in the same update, or escalate.`;
  }
  return '';
}

export function handleTaskBlocked(taskId: string, reason: string | null, opts: { byPerson?: boolean } = {}): void {
  const task = dbApi.getTask(taskId);
  if (!task || isMirrorTask(task)) return;
  // A person blocked it from the interface (a cancellation, "do not relaunch"):
  // handing it to the pilot would ask an agent to undo their decision.
  // `updateTaskStatus` already marked the return as given.
  if (opts.byPerson) {
    console.log(`[wake] task ${taskId} blocked by a person: the pilot is not woken`);
    return;
  }
  const agent = orchestratorForTask(task);
  const counterKey = task.group_id ?? `task:${taskId}`;
  const wakes = bumpBlockedCounter(counterKey);

  const reasonText = reason ?? task.blocked_reason ?? '(unspecified)';

  // Anti-loop: too many closely spaced blockages on this group → stop
  // waking the orchestrator (which re-queues in a loop) and escalate to the user.
  if (wakes > MAX_BLOCKED_WAKES_PER_GROUP) {
    notifyUser(
      `Blocking loop detected; intervention required: ${task.title}`,
      [
        `Task ${taskId} (group ${task.group_id ?? 'none'}) has been blocked ${wakes} times`,
        `in a row. The wake loop stopped waking the orchestrator to break the`,
        `loop. Reason for the last blockage: ${reasonText}.`,
        ``,
        `Unblock it manually after review (UI Kanban → task ${taskId}).`,
      ].join('\n'),
      {
        taskId,
        fromMission: task.mission_id,
        message: daemonMessage('blocking_loop_detected', {
          title: task.title,
          taskId,
          group: task.group_id ?? 'none',
          wakes,
          reason: reason ?? task.blocked_reason ?? 'none',
        }),
      },
    );
    // The user holds it now: a restart must not hand it back to the pilot.
    dbApi.markTaskReturnNotified(taskId);
    return;
  }

  // Into the conversation that leads the job (live test F5, 04/12/2026): without a
  // target the recap woke a fresh mission that knew nothing of the assignment.
  const { lead, knowsJob } = leadOf(task);
  const body = [
    `Task BLOCKED: \`${task.id}\` (type \`${task.type}\`, agent \`${task.agent_name}\`)`,
    `Title: ${task.title}`,
    `Reason: ${reasonText}`,
    // How far the worker got by its own step list, when it kept one.
    task.mission_id ? progressLine(missionStepProgress(task.mission_id)) ?? '' : '',
    task.branch_name ? `Branch: \`${task.branch_name}\` (base \`${task.base_branch ?? 'main'}\`)` : '',
    task.group_id ? `Group: \`${task.group_id}\`` : '',
    crashLoopNotice(task),
    sandboxCascadeNotice(task, reasonText),
    ``,
    `Decide what comes next: fix/re-queue, reassign, spawn a diagnostic coder,`,
    `abandon, or escalate through notifyUser.`,
    ...(knowsJob ? [] : takeOverContext(task)),
  ].filter(Boolean).join('\n');

  enqueueRecap(lead?.agent_name ?? agent, task.mission_id, `Task blocked: ${task.title}`, body, taskId, task.owner_user_id, {
    toMission: lead?.id ?? null,
  });
  // The pilot has been served: the `mission_complete` that this mission's death
  // will produce (sometimes 10 min later) would have nothing more to tell it.
  dbApi.markTaskReturnNotified(taskId);
  scheduleWake(lead?.agent_name ?? agent);
}

/**
 * The main agent's mission that leads `task`: the creator of the task or, for a
 * review, merge or repair that follows a code task, of the nearest task up its
 * chain that names one. Null when that creator is no mission of the main agent
 * (an ordinary orchestrator keeps its own routing) or when none is left; the
 * recap must then carry the job itself (`takeOverContext`).
 */
export function leadingMainMission(task: TaskRow): MissionRow | null {
  return leadOf(task).lead;
}

/**
 * `leadingMainMission`, and whether that conversation saw the job. A creator
 * that is a superseded General conversation hands over to the person's current
 * one (`currentConversationRoute`), which never saw the assignment; with none
 * to take its place there is no lead and the recap takes the wake-mission path.
 */
function leadOf(task: TaskRow): { lead: MissionRow | null; knowsJob: boolean } {
  const main = mainAgentName();
  for (const t of dbApi.listTaskAncestors(task.id)) {
    if (!t.creator_mission_id) continue;
    const mission = dbApi.getMission(t.creator_mission_id);
    if (!mission) continue;
    const ofMain = generalStore.isGeneralMission(mission.id) || (main !== null && sameAgent(mission.agent_name, main));
    if (!ofMain) return { lead: null, knowsJob: false };
    const project = projectOfTaskRow(task) ?? dbApi.projectsOfConversation(mission.id)[0] ?? null;
    const home = project && !generalStore.isGeneralMission(mission.id) ? projectHome(project, mission.owner_user_id ?? null) : null;
    const route = home ?? currentConversationRoute(mission.id);
    const lead = route ? dbApi.getMission(route.missionId) ?? null : null;
    return { lead, knowsJob: lead?.id === mission.id };
  }
  return { lead: null, knowsJob: false };
}

/** Longest assignment text a recap repeats: the brief, not a document. */
const TAKE_OVER_DESCRIPTION_MAX = 1500;

/**
 * What a conversation that never saw the job needs to take it over (the maintainer,
 * 04/12/2026: whoever handles a blocked task must know what to do): the
 * original assignment, the branches, and what is expected next.
 */
export function takeOverContext(task: TaskRow): string[] {
  const chain = dbApi.listTaskAncestors(task.id);
  const root = chain[chain.length - 1] ?? task;
  const branch = chain.map((t) => t.branch_name).find((b): b is string => !!b?.startsWith('timon/task/'))
    ?? root.branch_name;
  const base = task.base_branch ?? root.base_branch ?? 'main';
  const description = (root.description ?? '').trim();
  const brief = description.length > TAKE_OVER_DESCRIPTION_MAX
    ? `${description.slice(0, TAKE_OVER_DESCRIPTION_MAX)}…`
    : description;
  const next = task.type === 'merge'
    ? [
      `Expected next: the integration of \`${branch ?? 'the task branch'}\` into \`${base}\` stopped. Create a code task for a worker`,
      `with base \`${branch ?? 'the task branch'}\` to merge \`${base}\` into it and resolve the conflict (its copy carries`,
      `\`origin/${base}\`), let its review pass, then integrate again with task_integrate on the merge task that follows it.`,
    ]
    : [`Expected next: decide from the reason above; the assignment is below, so you can brief a worker without asking anyone.`];
  return [
    `No conversation of yours leads this task any more: this is the job you take over.`,
    root.id === task.id
      ? `Assignment: ${root.title}`
      : `Original assignment: ${root.title} (\`${root.id}\`, type \`${root.type}\`)`,
    brief ? `Description: ${brief}` : '',
    branch ? `Task branch: \`${branch}\` → base \`${base}\`` : `Base: \`${base}\``,
    ...next,
  ].filter(Boolean);
}

/**
 * Boot pass over the BLOCKED tasks: hands the pilot only those it has not
 * been told about. Every BLOCKED task used to be re-sent at each start, so a
 * task cancelled by its maintainer came back to the pilot after every restart
 * (three "Task blocked" for the same decision, 2026-11-06). Skipped: a task
 * whose return is already given (`return_notified` — its recap went out, a
 * person blocked it, a scope stop silenced it, the user holds an escalated
 * loop), unless the recap it got expired unread. A recap still pending is
 * delivered by the inbox sweep, never doubled. Returns how many it presented.
 */
export function representBlockedTasks(): number {
  const blocked = dbApi.listTasks('BLOCKED').filter((t) => !isMirrorTask(t));
  const told = blocked.filter((t) => t.return_notified === 1);
  const recaps = dbApi.latestTaskRecapStatus(WAKE_SENDER, told.map((t) => t.id));
  let presented = 0;
  for (const t of blocked) {
    if (t.return_notified === 1 && recaps.get(t.id) !== 'expired') continue;
    handleTaskBlocked(t.id, t.blocked_reason);
    presented++;
  }
  return presented;
}

/** How recent a system death must be for the boot sweep to replay its task. */
export const BOOT_REQUEUE_MAX_AGE_MS = 24 * 60 * 60_000;

/** When the task was blocked by its death: the end of the mission that died,
 *  which the block leaves attached. `updated_at` moves with any later edit
 *  (title, priority, worktree), so it is only the fallback. */
function systemDeathAt(task: TaskRow): number {
  const m = task.mission_id ? dbApi.getMission(task.mission_id) : null;
  return m?.ended_at ?? task.updated_at;
}

/** Expires the "Task blocked" recaps still unread for tasks that are no
 *  longer blocked: the pilot would otherwise be woken on a stale state and
 *  might recreate or reassign a task that is already queued again. */
function expireBlockedRecaps(taskIds: ReadonlySet<string>): number {
  if (taskIds.size === 0) return 0;
  const stale = dbApi.listAllInbox({ status: 'pending', limit: 500 }).filter((m) => {
    if (m.from_agent !== WAKE_SENDER) return false;
    try {
      const p = JSON.parse(m.payload) as { kind?: unknown; task_id?: unknown; title?: unknown };
      return p.kind === 'wake_recap' && typeof p.task_id === 'string' && taskIds.has(p.task_id)
        && typeof p.title === 'string' && p.title.startsWith('Task blocked:');
    } catch {
      return false;
    }
  });
  return dbApi.expirePendingMessages(stale.map((m) => m.id));
}

/**
 * Boot pass that sends back to PENDING the tasks a recent system death left
 * BLOCKED once their automatic retries ran out (TIM-0149). A restart often
 * removes the very cause (a reboot that killed the missions, an overloaded
 * backend), and those tasks otherwise waited for a human to notice them.
 *
 * Bounded so a restart never turns into a spending spree:
 *   - only a replayable cause that counts toward the crash loop: a quota, an
 *     auth failure or a stop is not cured by a restart, and a death that is
 *     not counted would let a task be replayed at every boot;
 *   - only a task blocked less than `BOOT_REQUEUE_MAX_AGE_MS` ago: an update
 *     must not replay weeks-old work (stale reviews cost credits);
 *   - only under `CRASH_LOOP_HARD_CEILING` deaths. The count is never reset
 *     here and each new death still adds one, so a task gets at most a couple
 *     of boot replays before only a human can restart it (TIM-0065).
 *
 * Runs before `representBlockedTasks`, so a replayed task is not also handed
 * to its pilot as blocked. Returns how many tasks it requeued.
 */
export function requeueRecentSystemDeaths(now: number = Date.now()): number {
  const requeued = new Set<string>();
  for (const t of dbApi.listTasks('BLOCKED')) {
    if (isMirrorTask(t) || !diedOfSystemCause(t)) continue;
    const reason = toInterruptionReason(t.interrupted_reason);
    if (!reason || !isRequeueableInterruption(reason)) continue;
    if (now - systemDeathAt(t) >= BOOT_REQUEUE_MAX_AGE_MS) continue;
    const deaths = t.requeue_count ?? 0;
    if (deaths >= CRASH_LOOP_HARD_CEILING) continue;
    dbApi.updateTaskStatus(t.id, 'PENDING');
    // The death is consumed by this replay. Kept, it would outlive a block a
    // person sets before the dispatch, and the next boot would replay the
    // task against their decision. Nothing reads it afterwards: the age check
    // ran above, and the next death writes its own cause and mission.
    dbApi.clearTaskInterruption(t.id);
    // Same backoff as an agent's requeue: an overloaded backend may still be.
    dbApi.deferTask(t.id, now + requeueBackoffMs(Math.max(1, deaths), t.id));
    console.log(`[wake] boot: task ${t.id} requeued after a system death (${reason}, ${deaths}/${CRASH_LOOP_HARD_CEILING} deaths)`);
    requeued.add(t.id);
  }
  const expired = expireBlockedRecaps(requeued);
  if (expired) console.log(`[wake] boot: ${expired} stale "Task blocked" recap(s) expired`);
  return requeued.size;
}

/**
 * TO DO ideas this closure settles, for the pilot: without it the orchestrator
 * goes on ticking them by hand. Read from the PLAN — the chain applies it a
 * tick after this synchronous handler. A failure only drops the mention: it
 * must never cost the return itself.
 */
function todoReturnFields(task: TaskRow): Pick<ReturnPayload, 'todo_closed' | 'todo_progress' | 'todo_os_test'> {
  try {
    const plan = planTodoClosure(task);
    const closed = plan.filter((c) => c.progress === 'done').map((c) => c.todoId);
    // `partial`: sibling chains of the idea are still open (TODO #462).
    // `integrating`: merged into an integration branch only, the idea waits
    // for that branch to land.
    const progress = plan.filter((c) => c.progress !== 'done').map((c) => ({
      id: c.todoId, progress: c.progress,
      ...(c.total ? { landed: c.landed ?? 0, total: c.total } : {}),
      ...(c.integrating ? { integrating: c.integrating } : {}),
    }));
    const osTest = plan.filter((c) => c.osTest).map((c) => c.todoId);
    return {
      ...(closed.length ? { todo_closed: closed } : {}),
      ...(progress.length ? { todo_progress: progress } : {}),
      ...(osTest.length ? { todo_os_test: osTest } : {}),
    };
  } catch (err) {
    console.error(`[wake] TO DO plan failed for ${task.id}: ${(err as Error).message}`);
    return {};
  }
}

/**
 * Send the work return up to the pilot AT TASK CLOSURE.
 *
 * Defect fixed (2026-08-21): the return was enqueued by `notifyParentOnComplete`
 * at PROCESS DEATH, which sometimes happens well after the agent has closed its
 * task. Coder/merger missions: almost immediate. Reviewer missions: they stay
 * `running` until the idle reap — review `b172e022` closed at 09:15 was
 * reported at 09:25, `693469fa` closed at 09:18 at 09:29. The orchestrator
 * therefore learned a `verdict: pass` ten minutes after the chain had already
 * continued without it.
 *
 * The `mission_complete` bus event is NOT touched: `verification-loop.ts` and
 * `doc-task.ts` listen to it to create follow-up tasks. Only the TRIGGER of
 * the message enqueue changes. The duplicate is closed by `return_notified`,
 * read by `notifyParentOnComplete`.
 *
 * Exported so a test can drive it without starting the wake loop (whose boot
 * sweeps and debounced flush would try to spawn real agents).
 */
export function handleTaskDone(taskId: string): void {
  const task = dbApi.getTask(taskId);
  if (!task || task.status !== 'DONE' || isMirrorTask(task)) return;
  if (dbApi.isTaskReturnNotified(taskId)) return;
  const mission = task.mission_id ? dbApi.getMission(task.mission_id) : null;
  // The return no longer depends on `parent_agent` being set. A task closed
  // outside dispatch (typed closure by an agent that was not spawned by the
  // dispatcher, manual close, replay) used to return NOTHING: the pilot saw the
  // Kanban move and never learnt what the work produced. We fall back to the
  // orchestrator resolved for the task, exactly like the `task_blocked` recap
  // right above — so DONE and BLOCKED now report symmetrically.
  const recipient = orchestratorForTask(task);
  // No self-wake: an orchestrator that closes its own task would wake itself in
  // a loop. `mission.agent_name` when the task ran in a mission, the assignee
  // otherwise.
  if (recipient === (mission?.agent_name ?? task.agent_name)) return;
  // A librarian with nothing new to record: handled, not delivered. `task_done` already went out.
  if (isQuietDocReturn(task)) {
    dbApi.markTaskReturnNotified(taskId);
    return;
  }

  dbApi.enqueueMessage({
    id: randomUUID(),
    // Same provenance as the historical return: that is what lets
    // routing-by-mission recover the series and its current pilot. Without a
    // mission, the system mission carries it (an unknown source id would be
    // rejected and the return lost).
    fromMission: mission?.id ?? ensureWakeSystemMission(),
    fromAgent: mission?.agent_name ?? task.agent_name,
    toAgent: recipient,
    toMission: mission?.parent_mission_id ?? task.creator_mission_id ?? null,
    // With no mission the system mission is the sender and carries no owner: the
    // task's own owner keeps the return attributable (TIM-0112).
    ownerUserId: task.owner_user_id ?? undefined,
    kind: 'notification',
    payload: JSON.stringify({
      kind: 'task_closed',
      mission_id: mission?.id ?? null,
      agent: mission?.agent_name ?? task.agent_name,
      task_id: task.id,
      task_title: task.title,
      task_status: task.status,
      task_type: task.type,
      pipeline: task.pipeline,
      merged_commit_sha: task.merged_commit_sha,
      done_comment: task.done_comment,
      summary: task.done_summary,
      blocked_reason: task.blocked_reason,
      // Its code, for the screen to read the reason in the reader's language.
      blocked_reason_code: decodeDaemonMessage(task.blocked_reason_code),
      group_id: task.group_id,
      ...todoReturnFields(task),
    }),
  });
  dbApi.markTaskReturnNotified(taskId);
  // `enqueueMessage` already publishes `agent_message` → scheduleWake. We do not
  // add another: the urgent/held split will decide whether this return deserves a turn.
}

/**
 * Reports the return of a mission WITHOUT a task AT THE END OF ITS TURN.
 *
 * Exact counterpart of `handleTaskDone` for the missions that do not run a
 * task (`mission_spawn` delegation, `timon spawn`). They had no
 * equivalent: their only return left from `notifyParentOnComplete`, hooked to
 * the DEATH OF THE PROCESS. With a persistent backend (claude) that process does not die
 * at the end of a turn, it waits for the idle reap — `TIMON_REAP_IDLE_MS`,
 * 600,000 ms. Measured on 11/09/2026: turn finished at 12:34 → return at 12:48; turn
 * finished at 13:08 → return at 13:20. The pilot received its return ten minutes
 * later, in the middle of another conversation.
 *
 * The reaper keeps its role of freeing a slot; we only take away from it the
 * job of announcing a return. The BUS `mission_complete` event is not
 * touched: only the trigger of the MESSAGE enqueueing changes.
 *
 * Exported so that a test can call it without starting the wake loop.
 */
export function handleMissionTurnComplete(missionId: string, status: 'completed' | 'failed' = 'completed'): void {
  const m = dbApi.getMission(missionId);
  if (!m) return;
  // Chat mission: a human reads the screen, nobody waits for a return in
  // their inbox. `isAutonomousMission` answers true for every task mission, hence
  // the next filter.
  if (!isAutonomousMission(m)) return;
  // Mission carrying a task: the return already left at the task's CLOSING
  // (`handleTaskDone` / `handleTaskBlocked`). Doubling it here would produce the
  // second message this work removes.
  if (m.task_id) return;
  enqueueMissionReturn(missionId, status);
  // `enqueueMessage` already publishes `agent_message` → the wake is scheduled by
  // the bus handler, as for a task return.
}

/** Default silence before a worker the General delegated to is reported to it
 *  (`TIMON_STALL_NOTICE_MS`, `mission-stall.ts`). Well under the hung reap (45 min
 *  by default): the General can still help before the turn is killed. */
export const STALL_NOTICE_MS = STALL_NOTICE_DEFAULT_MS;
/** Stall notices per worker mission. Past it the hung reap and the person take
 *  over: a worker that goes silent again after every hint is not helped by a
 *  fourth one. */
export const MAX_STALL_NOTICES_PER_MISSION = 3;
/** The stall watchdog looks at most this often, whatever the inbox sweep's pace. */
export const STALL_CHECK_EVERY_MS = 60_000;

/** The General mission that delegated this task, or null when a General did not. */
function generalPilotOf(task: TaskRow): MissionRow | null {
  const creator = task.creator_mission_id;
  if (!creator || !generalStore.isGeneralMission(creator)) return null;
  return dbApi.getMission(creator) ?? null;
}

type Liveness = (missionId: string) => { turnActive: boolean; lastActivityAt: number } | null;

/**
 * Tells the General about a worker that has stopped making progress (Kreislauf
 * test 2, 04/12/2026: the General said "I wait, their answers come by
 * themselves" while its workers hung, and nothing ever woke it for that).
 *
 * Read on the recurring sweep, at most once a minute. A worker is the running
 * mission of a task the General created (a General spawns no mission directly,
 * P13 §2.1). It counts as stalled by the rule of `mission-stall.ts`: its
 * process is alive, its turn is still running, and nothing came from it (output,
 * tool progress, event) for `TIMON_STALL_NOTICE_MS`. Left out on purpose:
 *   - the General itself and inbox wake-ups (`source_channel = 'wake'`);
 *   - no live process: its death goes through the interruption path (requeue,
 *     then a "Task blocked" recap at the cap);
 *   - turn over with the task open: the closure question and the idle reap
 *     handle it;
 *   - a turn waiting on a permission card: that wait has its own route.
 * The worker is never stopped here; only the person is not told directly: the
 * General decides whether they are needed.
 *
 * Once per silence, durably: the recap carries `wake_reason` and the worker's
 * mission and when its silence began (`silent_since`); a new one is written only
 * for a later silence, after a sign of life (`wakeRecapHistory`), so neither a restart nor the next sweep doubles
 * it. Returns how many workers it reported. Liveness and the limit are
 * injectable for tests.
 */
export function noticeStalledGeneralWorkers(
  now: number = Date.now(),
  liveness: Liveness = missionLiveness,
  waitsOnPermission: (missionId: string) => boolean = missionHasPendingPermission,
  limitMs: number = stallNoticeMs(),
): number {
  if (limitMs <= 0) return 0;
  let told = 0;
  for (const task of dbApi.listTasks('IN_PROGRESS')) {
    const missionId = task.mission_id;
    if (!missionId || isMirrorTask(task)) continue;
    const general = generalPilotOf(task);
    if (!general) continue;
    const m = dbApi.getMission(missionId);
    if (!m || m.status !== 'running') continue;
    // Never the General itself, never an inbox wake-up: neither is a worker at work.
    if (m.source_channel === 'wake' || generalStore.isGeneralMission(missionId)) continue;
    const live = liveness(missionId);
    if (!live) continue;
    const since = stalledSince({
      worker: true, general: false, wake: false, turnActive: live.turnActive, lastActivityAt: live.lastActivityAt,
      waitsOnPermission: () => waitsOnPermission(missionId),
    }, now, limitMs);
    if (since === null) continue;
    const history = dbApi.wakeRecapHistory(WAKE_SENDER, task.id, 'stalled', missionId);
    // Told about this silence already: the recap recorded its start. An older recap
    // without that field falls back to its own date (written during the silence).
    const toldUpTo = history.lastSilentSince ?? history.lastAt;
    if (toldUpTo !== null && toldUpTo >= since) continue;
    if (history.count >= MAX_STALL_NOTICES_PER_MISSION) continue;
    const minutes = Math.round((now - since) / 60_000);
    const body = [
      `Worker SILENT: \`${task.agent_name}\` on task \`${task.id}\` (type \`${task.type}\`) has made no progress for ${minutes} min.`,
      `Title: ${task.title}`,
      `Silent since: ${new Date(since).toISOString()}`,
      `Its turn is still running, but nothing came from it: no output, no tool progress, no event.`,
      `Worker mission: \`${missionId}\``,
      // Where it stopped, from its own step list (mission-progress.ts); nothing without one.
      progressLine(missionStepProgress(missionId)) ?? '',
      task.branch_name ? `Branch: \`${task.branch_name}\` (base \`${task.base_branch ?? 'main'}\`)` : '',
      ``,
      `What to do now: look at its last events (mission_status). If it is stuck, send it a hint`,
      `(mission_send), or stop it (mission_kill) and requeue the task, on another agent or backend if`,
      `the same one would hang again. If it is legitimately busy (a long test run), leave it: you are`,
      `told once per silence. Do not wait for it to report back by itself. Tell the person only if you need them.`,
    ].filter(Boolean).join('\n');
    enqueueRecap(general.agent_name, missionId, `Worker silent: ${task.title}`, body, task.id, task.owner_user_id, {
      toMission: general.id,
      fields: { wake_reason: 'stalled', mission_id: missionId, silent_since: String(since) },
    });
    scheduleWake(general.agent_name);
    console.log(`[wake] task ${task.id}: worker ${missionId.slice(0, 8)} silent ${minutes} min → General ${general.id.slice(0, 8)} told`);
    told++;
  }
  return told;
}

/**
 * Tells the General that a reviewed branch is ready for it to integrate.
 *
 * With the worker fence on, a passed review creates a merge task that waits for
 * the General's `task_integrate` and is never dispatched (`awaitsGeneral`). The
 * only signal was a notification to the person; the review's own return to the
 * General is a "pass with a follow-up", which the digest holds back for up to
 * ten minutes as "no decision needed" — and it never names the merge task. The
 * General therefore sat idle on work only it may finish.
 *
 * Driven by `task_created`, and at boot for a merge task created while the
 * daemon was going down. Once per merge task, durably: a recap already written
 * for it (pending, delivered or read) is never repeated; only one that expired
 * unread is. Returns whether it wrote one.
 */
export function handleGeneralMergeReady(taskId: string): boolean {
  const task = dbApi.getTask(taskId);
  if (!task || task.status !== 'PENDING' || !awaitsGeneral(task)) return false;
  const given = dbApi.latestTaskRecapStatus(WAKE_SENDER, [task.id]).get(task.id);
  if (given !== undefined && given !== 'expired') return false;
  const general = generalPilotOf(task);
  const agent = general?.agent_name ?? task.agent_name;
  const review = reviewOfMerge(task);
  const root = review?.verification_root_id ? dbApi.getTask(review.verification_root_id) ?? review : review;
  const branch = root?.branch_name ?? review?.branch_name ?? null;
  const base = task.base_branch ?? root?.base_branch ?? 'main';
  const body = [
    `READY TO INTEGRATE: the review passed${root ? ` for \`${root.title}\`` : ''}.`,
    branch ? `Branch \`${branch}\` → \`${base}\`.` : `Target: \`${base}\`.`,
    `Merge task: \`${task.id}\`${review ? ` (review \`${review.id}\`)` : ''}`,
    ``,
    `What to do now: only you integrate. Call task_integrate ${task.id}. If it reports a conflict,`,
    `the merge task is blocked with the files: ask a worker to bring the branch up to date, then`,
    `integrate again.`,
  ].join('\n');
  enqueueRecap(agent, review?.mission_id ?? null, `Ready to integrate: ${root?.title ?? task.title}`, body, task.id, task.owner_user_id, {
    toMission: general?.id ?? task.creator_mission_id ?? null,
    fields: { wake_reason: 'merge_ready' },
  });
  scheduleWake(agent);
  return true;
}

/** The review a General merge task follows: its first dependency. */
function reviewOfMerge(task: TaskRow): TaskRow | null {
  let deps: unknown;
  try { deps = JSON.parse(task.deps ?? '[]'); } catch { return null; }
  const first = Array.isArray(deps) && typeof deps[0] === 'string' ? deps[0] : null;
  return first ? dbApi.getTask(first) ?? null : null;
}

/** Boot pass: hands the General every merge task still waiting for it that it
 *  was never told about (see `handleGeneralMergeReady`). */
export function presentGeneralMerges(): number {
  let presented = 0;
  for (const t of dbApi.listTasks('PENDING')) if (handleGeneralMergeReady(t.id)) presented++;
  return presented;
}

/** Max times a task mission is asked whether it is finished. Past it the
 *  reaper takes over: asking forever would loop on an agent that answers in
 *  prose every time. */
const MAX_CLOSURE_QUESTIONS = 2;
/** Per mission: questions attempted, and those the agent actually received. */
const closureQuestions = new Map<string, { asked: number; delivered: number }>();

export const CLOSURE_QUESTION =
  'Your turn ended but your Kanban task is still open. Is the mission finished?\n' +
  '- If yes, close the task now with `kanban_mark_as_done` (comment mandatory).\n' +
  '- If not, finish your work, then close the task.';

type TurnInputPayload = { message?: { content?: unknown }; origin?: { kind?: string; turn_retry?: unknown } };

function isTurnInput(p: TurnInputPayload): boolean {
  const content = p.message?.content;
  return p.origin?.turn_retry === undefined && !(Array.isArray(content)
    && content.every((block: { type?: unknown } | null) => block?.type === 'tool_result'));
}

function isClosureQuestion(p: TurnInputPayload): boolean {
  return p.origin?.kind === 'system' && p.message?.content === CLOSURE_QUESTION;
}

function turnInputsAfter(missionId: string, eventId: number): TurnInputPayload[] {
  const rows = dbApi.scanMissionEvents(missionId, {
    where: "type = 'user' AND id > ?", params: [eventId], order: 'ASC', columns: 'id, payload',
  }) as { payload: string }[];
  return rows.map((row) => JSON.parse(row.payload) as TurnInputPayload).filter(isTurnInput);
}

/**
 * A task mission ended its turn without closing its task: ask the agent, who
 * is the one that knows, instead of deciding for it (TIM-0092). Without this,
 * a coder that committed and narrated "done" was reaped and its task requeued,
 * spawning a duplicate mission on an already-committed branch.
 *
 * Once every question was received and the agent still ends a clean turn with
 * its task open, the mission is marked `closure_ignored` (TIM-0149): the idle
 * reap that follows then closes the task instead of replaying it as a system
 * death (dispatcher `watchMissionComplete`). The mark is dropped as soon as a
 * turn starts again (`handleTurnStarted`), so only a mission killed idle right
 * after that clean turn qualifies.
 *
 * When the background gate refuses the question, a clean turn gets a mark of its
 * own: the idle reap then blocks the task for a person and never replays it.
 *
 * Exported with an injectable `send` so a test needs no live process.
 */
export async function askUnclosedTaskMission(
  missionId: string,
  send: (id: string, text: string, beforeLaunch: BeforeLaunch) => Promise<string> = (id, text, beforeLaunch) =>
    sendToAgent(id, text, undefined, { kind: 'system', from: 'orchestrator', mission_id: id }, undefined, undefined, { beforeLaunch }),
): Promise<boolean> {
  const m = dbApi.getMission(missionId);
  if (!m?.task_id || m.status !== 'running' || m.interrupted_reason) return false;
  const task = dbApi.getTask(m.task_id);
  // Only a task this very mission still holds: a requeued task now belongs to
  // another mission, and a DONE/BLOCKED one already carries its verdict.
  if (!task || task.status !== 'IN_PROGRESS' || task.mission_id !== missionId) return false;
  const count = closureQuestions.get(missionId) ?? { asked: 0, delivered: 0 };
  // Asked and ignored, whatever the gate says since.
  if (count.delivered >= MAX_CLOSURE_QUESTIONS) {
    dbApi.setMissionClosureIgnored(missionId, true);
    return false;
  }
  // No question can be sent any more: the setting is read, no decision is counted.
  const spent = count.asked >= MAX_CLOSURE_QUESTIONS;
  // Refused: nobody will ask, and replaying the task after the idle reap would
  // cost more calls than the question. The reap hands it to a person instead.
  // A failed turn is no clean end: its death stays a system death.
  if (!(spent ? backgroundCallStillAllowed('closure_question') : backgroundCallAllowed('closure_question'))) {
    if (!missionLastTurnFailed(missionId)) dbApi.markMissionClosureRefused(missionId);
    return false;
  }
  // A question lost on the way is not one the agent ignored.
  if (spent) return false;
  count.asked += 1;
  closureQuestions.set(missionId, count);
  let launched = false;
  // The turn before the question: the question's own failure says nothing about the work.
  const workFailed = missionLastTurnFailed(missionId);
  const beforeQuestion = dbApi.getLastEventId(missionId);
  // Kept for the replays of this turn: each is one more call, and the setting may be withdrawn meanwhile.
  const beforeLaunch: BeforeLaunch = (opts) => {
    try {
      assertBackgroundCallStillAllowed('closure_question');
    } catch (err) {
      if (!workFailed) {
        // A newer input may already be running when this question's retry is refused.
        const inputs = turnInputsAfter(missionId, beforeQuestion);
        if (inputs.length === 0 || (launched && inputs.length === 1 && isClosureQuestion(inputs[0]!))) {
          dbApi.markMissionClosureRefused(missionId);
        }
      }
      throw err;
    }
    if (opts?.checkOnly) return;
    if (launched) backgroundCallUnknown('closure_question');
    launched = true;
  };
  try {
    const outcome = await send(missionId, CLOSURE_QUESTION, beforeLaunch);
    // These outcomes leave the question available for a later turn.
    if (outcome === 'no_live_process' || (outcome === 'turn_in_flight' && !launched)) {
      count.asked -= 1;
      return false;
    }
    const delivered = outcome === 'delivered';
    if (delivered) {
      count.delivered += 1;
      backgroundCallMade('closure_question');
    } else {
      backgroundCallUnknown('closure_question');
    }
    return delivered;
  } catch (err) {
    if (err instanceof BackgroundCallWithdrawnError) {
      count.asked -= 1;
      return false;
    }
    console.error(`[wake] closure question failed ${missionId}: ${(err as Error).message}`);
    if (launched) backgroundCallUnknown('closure_question');
    else count.asked -= 1;
    return false;
  }
}

/**
 * The guard of the background turn a remote session may still be running when the
 * daemon restarts: the one it was launched with died with that daemon.
 */
export function reattachedTurnGuard(missionId: string): BeforeLaunch | undefined {
  return reattachedTurnState(missionId).beforeLaunch;
}

export function reattachedTurnState(missionId: string): { beforeLaunch?: BeforeLaunch; continuingFallback: boolean } {
  const m = dbApi.getMission(missionId);
  if (!m) return { continuingFallback: false };
  type TurnEvent = TurnInputPayload & {
    timon_retry?: unknown; timon_steered?: unknown; timon_echo?: unknown;
    cause?: string; cause_detail?: string; previous_backend?: string; context_mode?: string;
  };
  const rows = dbApi.listEvents(missionId)
    .filter((row) => row.type === 'user' || row.type === 'result' || row.type === 'backend_switch' || row.type === 'turn_retry_abandoned')
    .map((row) => ({ id: row.id, type: row.type, p: JSON.parse(row.payload) as TurnEvent }));
  // A successful switch from fallbackRejectedChat resumes the rejected input without logging it again.
  const continued = new Set<number>();
  let lastResultId = -1;
  for (const [i, row] of rows.entries()) {
    if (row.type === 'result') lastResultId = row.id;
    const p = row.p;
    if (row.type !== 'backend_switch' || p.cause !== 'fallback' || p.context_mode === 'pending'
      || (p.cause_detail !== `${p.previous_backend} rate_limit` && p.cause_detail !== `${p.previous_backend} exhausted`)) continue;
    for (let j = i - 1; j >= 0; j -= 1) {
      const previous = rows[j]!;
      if (previous.type !== 'result') break;
      if (j !== i - 1 && !rateLimitFromEvent(previous.type, previous.p)) break;
      continued.add(previous.id);
    }
  }
  const continuingFallback = continued.has(lastResultId);
  // A tool result is a `user` row too, and no input of a turn.
  const inputs = rows.filter((row) => row.type === 'user' && isTurnInput(row.p));
  // Each turn that ended took one input: what is left is the running one, then those that waited.
  // A retryable failure ends its turn when its replay is abandoned or replaced by new input.
  const ended = rows.filter((row, i) => {
    if (row.type !== 'result' || row.p.timon_steered === true || row.p.timon_echo === true || continued.has(row.id)) return false;
    if (!row.p.timon_retry) return true;
    const next = rows.slice(i + 1).find((event) => event.type === 'user' || event.type === 'turn_retry_abandoned');
    return next !== undefined && (next.type === 'turn_retry_abandoned' || inputs.includes(next));
  }).length;
  const question = inputs.slice(Math.min(ended, Math.max(0, inputs.length - 1)))
    .find((row) => isClosureQuestion(row.p));
  const reason = question ? 'closure_question' : m.source_channel === 'librarian' && ended === 0 ? 'librarian' : null;
  if (!reason) return { continuingFallback };
  // The result before the question: what followed says nothing about the work.
  const workFailed = question && missionLastTurnFailed(missionId, question.id);
  const beforeReattach = rows.at(-1)?.id ?? 0;
  const beforeLaunch: BeforeLaunch = (opts) => {
    try {
      assertBackgroundCallStillAllowed(reason);
    } catch (err) {
      if (question && !workFailed && turnInputsAfter(missionId, beforeReattach).length === 0) {
        dbApi.markMissionClosureRefused(missionId);
      }
      throw err;
    }
    // Its first call was counted before the restart; whatever launches now is one more.
    if (!opts?.checkOnly) backgroundCallUnknown(reason);
  };
  return { beforeLaunch, continuingFallback };
}

/** A turn started: the mission is working again, whatever it ignored before. */
export function handleTurnStarted(missionId: string): void {
  if (dbApi.getMission(missionId)?.closure_ignored) dbApi.setMissionClosureIgnored(missionId, false);
}

/** Delay before evaluating group completion on the `mission_complete` path.
 *  This path is now only a safety net (the normal path is
 *  `evaluateGroupCompleteForTask`, called by task-chain once the chain has
 *  run), but it can still beat a follow-up task creation if chaining ever
 *  goes asynchronous again on this event: without a delay, the
 *  `groupHasActiveTasks` check would wrongly see the group as "finished" and
 *  `markGroupNotified` (permanent) would suppress the real completion. */
const GROUP_COMPLETE_DEFER_MS = 6_000;

function handleGroupMaybeComplete(missionId: string): void {
  const m = dbApi.getMission(missionId);
  if (!m?.task_id) return;
  const task = dbApi.getTask(m.task_id);
  // No group_id → legacy DONE wake not triggered (behaviour unchanged).
  if (!task?.group_id) return;
  setTimeout(() => {
    try { evaluateGroupCompleteForTask(task.id); }
    catch (err) { console.error(`[wake] group-complete error: ${(err as Error).message}`); }
  }, GROUP_COMPLETE_DEFER_MS);
}

/**
 * Evaluate the end of the batch a task belongs to, and send the consolidated
 * recap up to the pilot if the batch is finished.
 *
 * Called by `task-chain.ts` at CLOSURE of the group's last task, once the
 * follow-up chain has run (so on a Kanban where the follow-up review/merge
 * already exists — that is what makes the `groupHasActiveTasks` check reliable
 * without waiting). Before this move, this recap depended on the last
 * mission's `mission_complete`: up to 10 min after the batch's real end
 * (`TIMON_REAP_IDLE_MS`). The `mission_complete` path remains as a safety net;
 * `isGroupNotified` makes it harmless (no-op once the recap has gone out).
 */
export function evaluateGroupCompleteForTask(taskId: string): void {
  const task = dbApi.getTask(taskId);
  if (!task?.group_id) return;
  const gid = task.group_id;
  // Scoped to the group: we wait until THIS group is fully finished.
  if (dbApi.groupHasActiveTasks(gid)) return;
  // Idempotent: a single end-of-group wake (the DB flag survives a restart,
  // and the synchronous check below + markGroupNotified avoids a double-notify
  // on near-simultaneous completions in the same tick).
  if (dbApi.isGroupNotified(gid)) return;
  dbApi.markGroupNotified(gid);

  const tasks = dbApi.listTasksByGroup(gid);
  const done = tasks.filter((t) => t.status === 'DONE');
  const blocked = tasks.filter((t) => t.status === 'BLOCKED');
  const agent = orchestratorForTask(task);

  const lines: string[] = [
    `Group \`${gid}\` complete: ${done.length} done / ${blocked.length} blocked of ${tasks.length} tasks.`,
    ``,
  ];
  for (const t of tasks) {
    const tag = t.status === 'DONE' ? '✓' : t.status === 'BLOCKED' ? '✗' : '·';
    // Machine-readable tag in front of the reason: the orchestrator reading this recap must
    // be able to tell "the agent blocked for a business reason" from "the
    // mission was killed" without interpreting a French sentence.
    const interrupted = t.interrupted_reason ? `[interrupted:${t.interrupted_reason}] ` : '';
    const note = t.status === 'BLOCKED'
      ? ` — ${interrupted}${t.blocked_reason ?? '(reason unspecified)'}`
      : t.done_comment ? ` — ${t.done_comment}` : '';
    lines.push(`${tag} [${t.type}] ${t.title}${note}`);
  }
  lines.push('');
  lines.push(
    blocked.length
      ? `Tasks are BLOCKED: decide what to do (re-queue, diagnose, escalate).`
      : `Everything is done: continue the plan or close the project.`,
  );

  // Into the conversation that leads the job, like a blocked task's recap (live test F5).
  const { lead, knowsJob } = leadOf(task);
  if (!knowsJob && blocked.length) {
    for (const t of blocked) lines.push('', `For \`${t.id}\`:`, ...takeOverContext(t));
  }
  const recipient = lead?.agent_name ?? agent;
  enqueueRecap(recipient, task.mission_id, `Group complete: ${done.length}/${tasks.length} done`, lines.join('\n'), null,
    tasks.find((t) => t.owner_user_id)?.owner_user_id, { toMission: lead?.id ?? null });
  scheduleWake(recipient);
}

/** The tasks whose chain merges into `row`'s branch, newest first. */
function tasksOfIntegration(row: IntegrationRow): TaskRow[] {
  return dbApi.listTasksByBaseBranch(row.branch)
    .filter((t) => usesIntegrationBranch(t.integration_mode) && integrationOfTask(t)?.id === row.id)
    .reverse();
}

/**
 * The agent that hears of a job's outcome: its series' pilot, else the
 * orchestrator that launched its task, else the manager agent.
 *
 * Null when that pilot is gone: its mission was deleted, or its agent was. A
 * recap to a missing agent would only be expired by the wake loop after a
 * spawn that cannot work, so the notification card is the whole notice.
 */
function integrationPilot(tasks: readonly TaskRow[], anchor: TaskRow | undefined, rowSeries: string | null = null): string | null {
  // A sequential job has no task on its branch until its last one: the
  // series that cut the branch (`timon pr branch`) still names its pilot.
  const taskSeries = tasks.find((t) => t.series_id)?.series_id;
  const seriesId = taskSeries ?? rowSeries;
  // A series is named after the mission that opened it, its pilot until one
  // of its tasks names another.
  const pilotId = seriesId
    ? dbApi.seriesPilotMission(seriesId) ?? (!taskSeries && dbApi.getMission(seriesId) ? seriesId : null)
    : null;
  if (pilotId) {
    const pilot = dbApi.getMission(pilotId);
    return pilot && agentExists(pilot.agent_name) ? pilot.agent_name : null;
  }
  const parent = anchor?.mission_id ? dbApi.getMission(anchor.mission_id)?.parent_agent : null;
  if (parent) return agentExists(parent) ? parent : null;
  return managerAgent();
}

/**
 * Tells the pilot of a job that its pull request was opened, merged or closed
 * (`docs/KANBAN-PR-PIPELINE.md` §2.6): once per outcome, whoever learnt it
 * (`timon pr open`, the landing poller, a `mark-merged` by hand, the replay of
 * a notice a stop cut short) and across restarts (`integrations.notified_state`,
 * claimed before the message, handed back if it cannot be queued).
 *
 * Two channels: a recap in the pilot's inbox, which leaves from the mission of
 * a task of the job so routing by series delivers it to the series' current
 * pilot like a task return, and a card in the notification centre (a report
 * for an opening or a merge, an alert for a pull request closed without one).
 * A pilot that no longer exists gets no recap: the card alone tells the person.
 * `recap: false` keeps only the card, for an opening whose own task already
 * reports it to the pilot.
 *
 * `lines` adds what the caller knows (the landing replay). Returns false when
 * there was nothing to tell. `wake` is injectable so a test can drive it
 * without the wake loop.
 */
export function notifyIntegrationOutcome(
  integrationId: string,
  outcome: IntegrationNotice,
  lines: readonly string[] = [],
  wake: (agent: string) => void = scheduleWake,
  opts: { recap?: boolean } = {},
): boolean {
  const row = dbApi.getIntegrationById(integrationId);
  if (!row || row.state !== outcome) return false;
  if (!dbApi.claimIntegrationNotice(row.id, outcome)) return false;
  let anchor: TaskRow | undefined;
  let owner: string | null | undefined;
  const pr = row.pr_url ?? (row.pr_number ? `#${row.pr_number}` : null);
  // A branch under embargo lands by hand, without a pull request.
  const what = pr ? 'Pull request' : 'Integration branch';
  const title = outcome === 'open'
    ? `Pull request opened: ${row.branch}`
    : outcome === 'merged' ? `${what} merged: ${row.branch}` : `${what} closed: ${row.branch}`;
  const target = integrationTargetLabel(row);
  try {
    const tasks = tasksOfIntegration(row);
    anchor = tasks.find((t) => t.mission_id && t.series_id) ?? tasks.find((t) => t.mission_id) ?? tasks[0];
    owner = tasks.find((t) => t.owner_user_id)?.owner_user_id;
    const agent = opts.recap === false ? null : integrationPilot(tasks, anchor, row.series_id);
    const body = outcome === 'open'
      ? [
          `Pull request opened: ${pr ?? row.branch}`,
          `Branch \`${row.branch}\` waits for a review before it lands in \`${target}\`${row.head_sha ? ` (head \`${row.head_sha}\`)` : ''}.`,
          ...lines,
          ``,
          `A person reviews and merges it on the forge; Timon notices the merge on its own and closes the job's TO DO ideas then.`,
        ]
      : outcome === 'merged'
      ? [
          pr ? `Pull request merged: ${pr}`
            : row.remote ? `Integration branch landed by hand: ${row.branch}` : `Branch merged on this machine: ${row.branch}`,
          `Branch \`${row.branch}\` landed in \`${target}\`${row.merge_sha ? ` (merge commit \`${row.merge_sha}\`)` : ''}.`,
          ...lines,
          ``,
          `The job's TO DO ideas and doc tasks follow on their own. Nothing to decide unless the plan goes on.`,
        ]
      : [
          `Pull request closed without a merge: ${pr ?? row.branch}`,
          `Branch \`${row.branch}\` did not land in \`${target}\`: no TO DO idea closes, no doc task is created, the branches are kept.`,
          ...lines,
          ``,
          `Decide what comes next: reopen it on the forge, plan a new pull request, or abandon the job.`,
        ];
    if (agent) {
      enqueueRecap(agent, anchor?.mission_id ?? null, title, body.join('\n'), anchor?.id ?? null, owner);
      wake(agent);
    } else if (opts.recap !== false) {
      console.log(`[wake] pilot of ${row.branch} no longer exists: the ${outcome} notice goes to the notification centre only`);
    }
  } catch (err) {
    dbApi.releaseIntegrationNotice(row.id, outcome);
    throw err;
  }
  // After the claim holds: a card that fails must not hand the notice back,
  // or the recap would leave twice.
  try {
    const params = { branch: row.branch, pr: pr ?? 'none', target };
    createNotification({
      type: outcome === 'closed' ? 'alert' : 'report',
      urgent: false,
      title,
      body: outcome === 'open'
        ? `${row.branch} waits for a review before it lands in ${target}. Merge it on the forge: Timon notices it on its own.`
        : outcome === 'merged'
        ? `${row.branch} landed in ${target}. Its TO DO ideas and doc tasks follow on their own.`
        : `${row.branch} did not land in ${target}: nothing closes and the branches are kept. Its pilot decides what comes next.`,
      message: outcome === 'open' ? daemonMessage('integration_opened', params)
        : outcome === 'merged' ? daemonMessage('integration_merged', params)
        : daemonMessage('integration_closed', params),
      taskId: anchor?.id ?? null,
      missionId: anchor?.mission_id ?? null,
      anchor: `integration:${row.id}:${outcome}`,
      ownerUserId: owner ?? null,
    });
  } catch (err) {
    console.error(`[wake] ${outcome} card of ${row.branch} not created: ${(err as Error).message}`);
  }
  return true;
}

function handleMissionComplete(missionId: string, status: 'completed' | 'failed' | 'terminated'): void {
  wakeMissions.delete(missionId); // clean the wake entry if this was a wake
  closureQuestions.delete(missionId);
  const m = dbApi.getMission(missionId);
  // Systematic re-check: any agent whose mission ends may have
  // messages that appeared during the run. flushWake returns early if the inbox is empty.
  if (m) scheduleWake(m.agent_name);
  // End of group → consolidated recap. On `completed` AND `terminated`: a
  // task mission idle-reaped (terminated) after the agent closed its task may be the
  // last of the group → completion still has to be evaluated. `failed` does not
  // trigger it (handleGroupMaybeComplete is idempotent anyway and returns
  // early if the group still has active tasks).
  if (status === 'completed' || status === 'terminated') handleGroupMaybeComplete(missionId);
}

/** Sweep ALL inboxes and schedule a wake (in parallel, one mission per
 *  agent) for every recipient with ≥1 deliverable message. Single delivery
 *  path shared by the boot sweep AND the recurring sweep. Filters
 *  `orchestrator` (human escalations) but NOT `orchestrator-wake` (agentic
 *  recaps) — that is exactly what was missing: a recap whose explicit
 *  scheduleWake had failed was never retried. */
function sweepInboxes(label: string): void {
  try {
    const pending = dbApi.listAllInbox({ status: 'pending', limit: 500 })
      .filter((m) => m.from_agent !== HUMAN_ESCALATION_SENDER && callsForTurn(m));
    const recipients = new Set(pending.map((m) => m.to_agent));
    // Every recipient is still flushed (that is what ends a hold), but the line
    // names only inboxes with something to deliver: held returns alone kept it
    // printing every 30 s for ten minutes (Fable analysis 09/12/2026).
    for (const a of recipients) scheduleWake(a);
    const deliverable = new Set(pending.filter(wouldWake).map((m) => m.to_agent));
    if (deliverable.size) console.log(`[wake] ${label}: ${deliverable.size} inbox(es) to drain`);
  } catch (err) {
    console.error(`[wake] ${label} error: ${(err as Error).message}`);
  }
}

/**
 * Any agent receiving a message that calls for a turn (`callsForTurn`) is woken
 * (not only *.main), unless the agent-pair breaker holds it
 * (agent-pair-breaker.ts). A `msg`, `notification` or uncorrelated `response`
 * only lands in the inbox, and does not count against the pair. Messages from
 * `orchestrator` (system alerts → human channel) and `orchestrator-wake`
 * (recaps already handled via explicit scheduleWake) wake nobody, to avoid
 * re-triggering the wake-loop on its own emissions.
 *
 * Exported with an injectable `wake` so a test can drive it without the wake
 * loop's real spawns.
 */
export function handleAgentMessage(
  ev: Extract<BusEvent, { kind: 'agent_message' }>,
  wake: (agent: string) => void = scheduleWake,
): void {
  if (ev.fromAgent === HUMAN_ESCALATION_SENDER || ev.fromAgent === WAKE_SENDER) return;
  const msg = dbApi.getMessage(ev.messageId);
  if (!msg || !callsForTurn(msg)) return;
  if (admitAgentMessage(msg) === 'held') return;
  wake(ev.toAgent);
}

/** A human spoke to this mission's agent: its agent pairs start from zero. */
export function handleUserInput(missionId: string, payload: unknown): void {
  if (!isHumanInput(payload)) return;
  const agent = dbApi.getMission(missionId)?.agent_name;
  if (agent) resetAgentPairs(agent);
}

export function startWake(): () => void {
  loopStartedAt = Date.now();
  setGeneralPermissionWake(scheduleWake);
  const onBusEvent = (ev: BusEvent) => {
    if (ev.kind === 'turn_complete') {
      // A turn a steer stopped is not an answer: the steered turn that follows
      // carries the return, the request reply and the wake (TODO #568).
      if (ev.outcome === 'cancelled') return;
      try {
        // A failed turn of a mission being stopped is settled by its
        // `mission_complete`, which carries the stop's reason (a stop is not failed work).
        if (!ev.notSent && !ev.stopping) completeRequestReplies(ev.missionId, ev.outcome);
        // A turn that ends on a failure (quota exit) is not a
        // return: the process died without producing anything, and it is the
        // mission's finalisation that will tell the pilot what happened.
        // Except when the turn is over and the process may live on: no finalisation
        // is coming soon.
        if (ev.outcome !== 'failed') handleMissionTurnComplete(ev.missionId);
        else if (ev.ended) handleMissionTurnComplete(ev.missionId, 'failed');
        if (ev.outcome !== 'failed' || ev.recoverable) void askUnclosedTaskMission(ev.missionId);
        const agent = wakeMissions.get(ev.missionId) ?? dbApi.getMission(ev.missionId)?.agent_name;
        wakeMissions.delete(ev.missionId);
        if (agent) scheduleWake(agent);
      } catch (err) {
        console.error(`[wake] request reply failed ${ev.missionId}: ${(err as Error).message}`);
      }
    } else if (ev.kind === 'turn_started') {
      try {
        handleTurnStarted(ev.missionId);
      } catch (err) {
        console.error(`[wake] turn_started handler error ${ev.missionId}: ${(err as Error).message}`);
      }
    } else if (ev.kind === 'task_blocked') {
      try {
        handleTaskBlocked(ev.taskId, ev.reason, { byPerson: ev.byPerson === true });
      } catch (err) {
        console.error(`[wake] task_blocked handler error ${ev.taskId}: ${(err as Error).message}`);
      }
    } else if (ev.kind === 'task_created') {
      try {
        handleGeneralMergeReady(ev.taskId);
      } catch (err) {
        console.error(`[wake] task_created handler error ${ev.taskId}: ${(err as Error).message}`);
      }
    } else if (ev.kind === 'task_done') {
      try {
        handleTaskDone(ev.taskId);
      } catch (err) {
        console.error(`[wake] task_done handler error ${ev.taskId}: ${(err as Error).message}`);
      }
    } else if (ev.kind === 'mission_complete') {
      try {
        completeRequestReplies(ev.missionId, ev.status, { reason: ev.reason ?? null, fromSweep: ev.fromSweep === true });
        handleMissionComplete(ev.missionId, ev.status);
      } catch (err) {
        console.error(`[wake] mission_complete handler error ${ev.missionId}: ${(err as Error).message}`);
      }
    } else if (ev.kind === 'agent_message') {
      try {
        handleAgentMessage(ev);
      } catch (err) {
        console.error(`[wake] agent_message handler error ${ev.messageId}: ${(err as Error).message}`);
      }
    } else if (ev.kind === 'event' && ev.type === 'user') {
      try {
        handleUserInput(ev.missionId, ev.payload);
      } catch (err) {
        console.error(`[wake] human input handler error ${ev.missionId}: ${(err as Error).message}`);
      }
    }
  };
  bus.on('event', onBusEvent);
  try { reconcileRequestReplies(true); }
  catch (err) { console.error(`[wake] request reconciliation failed: ${(err as Error).message}`); }

  // Boot sweep: inboxes accumulated during downtime do not re-emit
  // bus events → nothing would wake the recipients without this pass.
  // Every agent with deliverable messages is woken (no longer only *.main),
  // each in its own mission → wakes in parallel (the global cap throttles them).
  try {
    const expired = dbApi.expireStalePending(MESSAGE_STALE_MS);
    if (expired) console.log(`[wake] boot: ${expired} message(s) expired stale message(s)`);
  } catch (err) {
    console.error(`[wake] boot expire error: ${(err as Error).message}`);
  }
  sweepInboxes('boot sweep');

  // Boot sweep of BLOCKED tasks: this is DURABLE state (tasks table), not
  // an ephemeral message. A task blocked while the orchestrator was
  // dead (or whose recap expired) must be re-presented on resume —
  // otherwise it stays BLOCKED forever (the bug the user hit). The
  // task_blocked recap comes from `orchestrator-wake` → excluded from the inbox sweep above,
  // hence this dedicated pass. handleTaskBlocked honours the anti-loop.
  try {
    const requeued = requeueRecentSystemDeaths();
    if (requeued) console.log(`[wake] boot: ${requeued} task(s) BLOCKED by a system death requeued`);
  } catch (err) {
    console.error(`[wake] boot requeue-sweep error: ${(err as Error).message}`);
  }
  try {
    const presented = representBlockedTasks();
    if (presented) console.log(`[wake] boot: ${presented} task(s) BLOCKED re-presented`);
  } catch (err) {
    console.error(`[wake] boot blocked-sweep error: ${(err as Error).message}`);
  }
  try {
    const merges = presentGeneralMerges();
    if (merges) console.log(`[wake] boot: ${merges} merge(s) waiting for the General presented`);
  } catch (err) {
    console.error(`[wake] boot General-merge sweep error: ${(err as Error).message}`);
  }

  // Reaper: continuously expire stale pending messages (live hygiene).
  const reaper = setInterval(() => {
    try {
      const n = dbApi.expireStalePending(MESSAGE_STALE_MS);
      if (n) console.log(`[wake] reaper: ${n} message(s) expired stale message(s)`);
    } catch (err) {
      console.error(`[wake] reaper error: ${(err as Error).message}`);
    }
  }, STALE_REAP_MS);

  // Recurring delivery sweep (safety net for the <1 min SLA). Re-wakes
  // IN PARALLEL every agent that still has a deliverable message waiting — covers
  // missed live events (back-pressure, race, short downtime) that nothing
  // retried before. Wakes already in flight are deduplicated by
  // flushWake's single-flight; messages already delivered are picked so
  // invisible here. The BLOCKED-task sweep stays at boot (durable state
  // re-derived), no need to replay it on every tick.
  let stallCheckedAt = 0;
  const sweeper = setInterval(() => {
    try { reconcileRequestReplies(false, isStopping); }
    catch (err) { console.error(`[wake] request reconciliation failed: ${(err as Error).message}`); }
    if (Date.now() - stallCheckedAt >= STALL_CHECK_EVERY_MS) {
      stallCheckedAt = Date.now();
      try { noticeStalledGeneralWorkers(); }
      catch (err) { console.error(`[wake] stall watchdog failed: ${(err as Error).message}`); }
    }
    sweepInboxes('recurring sweep');
  }, SWEEP_INTERVAL_MS());

  console.log(`[wake] loop started (recurring sweep every ${Math.round(SWEEP_INTERVAL_MS() / 1000)}s)`);
  return () => {
    setGeneralPermissionWake(null);
    bus.off('event', onBusEvent);
    clearInterval(reaper);
    clearInterval(sweeper);
    for (const state of wakeStates.values()) if (state.timer) clearTimeout(state.timer);
    wakeStates.clear();
    wakeMissions.clear();
    routeDeferrals.clear();
    clearAgentPairs();
  };
}
