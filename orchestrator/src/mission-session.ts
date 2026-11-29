/**
 * What the runner does with the session of a mission, whatever the provider
 * speaks (cf. `backends/engine`): a protocol driver (`Backend.openSession`,
 * "Bidirectional session drivers" in `backends/types.ts`), a remote one, or the
 * `LineSessionDriver` that stands for a line-oriented CLI.
 *
 * The driver owns both pipes, so the runner's part shrinks to three things, all in
 * this file: order the turns (one prompt at a time, in the order they were
 * sent), answer the agent's permission requests through the same Allow/Deny
 * card as every other backend, and say what became of a session that could not
 * be kept. Everything else (persistence, SSE, spans, usage) stays in `agent.ts`
 * and receives the driver's events through `emit`, exactly as it receives the
 * other dialects' `parseLine` output.
 */

import { randomUUID } from 'node:crypto';
import type { BeforeLaunch } from './background-model-calls.js';
import { isLineSessionDriver } from './backends/engine/index.js';
import type {
  ApprovalScope, ImageAttachment, NormalizedEvent, PermissionDecision as SessionDecision, PermissionRequest, PermissionWait,
  SessionAskOutcome, SessionAskRequest, SessionDriver, SessionHost, TurnOutcome,
} from './backends/index.js';
import { askRequestProblem, askUserInput, readSessionAnswers } from './backends/session-questions.js';

export type MissionSessionDeps = {
  /** The driver's events, into the runner's pipeline. */
  emit(ev: NormalizedEvent): void;
  /** A prompt is about to go to the agent: the turn is active from now on. */
  onTurnStart(guard?: TurnGuard): void;
  /** The prompt was handed off successfully (`driver.prompt` resolved with a
   *  non-error stopReason). Rule exposure is written here so a failed or
   *  ACP-rejected prompt (`stopReason: 'error'`) leaves no exposure row. */
  onPromptHandedOff?(guard?: TurnGuard): void;
  /** A turn was refused by its own guard right before it was sent: nothing reached
   *  the agent, and the session takes the next one. */
  onTurnRefused?(reason: string, guard: TurnGuard): void;
  /** The session cannot go on (handshake refused, session stuck, process gone).
   *  The message is safe to show. The runner ends the process. `reattach`: it
   *  was a session reopened after a daemon restart (`reattach`). */
  onFailed(message: string, cause?: 'reattach'): void;
  /** How the agent's tool uses are arbitrated (the Allow/Deny card). */
  requestPermission: SessionHost['requestPermission'];
};

/** Asked right before a prompt goes to the agent; throws when it may not. */
export type TurnGuard = { ask(): void; refusalEnds?: boolean; beforeLaunch?: BeforeLaunch; /** The replay this turn is, when the provider dropped the turn before. */ replay?: object };

/** What `MissionSession.steer` did with the instruction. */
export type SteerSend = 'sent' | 'not_sent' | 'unknown';

export class MissionSession {
  private chain: Promise<void> = Promise.resolve();
  private dead = false;
  /** A reattached turn waits here for its `result` (cf. `reattach`). */
  private resultWaiter: (() => void) | null = null;
  private resultSeen = false;
  /** Turns sent that have not reached the agent: they wait for the one running. */
  private queued = 0;
  /** A turn is being started (handshake, guard) and its prompt is not sent yet. */
  private starting = false;
  /** A stop asked in that window: applied the moment the prompt is sent, never lost. */
  private cancelPending = false;
  /** A reattach follows a turn still running remotely, until its `result`. */
  private followingTurn = false;
  /** A turn's prompt is out (or a reattach follows one) and its `result` has not come. */
  private turnRunning = false;
  /** Inside the driver's prompt() call: a `result` now ends this very turn. */
  private prompting = false;
  /** The turn being started is already over (refused, or its `result` came
   *  inside prompt()) while its start has not finished. */
  private turnOver = false;

  constructor(
    readonly driver: SessionDriver,
    private readonly deps: MissionSessionDeps,
  ) {}

  /** Handshake, then the first turn. Returns at once: the runner's spawn must
   *  not wait for an agent that may take seconds to start. `guard` is asked again
   *  after the handshake; with `refusalEnds` its veto fails the session. */
  begin(text: string, images?: ImageAttachment[], guard?: TurnGuard): void {
    if (this.writesAtOnce) { this.promptNow(text, images); return; }
    this.enqueue(async () => {
      await this.driver.start();
    }, text, images, guard);
  }

  /** A follow-up turn. Turns sent while one runs wait for it, in order — a
   *  driver refuses a second concurrent prompt, and the persistent line-oriented
   *  backends queue too. `guard` is asked again once its turn has come; a line
   *  written at once was asked by the caller. */
  send(text: string, images?: ImageAttachment[], guard?: TurnGuard): void {
    if (this.writesAtOnce) { this.promptNow(text, images); return; }
    this.enqueue(async () => undefined, text, images, guard);
  }

  /** The daemon restarted under a live remote session: reopen it, and when a
   *  turn was running, hold every later turn until that one's `result` came
   *  back — a prompt sent meanwhile would reach an agent still busy with it.
   *  No prompt is replayed: the agent already has it. */
  reattach(followTurn: boolean): void {
    this.resultSeen = false;
    // The driver is not reopened yet: a stop now would reach no inner driver.
    // It is held, for the remote turn still running or for the first message
    // queued meanwhile, and sent once `start` is back.
    this.starting = true;
    this.followingTurn = followTurn;
    this.turnRunning = followTurn;
    this.run(async () => {
      try {
        await this.driver.start();
      } finally {
        this.starting = false;
        this.turnOver = false;
      }
      const stop = this.cancelPending;
      // No turn left running (none followed, or the driver replayed its
      // `result` while starting): the stop belongs to the next queued message,
      // whose own start sends it after its prompt; with none it is spent.
      if (!followTurn || this.dead || this.resultSeen) {
        if (this.queued === 0) this.cancelPending = false;
        return;
      }
      this.cancelPending = false;
      // The waiter goes in before the stop: a driver may end the turn with its
      // `result` before `cancel` returns, and that result must not be missed.
      const ended = new Promise<void>((resolve) => { this.resultWaiter = resolve; });
      if (stop) void this.cancel();
      await ended;
    }, 'reattach');
  }

  /** The runner saw a `result` go by. */
  observeResult(): void {
    this.resultSeen = true;
    this.turnRunning = false;
    // The reattached turn is over: a stop held for it has nothing left to
    // stop and must not pass to a message queued after it. A stop pressed
    // from now on is held for that message.
    // The same holds for a result emitted from inside this turn's prompt().
    // Until that start finishes, a stop is held only for a message queued at
    // the moment it is pressed (`turnOver`), else spent.
    if (this.prompting || (this.followingTurn && this.starting)) this.turnOver = true;
    if (this.followingTurn || this.prompting) { this.followingTurn = false; this.cancelPending = false; }
    const waiter = this.resultWaiter;
    this.resultWaiter = null;
    waiter?.();
  }

  /** The driver speaks a session protocol (the agent can stop a turn and keep
   *  the conversation), as opposed to the lines of a process whose turn only
   *  ends with the process. What the runner reads to choose between
   *  `session/cancel` and a signal; it asks the driver, never a backend name. */
  get speaksProtocol(): boolean {
    return !isLineSessionDriver(this.driver);
  }

  /** A line-oriented driver has no handshake to wait for and never holds a
   *  turn: it opens already attached, and a message is bytes on a pipe, written
   *  before the call returns. Chaining it behind microtasks would only let the
   *  agent's first words (or the turn's end) overtake the turn's start. */
  private get writesAtOnce(): boolean {
    return !this.speaksProtocol;
  }

  private promptNow(text: string, images?: ImageAttachment[]): void {
    if (this.dead) return;
    this.deps.onTurnStart();
    this.driver.prompt(text, images).then((outcome) => {
      if (this.dead) return;
      // ACP resolves with stopReason 'error' when session/prompt was rejected
      // while the transport stayed alive — that is not a successful handoff.
      if (outcome.stopReason === 'error') return;
      this.deps.onPromptHandedOff?.();
    }).catch((err: unknown) => {
      if (this.dead) return;
      this.dead = true;
      this.deps.onFailed(err instanceof Error ? err.message : 'the agent session failed');
    });
  }

  get hasQueuedTurn(): boolean {
    return this.queued > 0;
  }

  /** A turn is queued, starting, or out and its `result` not come: a stop
   *  now has a turn to reach (`cancel` sends or holds it). */
  get busy(): boolean {
    return !this.dead && (this.queued > 0 || this.starting || this.turnRunning);
  }

  /** The driver can redirect a running turn (`SessionDriver.steer`). */
  get canSteer(): boolean {
    return typeof this.driver.steer === 'function';
  }

  /** Redirects the running turn, never an exception for the caller:
   *   - `sent`    : the driver took it;
   *   - `not_sent`: refused before anything was sent (no driver steer, a dead
   *                 session, or the driver's `false` = nothing to steer);
   *   - `unknown` : the driver threw once the send had started (a lost ack): the
   *                 agent may have the instruction (P13 S2a-fix1 Nr. 4). */
  async steer(text: string): Promise<SteerSend> {
    if (this.dead || !this.driver.steer) return 'not_sent';
    try {
      return (await this.driver.steer(text)) ? 'sent' : 'not_sent';
    } catch {
      return 'unknown';
    }
  }

  /** Stops the running turn; it still ends with its own `result`. */
  async cancel(): Promise<void> {
    // The starting turn is already over (refused, or its `result` came from
    // inside prompt()): a stop now is for the message queued at this moment;
    // with none queued it is spent, never inherited by a later message.
    if (this.turnOver) { if (this.queued > 0) this.cancelPending = true; return; }
    // The turn shows as active from its start, but its prompt is not out yet:
    // a cancel now would reach a driver with nothing to stop, and the turn
    // would then run to its end. It is kept and sent right after the prompt.
    if (this.starting) { this.cancelPending = true; return; }
    // The last turn already ended (its `result` went by) and the next message
    // waits in the queue: the stop is for that message, held the same way.
    if (!this.turnRunning && this.queued > 0) { this.cancelPending = true; return; }
    try {
      await this.driver.cancel();
    } catch {
      // A session already gone has nothing left to cancel.
    }
  }

  close(): void {
    this.dead = true;
    // A queued start may never run now: nothing is held for a closed session.
    this.starting = false;
    this.cancelPending = false;
    this.followingTurn = false;
    this.turnOver = false;
    this.driver.close();
    this.observeResult();
  }

  private enqueue(before: () => Promise<void>, text: string, images?: ImageAttachment[], guard?: TurnGuard): void {
    this.queued += 1;
    this.run(async () => {
      this.queued -= 1;
      this.starting = true;
      let reply: Promise<TurnOutcome> | undefined;
      let refused = false;
      try {
        await before();
        if (this.dead) return;
        try {
          guard?.ask();
        } catch (err) {
          if (!guard || guard.refusalEnds) throw err;
          // A stop held so far was for this turn, which never runs. One pressed
          // from the refusal's own events is for the message queued then.
          refused = true;
          this.cancelPending = false;
          this.turnOver = true;
          this.deps.onTurnRefused?.(err instanceof Error ? err.message : String(err), guard);
          return;
        }
        this.deps.onTurnStart(guard);
        this.resultSeen = false;
        this.prompting = true;
        try {
          reply = this.driver.prompt(text, images);
        } finally {
          this.prompting = false;
        }
        // A driver may emit the turn's `result` from inside prompt(): then
        // this turn is already over and is not running.
        this.turnRunning = !this.resultSeen;
      } finally {
        this.starting = false;
        this.turnOver = false;
        // No prompt went out (session dead, start threw): the stop was meant
        // for this turn and must not reach the next one. After a refusal only
        // a stop pressed for the queued message is still held.
        if (reply === undefined && (!refused || this.queued === 0)) this.cancelPending = false;
      }
      if (reply === undefined) return;
      if (this.cancelPending) {
        // A stop held for a turn that already ended belongs to the next queued
        // message (sent after its prompt); with none it is spent.
        if (this.turnRunning) { this.cancelPending = false; void this.cancel(); }
        else if (this.queued === 0) this.cancelPending = false;
      }
      let outcome: TurnOutcome;
      try {
        outcome = await reply;
      } finally {
        this.turnRunning = false;
      }
      if (this.dead) return;
      // ACP resolves with stopReason 'error' when session/prompt was rejected
      // while the transport stayed alive — that is not a successful handoff.
      if (outcome.stopReason === 'error') return;
      this.deps.onPromptHandedOff?.(guard);
    });
  }

  private run(step: () => Promise<void>, cause?: 'reattach'): void {
    this.chain = this.chain.then(async () => {
      if (this.dead) return;
      try {
        await step();
      } catch (err) {
        if (this.dead) return;
        this.dead = true;
        const message = err instanceof Error ? err.message : 'the agent session failed';
        if (cause) this.deps.onFailed(`the remote session could not be resumed after the daemon restarted: ${message}`, cause);
        else this.deps.onFailed(message);
      }
    });
  }
}

/** The card + expiry machinery lives in `permissions.ts`, which imports the
 *  runner: loaded on demand, so this file (and the runner) never import it at
 *  module load. */
export type PermissionGate = (input: {
  mission_id: string;
  agent: string;
  tool_name: string;
  input: unknown;
  tool_use_id: string;
  scopes?: readonly ApprovalScope[];
  /** Cf. `RequestInput.onPaste` (`permissions.ts`). */
  onPaste?: (command: string) => void;
  /** Cf. `RequestInput.signal` and `retireAtOnce` (`permissions.ts`). */
  signal?: AbortSignal;
  retireAtOnce?: boolean;
}) => Promise<{ behavior: 'allow' | 'deny'; scope?: ApprovalScope; updatedInput?: unknown; message?: string }>;

/**
 * `SessionHost.requestPermission` for one mission.
 *
 * The same round trip the `timon_ask` MCP makes for claude: a card in
 * the UI, and — on a mission nobody watches — the delay after which it refuses
 * with an instruction to look for a safe alternative or to block the task.
 * A card that cannot even be raised is a denial, never an allowance.
 *
 * A protocol answer carries no text: "Paste into a terminal" reaches the agent
 * as a bare rejection. `relayPaste` gets the command then, to tell the agent
 * who runs it — after its turn, never inside it (`relayPasteReply`).
 */
export function permissionHost(
  missionId: string,
  agentName: string,
  gate: PermissionGate,
  relayPaste?: (command: string) => void,
): SessionHost['requestPermission'] {
  return async (req: PermissionRequest, wait?: PermissionWait): Promise<SessionDecision> => {
    try {
      const decision = await gate({
        mission_id: missionId,
        agent: agentName,
        tool_name: req.tool,
        input: req.input ?? {},
        // The agent's own id ties the card to the tool call; a request that
        // carries none gets one, so two of them never collapse into one card.
        tool_use_id: req.toolCallId ?? randomUUID(),
        ...(req.scopes?.length ? { scopes: req.scopes } : {}),
        ...(relayPaste ? { onPaste: relayPaste } : {}),
        // A driver that stops waiting never asks for the same call again: no
        // reconnection to wait for, the card goes as soon as the agent drops it.
        ...(wait?.signal ? { signal: wait.signal, retireAtOnce: true } : {}),
      });
      const allow = decision.behavior === 'allow';
      // A scope is only ever honoured with an Allow, and only one the request
      // listed: the answer is validated against what was offered.
      const scope = allow && decision.scope && req.scopes?.includes(decision.scope) ? decision.scope : undefined;
      return scope ? { allow, scope } : { allow };
    } catch {
      return { allow: false };
    }
  };
}

/**
 * `SessionHost.ask` for one mission: the `question` card (`ask_user`), raised
 * through the same gate as a tool use, so every rule of that card holds — an
 * unattended mission is refused with the name of who to ask instead, a
 * developer account is never auto-answered (it is a form, not a tool use).
 */
export function questionHost(
  missionId: string,
  agentName: string,
  gate: PermissionGate,
): NonNullable<SessionHost['ask']> {
  return async (req: SessionAskRequest, wait?: PermissionWait): Promise<SessionAskOutcome> => {
    const defect = askRequestProblem(req);
    if (defect) return { answered: false, reason: `the question cannot be shown: ${defect}` };
    try {
      const decision = await gate({
        mission_id: missionId,
        agent: agentName,
        tool_name: 'ask_user',
        input: askUserInput(req),
        tool_use_id: req.id ?? randomUUID(),
        ...(wait?.signal ? { signal: wait.signal, retireAtOnce: true } : {}),
      });
      if (decision.behavior !== 'allow') {
        return { answered: false, reason: decision.message?.trim() || 'the question was closed without an answer' };
      }
      return { answered: true, answers: readSessionAnswers(req.questions, decision.updatedInput) };
    } catch {
      return { answered: false, reason: 'the question could not be asked' };
    }
  };
}
