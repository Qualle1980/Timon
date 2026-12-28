/**
 * The Windows worker slots (P16d slice 10): which worker account (`w1`, `w2`,
 * decision E3) a fenced mission runs in, and what the admission learns from them.
 *
 * A slot is `free`, `busy` (a mission holds it), `draining` (its mission's hull
 * ended but the broker has not confirmed the job empty) or `failed`. A slot is
 * freed only on the broker's word that the job is empty (`ActiveProcesses = 0`:
 * the broker records `exited` only after its wait saw the job empty, job.rs
 * `wait`); still running after `SLOT_DRAIN_LIMIT_MS`, or with a broker that
 * cannot be asked (crashed, not listening), the slot is `failed` and handed to
 * nobody until the operator resets it once its job reads empty. So no slot is
 * ever handed out twice: a second mission in the same account would see the
 * first one's files and could outlive its stop.
 *
 * The admission reads this through `registerAdmissionSource('windows-slots', …)`
 * (`admission.ts`, plan section 2.0 point 2): occupied slots, the sum of the
 * job commitments (each job's `jobMemoryMb`, the commit limit its job object
 * enforces) against `host.isolation.windows.totalJobMemoryMb`, and the system
 * commit when the launcher reports it. Pure: every number and the broker's
 * answer are passed in, so the rules run the same on Linux CI.
 */
import { win32 } from 'node:path';
import type { AdmissionResult } from '../launch-boundary.js';
import type { WorkerSlotId } from './windows-fence-manifest.js';

/** A job not confirmed empty this long after its mission ended fails its slot. */
export const SLOT_DRAIN_LIMIT_MS = 30_000;
/** The admission source, and a start asking for a slot, ask the brokers about draining slots at most this often (each ask runs the hull). */
export const SLOT_SETTLE_INTERVAL_MS = 5_000;

const DEFAULT_SLOTS: readonly WorkerSlotId[] = Object.freeze(['w1', 'w2']);

/** What a slot's broker says about one launch's job: `empty` only on its confirmation. */
export type JobEmptiness = 'empty' | 'running' | 'unreachable';

export type SlotPhase = 'free' | 'busy' | 'draining' | 'failed';

export type SlotView = {
  readonly id: WorkerSlotId;
  readonly phase: SlotPhase;
  /** The launch (request id) holding the slot; null when free. */
  readonly holder: string | null;
  /** MiB the holder's job may commit; 0 when free. */
  readonly commitMb: number;
  /** Epoch ms of the last phase change. */
  readonly since: number;
  readonly reason: string | null;
};

export type WindowsSlotsSnapshot = {
  readonly slots: readonly SlotView[];
  /** Slots not free (busy, draining, failed). */
  readonly occupied: number;
  /** Sum of the commitments of the occupied slots. */
  readonly committedMb: number;
  readonly systemCommit: { readonly usedMb: number; readonly limitMb: number } | null;
};

/** `host.isolation.windows` as the slots read it (live: a change applies to the next start). */
export type WindowsSlotsSettings = {
  /** Absent: w1, w2. */
  readonly slots?: readonly WorkerSlotId[] | undefined;
  /** One job's commit limit; null = a job without limit (it counts as the whole budget). */
  readonly jobMemoryMb: number | null;
  /** Absent or null: the commitments are reported but not capped. */
  readonly totalJobMemoryMb?: number | null | undefined;
};

export interface WindowsSlotsDeps {
  settings(): WindowsSlotsSettings;
  /** Asks the slot's broker about `holder`'s job. */
  jobState(slot: WorkerSlotId, holder: string): JobEmptiness;
  /** The system commit as the launcher reads it; null or absent = unknown (holds nothing back). */
  systemCommit?(): { usedMb: number; limitMb: number } | null;
  /**
   * Why the slot's broker refuses launches (it locked the slot after a process outside its job, or does
   * not answer), or null. Absent: no slot is locked. A locked slot is never handed out and never counts
   * as free to the admission (C5, App-Test 8: a locked w3 counted as free).
   */
  locked?(slot: WorkerSlotId): string | null;
  now?(): number;
}

export type SlotRefusal = {
  readonly ok: false;
  readonly code: 'slot_busy' | 'low_commit';
  readonly reason: string;
  readonly nextStep: string;
};

export type SlotRelease = { readonly ok: true } | { readonly ok: false; readonly phase: SlotPhase; readonly reason: string };

export interface WindowsSlots {
  /**
   * A free slot for `holder` (the same one again if it already holds one), or why none. `usable` narrows the
   * candidates. `pool`: the slots to choose from instead of the configured worker slots (the General's own
   * slot, which never counts as a worker slot to the admission). `rank`: among the free candidates the one
   * with the lowest rank is taken, the configured order breaking ties (C2: the slot with the fewest folders of
   * other missions, instead of always the first).
   */
  acquire(
    holder: string,
    usable?: (slot: WorkerSlotId) => boolean,
    pool?: readonly WorkerSlotId[],
    rank?: (slot: WorkerSlotId) => number,
  ): { readonly ok: true; readonly slot: WorkerSlotId } | SlotRefusal;
  /** Gives back a slot whose launch never started (nothing ran in it): free at once. */
  abandon(slot: WorkerSlotId, holder: string): void;
  /** The holder's mission ended: freed only once its broker confirms the job empty. */
  release(slot: WorkerSlotId, holder: string): SlotRelease;
  /** Asks again about every draining slot: empty frees it, too long or no broker fails it. */
  settle(): void;
  /** The slot's broker is gone (crash, not listening): its job cannot be confirmed empty. */
  brokerLost(slot: WorkerSlotId, reason: string): void;
  /** The operator lifts `failed`, only once the slot's last job reads empty. */
  reset(slot: WorkerSlotId): SlotRelease;
  slotOf(holder: string): WorkerSlotId | null;
  /** What the admission reads: no broker is asked here. */
  admission(): AdmissionResult;
  snapshot(): WindowsSlotsSnapshot;
}

type Entry = { phase: SlotPhase; holder: string | null; commitMb: number; since: number; reason: string | null };

const RUNNING_CONTINUES = 'Running work continues; new starts wait';

export function createWindowsSlots(deps: WindowsSlotsDeps): WindowsSlots {
  const now = deps.now ?? Date.now;
  const entries = new Map<WorkerSlotId, Entry>();

  const configured = (): readonly WorkerSlotId[] => deps.settings().slots ?? DEFAULT_SLOTS;
  const entry = (id: WorkerSlotId): Entry => {
    let e = entries.get(id);
    if (!e) {
      e = { phase: 'free', holder: null, commitMb: 0, since: now(), reason: null };
      entries.set(id, e);
    }
    return e;
  };
  const set = (e: Entry, phase: SlotPhase, reason: string | null): void => {
    e.phase = phase;
    e.since = now();
    e.reason = reason;
    if (phase === 'free') {
      e.holder = null;
      e.commitMb = 0;
    }
  };
  /** Configured slots first, then any slot still occupied after it left the configuration. */
  const known = (): WorkerSlotId[] => {
    const ids = [...configured()];
    for (const [id, e] of entries) if (e.phase !== 'free' && !ids.includes(id)) ids.push(id);
    return ids;
  };

  const nextCommitMb = (): number => {
    const s = deps.settings();
    return s.jobMemoryMb ?? s.totalJobMemoryMb ?? 0;
  };
  const committedMb = (): number => known().reduce((sum, id) => sum + (entries.get(id)?.commitMb ?? 0), 0);
  const systemCommit = (): { usedMb: number; limitMb: number } | null => {
    try {
      const c = deps.systemCommit?.() ?? null;
      return c && Number.isFinite(c.usedMb) && Number.isFinite(c.limitMb) && c.limitMb > 0 ? c : null;
    } catch {
      return null;
    }
  };

  /** The broker's reason for refusing launches in `id`, or null; a reader that throws locks nothing. */
  const lockOf = (id: WorkerSlotId): string | null => {
    try {
      return deps.locked?.(id) ?? null;
    } catch {
      return null;
    }
  };
  /** Free, not locked, and one `usable` allows. */
  const open = (id: WorkerSlotId, usable: (id: WorkerSlotId) => boolean): boolean =>
    entry(id).phase === 'free' && usable(id) && lockOf(id) === null;

  const describe = (id: WorkerSlotId, usable: (id: WorkerSlotId) => boolean): string => {
    const e = entry(id);
    if (e.phase === 'busy') return `${id} busy`;
    if (e.phase === 'draining') return `${id} waiting for its job to end`;
    if (e.phase === 'failed') return `${id} failed (${e.reason ?? 'unknown'})`;
    // C1a (App-Test 8): a free slot its broker locked read "w3 failed (unknown)".
    const lock = lockOf(id);
    if (lock !== null) return `${id} locked (${lock})`;
    return usable(id) ? `${id} free` : `${id} kept for other work`;
  };

  /** Why a new start cannot have a slot now, or null. */
  const refusal = (usable: (id: WorkerSlotId) => boolean, ids: readonly WorkerSlotId[] = configured()): SlotRefusal | null => {
    const free = ids.filter((id) => open(id, usable));
    if (free.length === 0) {
      const anyFailed = ids.some((id) => entry(id).phase === 'failed');
      const locked = ids.filter((id) => entry(id).phase === 'free' && lockOf(id) !== null);
      const steps = [
        ...(anyFailed ? ['A failed slot stays out of use until its broker is checked and the slot is reset.'] : []),
        ...locked.map((id) => `${id} runs nothing until it is unlocked: check what ran outside its job, then run "timon doctor --unlock-slot ${id}".`),
      ];
      return {
        ok: false, code: 'slot_busy',
        reason: locked.length > 0
          ? `No Windows worker slot can take a new start: ${ids.map((id) => describe(id, usable)).join(', ')}.`
          : `All ${ids.length} Windows worker slot(s) are taken: ${ids.map((id) => describe(id, usable)).join(', ')}.`,
        nextStep: steps.length > 0
          ? `${RUNNING_CONTINUES}. ${steps.join(' ')}`
          : `${RUNNING_CONTINUES} until a worker slot's job is confirmed empty.`,
      };
    }
    const next = nextCommitMb();
    const total = deps.settings().totalJobMemoryMb;
    const committed = committedMb();
    if (total != null && committed + next > total) {
      return {
        ok: false, code: 'low_commit',
        reason: `Windows worker jobs have ${committed} MB committed; one more job of ${next} MB would pass host.isolation.windows.totalJobMemoryMb (${total} MB).`,
        nextStep: `${RUNNING_CONTINUES} until a worker job ends; or lower host.isolation.windows.jobMemoryMb.`,
      };
    }
    const sys = systemCommit();
    if (sys && sys.limitMb - sys.usedMb < next) {
      return {
        ok: false, code: 'low_commit',
        reason: `The system commit has ${Math.round(sys.limitMb - sys.usedMb)} MB left of ${Math.round(sys.limitMb)} MB; a worker job may commit ${next} MB.`,
        nextStep: `${RUNNING_CONTINUES} until other work finishes; close other programs or enlarge the page file.`,
      };
    }
    return null;
  };

  /** One broker answer about a slot that is not free: frees, keeps draining or fails it. */
  const check = (id: WorkerSlotId, e: Entry): void => {
    if (!e.holder) return;
    const state = deps.jobState(id, e.holder);
    if (state === 'empty') {
      set(e, 'free', null);
      return;
    }
    if (state === 'unreachable') {
      set(e, 'failed', `the broker of ${id} cannot be asked whether the job of ${e.holder} ended`);
      return;
    }
    if (e.phase === 'busy') {
      set(e, 'draining', null);
      return;
    }
    if (now() - e.since >= SLOT_DRAIN_LIMIT_MS) {
      set(e, 'failed', `the job of ${e.holder} still has processes ${SLOT_DRAIN_LIMIT_MS / 1000} s after its mission ended`);
    }
  };

  /**
   * A start asking for a slot has its draining ones asked about too. The admission source does that on the
   * dispatcher's tick, but the end of the workday holds the dispatcher: on 27.12.2026 the night shift waited
   * its whole 30 min for the General's slot, because nobody asked whether the job before it had ended.
   */
  const askedAt = new Map<WorkerSlotId, number>();
  const askDraining = (ids: readonly WorkerSlotId[]): void => {
    for (const id of ids) {
      const e = entries.get(id);
      if (e?.phase !== 'draining' || now() - Math.max(e.since, askedAt.get(id) ?? 0) < SLOT_SETTLE_INTERVAL_MS) continue;
      askedAt.set(id, now());
      check(id, e);
    }
  };

  const slotOf = (holder: string): WorkerSlotId | null => {
    for (const [id, e] of entries) if (e.phase !== 'free' && e.holder === holder) return id;
    return null;
  };

  return {
    acquire(holder, usable = () => true, pool = configured(), rank) {
      const held = slotOf(holder);
      if (held) return { ok: true, slot: held };
      askDraining(pool);
      const refused = refusal(usable, pool);
      if (refused) return refused;
      const candidates = pool.filter((s) => open(s, usable));
      const rankOf = (s: WorkerSlotId): number => {
        const r = rank?.(s) ?? 0;
        return Number.isFinite(r) ? r : 0;
      };
      // A stable choice: the lowest rank, and among equals the first in the pool's order.
      const id = candidates.reduce((best, s) => (rankOf(s) < rankOf(best) ? s : best));
      const e = entry(id);
      set(e, 'busy', null);
      e.holder = holder;
      e.commitMb = nextCommitMb();
      return { ok: true, slot: id };
    },

    abandon(slot, holder) {
      const e = entries.get(slot);
      if (e && e.phase === 'busy' && e.holder === holder) set(e, 'free', null);
    },

    release(slot, holder) {
      const e = entries.get(slot);
      if (!e || e.holder !== holder) return { ok: false, phase: e?.phase ?? 'free', reason: `${slot} is not held by ${holder}` };
      if (e.phase === 'failed') return { ok: false, phase: 'failed', reason: e.reason ?? `${slot} failed` };
      check(slot, e);
      if (e.phase === 'free') return { ok: true };
      return {
        ok: false, phase: e.phase,
        reason: e.reason ?? `the job of ${holder} in ${slot} is not confirmed empty yet`,
      };
    },

    settle() {
      for (const [id, e] of entries) if (e.phase === 'draining') check(id, e);
    },

    brokerLost(slot, reason) {
      const e = entry(slot);
      if (e.phase !== 'failed') set(e, 'failed', reason);
    },

    reset(slot) {
      const e = entries.get(slot);
      if (!e || e.phase !== 'failed') return { ok: false, phase: e?.phase ?? 'free', reason: `${slot} is not failed` };
      if (e.holder) {
        const state = deps.jobState(slot, e.holder);
        if (state !== 'empty') {
          return { ok: false, phase: 'failed', reason: state === 'unreachable' ? `the broker of ${slot} still cannot be asked` : `the job of ${e.holder} still has processes` };
        }
      }
      set(e, 'free', null);
      return { ok: true };
    },

    slotOf,

    admission() {
      return refusal(() => true) ?? { ok: true };
    },

    snapshot() {
      const slots = known().map((id) => ({ id, ...entry(id) }));
      return {
        slots,
        occupied: slots.filter((s) => s.phase !== 'free').length,
        committedMb: committedMb(),
        systemCommit: systemCommit(),
      };
    },
  };
}

/**
 * The reader `registerAdmissionSource('windows-slots', …)` takes: holds nothing
 * back while the fence is off (`active`), and asks the brokers about draining
 * slots at most every `SLOT_SETTLE_INTERVAL_MS`, so a slot whose job ended is
 * freed even when no launch comes to ask.
 */
export function windowsSlotsSource(
  slots: WindowsSlots,
  options: { active: () => boolean; now?: () => number },
): () => AdmissionResult {
  const now = options.now ?? Date.now;
  let lastSettle = Number.NEGATIVE_INFINITY;
  return () => {
    if (!options.active()) return { ok: true };
    const at = now();
    if (at - lastSettle >= SLOT_SETTLE_INTERVAL_MS) {
      lastSettle = at;
      slots.settle();
    }
    return slots.admission();
  };
}

// ── E2: what a slot gets to work in ───────────────────────────────────────

/** Decision E2: only `code` and `merge` tasks get a clone of the repository in their slot. */
export function requiresClone(taskType: string | null | undefined): boolean {
  return taskType === 'code' || taskType === 'merge';
}

export type SlotWorkspace =
  /** `wN\missions\<mission>\work\repo`, prepared from a bundle of the base (P16d-4); never shared with another mission. */
  | { readonly kind: 'clone'; readonly path: string }
  /** A bundle of the reviewed SHA, not an inherited worktree (L7). */
  | { readonly kind: 'review-bundle'; readonly path: string }
  /** doc, chore, research, chat: an empty folder of the mission, no repository. */
  | { readonly kind: 'scratch'; readonly path: string };

const MISSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/**
 * Where a mission works inside its slot (E2). Only the decision: preparing the
 * clone and the review bundle is the bundle slice's (P16d-4), which wires this.
 */
export function slotWorkspace(taskType: string | null | undefined, slotRoot: string, missionId: string): SlotWorkspace {
  if (!MISSION_ID.test(missionId)) throw new Error(`mission id ${JSON.stringify(missionId)} cannot name a folder in a worker slot`);
  if (requiresClone(taskType)) return { kind: 'clone', path: win32.join(slotRoot, 'missions', missionId, 'work', 'repo') };
  if (taskType === 'review') return { kind: 'review-bundle', path: win32.join(slotRoot, 'missions', missionId, 'review') };
  return { kind: 'scratch', path: win32.join(slotRoot, 'missions', missionId, 'work') };
}
