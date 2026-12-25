/**
 * One look at the mailboxes: for every account whose switch is on, read the newest inbox lines, keep the new ones,
 * delete what is older than 30 days, then at most one model call for the importance. With every switch off nothing
 * is started and no secret is read.
 *
 * The beat: first look a minute after the start's own work, then at most every 30 minutes, never during the
 * end-of-day run. Reading never changes a mailbox.
 */
import { whenBootWorkAllowed } from '../../deferred-boot.js';
import { isWorkdayEndDispatchHeld } from '../../workday-end-hold.js';
import { seatOwner } from '../../jobs-briefing.js';
import { mailConfig, type MailConfig } from './config.js';
import { readHotmail } from './hotmail.js';
import { readImap } from './imap.js';
import { addMail, pruneOld, setAccountState } from './store.js';
import { triageNewMail, type Ask, type TriageState } from './triage.js';
import { MAIL_ACCOUNTS, type FetchResult, type MailAccountId } from './types.js';

/** Only this much of the inbox is read per look: the newest lines of the last days. */
export const READ_LIMIT = 50;
export const READ_DAYS = 14;
const BEAT_MS = 30 * 60_000;
const FIRST_LOOK_DELAY_MS = 60_000;

export type RunDeps = {
  config: () => MailConfig;
  readAccount: (account: MailAccountId, config: MailConfig) => Promise<FetchResult>;
  seat: () => string | null;
  now: () => number;
  /** True while the end-of-day run goes. */
  held: () => boolean;
  ask?: Ask;
};

export async function readAccount(account: MailAccountId, config: MailConfig): Promise<FetchResult> {
  if (account === 'hotmail') {
    if (!config.hotmail.dir) return { ok: false, problem: 'not_set_up' };
    return readHotmail({ dir: config.hotmail.dir, limit: READ_LIMIT, days: READ_DAYS });
  }
  const imap = config[account].imap();
  if (!imap.host || !imap.user) return { ok: false, problem: 'not_set_up' };
  if (!imap.password) return { ok: false, problem: 'no_password' };
  return readImap({ host: imap.host, port: imap.port, user: imap.user, password: imap.password, days: READ_DAYS, limit: READ_LIMIT }, { python: config.python });
}

export const defaultRunDeps: RunDeps = {
  config: mailConfig, readAccount, seat: seatOwner, now: () => Date.now(), held: isWorkdayEndDispatchHeld,
};

export type LastLook = { at: number; triage: TriageState };

export type MailEngine = {
  /** Starts a look; false when one is running or the end-of-day run goes. */
  start(kind: 'auto' | 'manual'): { started: boolean; done: Promise<void> };
  running(): boolean;
  lastLook(): LastLook | null;
  tick(): Promise<void>;
  dispose(): void;
};

export function createEngine(deps: RunDeps = defaultRunDeps, onDone: () => void = () => undefined): MailEngine {
  let current = false;
  let disposed = false;
  let last: LastLook | null = null;
  let lastAutoAt = 0;

  async function look(owner: string): Promise<void> {
    const config = deps.config();
    const state = { hotmail: config.hotmail.enabled, gmail: config.gmail.enabled, contact: config.contact.enabled, studio: config.studio.enabled };
    for (const account of MAIL_ACCOUNTS) {
      if (!state[account]) { setAccountState(owner, account, 'off', deps.now()); continue; }
      if (disposed || deps.held()) break;
      let result: FetchResult;
      try { result = await deps.readAccount(account, config); } catch (error) {
        console.warn(`[mail] ${account} could not be read: ${(error as Error).message}`);
        result = { ok: false, problem: 'protocol' };
      }
      const now = deps.now();
      if (!result.ok) { setAccountState(owner, account, result.problem, now); continue; }
      let added = 0;
      for (const mail of result.messages) if (addMail(owner, account, mail, now)) added += 1;
      setAccountState(owner, account, 'ok', now, result.messages.length);
      console.log(`[mail] ${account}: ${result.messages.length} read, ${added} new`);
    }
    pruneOld(owner, deps.now());
    const triage = await triageNewMail(owner, { ask: deps.ask, stopped: () => disposed || deps.held(), now: deps.now });
    last = { at: deps.now(), triage: triage.state };
  }

  const engine: MailEngine = {
    start(kind) {
      const none = { started: false, done: Promise.resolve() };
      if (current || disposed || deps.held()) return none;
      const owner = deps.seat();
      const config = deps.config();
      // Nothing on: nothing starts, no mailbox is touched and no secret is read.
      if (!owner || !(config.hotmail.enabled || config.gmail.enabled || config.contact.enabled || config.studio.enabled)) {
        if (owner) for (const account of MAIL_ACCOUNTS) setAccountState(owner, account, 'off', deps.now());
        return none;
      }
      current = true;
      if (kind === 'auto') lastAutoAt = deps.now();
      const done = look(owner)
        .catch((error: unknown) => console.warn(`[mail] the look broke off: ${(error as Error).message}`))
        .then(() => { try { onDone(); } catch (error) { console.warn(`[mail] after the look: ${(error as Error).message}`); } })
        .finally(() => { current = false; });
      return { started: true, done };
    },
    running: () => current,
    lastLook: () => last,
    async tick() {
      if (current || disposed || deps.held() || deps.now() - lastAutoAt < BEAT_MS - 60_000) return;
      await engine.start('auto').done;
    },
    dispose() { disposed = true; },
  };
  return engine;
}

/** The beat: a first look a minute after the start's own work, then a check every 30 minutes. */
export function startBeat(engine: MailEngine): () => void {
  const beat = (): void => { void engine.tick().catch((error: unknown) => console.warn(`[mail] beat failed: ${(error as Error).message}`)); };
  let first: NodeJS.Timeout | null = null;
  let timer: NodeJS.Timeout | null = null;
  const stopWait = whenBootWorkAllowed(() => {
    first = setTimeout(() => {
      beat();
      timer = setInterval(beat, BEAT_MS);
      timer.unref();
    }, FIRST_LOOK_DELAY_MS);
    first.unref();
  });
  return () => {
    stopWait();
    if (first) clearTimeout(first);
    if (timer) clearInterval(timer);
    engine.dispose();
  };
}
