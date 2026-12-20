/**
 * The video studio as a tool of the General: the jobs the General handed in, the one studio process that may
 * run at a time, the periodic "resume" and the one wake when a job ends.
 *
 * The state lives in a small file (`jobs.json` under the Timon home), so a restart of the daemon loses nothing:
 * Kaggle keeps computing while the PC is off, the next start picks the open jobs up again, and a notice that
 * was not delivered yet is delivered then. Nothing here publishes, spends money or touches Kaggle credentials;
 * the studio program decides about the Kaggle quota itself, and a job only ever starts through `submit`.
 *
 * Missing start pictures can be ordered from the Dot by mail (`request_pictures`): the mail login is read only
 * when needed, goes to the studio program on its stdin and nowhere else, and is never part of an answer, a notice,
 * the job file or a log line.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { StudioDotHealth } from '../../studio-hold.js';
import type { FlowMusic } from './flow-music.js';
import { JOB_NAME, resolveStudioDir, resolveStudioRef, runStudio, type StudioDir, type StudioRun } from './studio-process.js';

export type JobPhase = 'submitting' | 'open' | 'done' | 'failed';

export type StudioNotice = { key: string; title: string; body: string };

/** The mail login and address of the Dot, read at the moment of use. `password` is null while the secret is missing. */
export type DotMailConfig = { enabled: boolean; from: string; to: string; password: string | null };

/** State of an order for start pictures that was mailed to the Dot. */
export type DotRequest = {
  requestedAt: number;
  lastPollAt: number | null;
  /** Last successful look at the mailbox: only time the service really ran and could collect is counted. */
  lastOkAt: number;
  /** Time the service ran and collected since the order; the 3-hour wake counts only this. */
  liveMs: number;
  got: number;
  of: number;
  /** Why no more mail rounds are made for this order (null = still open). */
  closed: null | 'complete' | 'login' | 'expired' | 'failed';
  failures: number;
  /** When the number of pictures last went up. Absent in files written before this field existed. */
  lastGotAt?: number | null;
  /** The mail provider sent the order back: it never reached the Dot. */
  bounced?: boolean;
  /** All pictures are there, but the studio was busy: the job is still to be moved on. */
  moveOn?: boolean;
};

export type StudioJob = {
  name: string;
  drehbuch: string | null;
  submittedAt: number;
  updatedAt: number;
  phase: JobPhase;
  /** Step of the studio's own state (vorbereitet, gestartet, wartet_auf_bilder, fertig ...). */
  schritt: string | null;
  note: string | null;
  failures: number;
  lastError: string | null;
  missingPictures: string[];
  result: { video: string | null; checkOk: boolean | null; problems: string[] } | null;
  /** The order for start pictures mailed to the Dot, if there is one. */
  dot?: DotRequest | null;
  /**
   * The General conversation that ordered the job: its notices go back there. Absent in files written before this
   * field existed; `request_pictures` and `resume` on such a job set it.
   */
  chat?: string | null;
  /** Notice keys already handed to the General: each one goes out once. */
  sent: string[];
  pending: StudioNotice | null;
};

type Store = { version: 1; jobs: StudioJob[] };

export type StudioDeps = {
  /** Value of the setting STUDIO_DIR. */
  studioDir: () => string;
  /** Value of the setting STUDIO_NODE (empty = the daemon's own node). */
  nodeBinary: () => string;
  file: string;
  now: () => number;
  /** The mail login for the Dot, read when needed. */
  dotMail: () => DotMailConfig;
  /** Name of the General, or null while nobody holds the seat. */
  general: () => string | null;
  /** Writes the wake message to the General. */
  tell: (general: string, title: string, body: string, job: string, chat?: string | null) => void;
  /** An end-of-workday run is on: no new work is started. */
  workdayHeld: () => boolean;
  /** Tells the end-of-workday run that an upload runs. */
  setUploading: (busy: boolean) => void;
  log: (text: string) => void;
  /** The song driver (Google Flow Music); without it the song actions answer "not set up". */
  songs?: FlowMusic;
};

const SHORT_MS = 5 * 60_000;
/** Mail rounds while an order is open, from the start of one look to the start of the next. */
export const MAIL_POLL_MS = 2 * 60_000;
/** The General is told once when nothing has come after this much running time. */
export const DOT_WAIT_MS = 3 * 3600_000;
/** After this much running time the order is no longer collected (the General was told long before). */
const DOT_EXPIRE_MS = 48 * 3600_000;
/** A longer pause between two successful looks (PC off, no network) does not count as waiting time. */
const DOT_GAP_MS = 20 * 60_000;
const MAIL_STEP_MS = 4 * 60_000;
/** After this many failed mail rounds in a row (about an hour) the order is given up on (and the General is told). */
const DOT_MAX_FAILURES = 30;
/** How long a finished picture order is still shown in the cockpit. */
const DOT_SHOW_MS = 60 * 60_000;
const LONG_MS = 75 * 60_000;
/** After this many failed resumes in a row a job is given up on (and the General is told). */
export const MAX_FAILURES = 12;
/** A failure that does not clear by itself within this many tries in a row is told once, hours before the job is given up. */
export const TELL_FAILURES = 3;

const clip = (text: string, n: number): string => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

/** One picture order as the cockpit shows it. */
export type PictureOrder = {
  name: string; got: number; of: number; state: 'waiting' | 'bounced' | 'complete' | 'login' | 'expired' | 'failed';
  ordered_at: number; looked_at: number | null; last_picture_at: number | null;
};

export type StudioReply = Record<string, unknown> & { status: string };

export function createStudio(deps: StudioDeps) {
  let store: Store | null = null;
  let busy: { kind: string; since: number; pid: number | null } | null = null;
  // The mail has a slot of its own: an upload takes up to 75 minutes, and pictures that arrive meanwhile must not wait
  // for it. The studio locks per job, so a mail step and a step of another job never touch the same files.
  let mailBusy = false;
  let disposed = false;

  function load(): Store {
    if (store) return store;
    store = { version: 1, jobs: [] };
    if (existsSync(deps.file)) {
      try {
        const raw = JSON.parse(readFileSync(deps.file, 'utf8')) as Store;
        if (raw && Array.isArray(raw.jobs)) store = raw;
      } catch { /* a broken file starts empty; the studio's own job folders still exist */ }
    }
    // A daemon restart ended any process of ours: what was submitting is open again.
    for (const job of store.jobs) if (job.phase === 'submitting') job.phase = 'open';
    return store;
  }

  function save(): void {
    if (!store) return;
    mkdirSync(dirname(deps.file), { recursive: true });
    const tmp = `${deps.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(store), 'utf8');
    renameSync(tmp, deps.file);
  }

  const find = (name: string): StudioJob | undefined => load().jobs.find((j) => j.name === name);

  /** A job with no known origin takes the conversation that now asks for it; one that has an origin keeps it. */
  function adopt(job: StudioJob, origin: string | null): void {
    if (!origin || job.chat) return;
    job.chat = origin;
    touch(job);
  }

  function touch(job: StudioJob): void {
    job.updatedAt = deps.now();
    save();
  }

  /** Queues a notice once per key; it is delivered by `flush`. */
  function notify(job: StudioJob, key: string, title: string, body: string): void {
    if (job.sent.includes(key) || job.pending?.key === key) return;
    job.pending = { key, title, body };
    touch(job);
    flush();
  }

  /** Delivers pending notices to the General; with no General seated they wait (also across restarts). */
  function flush(): void {
    const general = deps.general();
    if (!general) return;
    for (const job of load().jobs) {
      if (!job.pending) continue;
      const notice = job.pending;
      job.sent = [...job.sent, notice.key].slice(-20);
      job.pending = null;
      // Marked before the wake: a crash in between loses one notice rather than telling twice.
      touch(job);
      try { deps.tell(general, notice.title, notice.body, job.name, job.chat ?? null); } catch (error) {
        deps.log(`studio notice for ${job.name} failed: ${(error as Error).message}`);
        job.sent = job.sent.filter((k) => k !== notice.key);
        job.pending = notice;
        touch(job);
      }
    }
  }

  const studio = (): StudioDir => resolveStudioDir(deps.studioDir());

  async function run(s: Extract<StudioDir, { ok: true }>, command: Parameters<typeof runStudio>[0], args: string[], timeoutMs: number, kind: string, stdin?: string): Promise<StudioRun> {
    return await runStudio(command, args, {
      cwd: s.dir, program: s.program, node: deps.nodeBinary(), timeoutMs, stdin,
      onStart: (pid) => { if (busy && busy.kind === kind) busy.pid = pid; },
    });
  }

  /** Takes the one slot, or null while a studio process runs. */
  function take(kind: string): (() => void) | null {
    if (busy) return null;
    busy = { kind, since: deps.now(), pid: null };
    const uploads = kind === 'advance';
    if (uploads) deps.setUploading(true);
    return () => {
      busy = null;
      if (uploads) deps.setUploading(false);
    };
  }

  /** Takes the mail slot, or null while a mail step runs. */
  function takeMail(): (() => void) | null {
    if (mailBusy) return null;
    mailBusy = true;
    return () => { mailBusy = false; };
  }

  const busyReply = (): StudioReply => ({ status: 'busy', running: busy?.kind ?? null, minutes: busy ? Math.round((deps.now() - busy.since) / 60_000) : 0,
    hint: 'one studio step runs at a time; try again later' });

  function brief(job: StudioJob): Record<string, unknown> {
    return {
      name: job.name, phase: job.phase, step: job.schritt, note: job.note,
      ...(job.missingPictures.length ? { missing_pictures: job.missingPictures.slice(0, 12) } : {}),
      ...(job.result ? { video: job.result.video, check_ok: job.result.checkOk, problems: job.result.problems.slice(0, 5) } : {}),
      ...(job.lastError ? { error: job.lastError } : {}),
      ...(job.dot ? { pictures_from_dot: { got: job.dot.got, of: job.dot.of, state: job.dot.closed ?? (job.dot.bounced ? 'bounced' : 'waiting'), ordered_minutes_ago: Math.round((deps.now() - job.dot.requestedAt) / 60_000) } } : {}),
      since_minutes: Math.round((deps.now() - job.submittedAt) / 60_000),
    };
  }

  /** What one `fortsetzen` answer says about a job; the job is updated, notices are queued. */
  function absorb(job: StudioJob, r: StudioRun): void {
    const json = r.json;
    const state = Array.isArray(json?.zustand) ? (json!.zustand as Record<string, any>[]).find((z) => z.id === job.name) : undefined;
    const failed = r.spawnError || r.timedOut || !json || json.ok === false;
    if (state) {
      job.schritt = String(state.schritt ?? '');
      job.note = clip(String((state.letzte_nachrichten ?? []).at(-1) ?? ''), 200) || null;
    }
    if (state?.schritt === 'fertig') {
      const check = state.pruefung as { ok?: boolean; probleme?: unknown[] } | null | undefined;
      job.phase = 'done';
      job.failures = 0;
      job.lastError = null;
      job.missingPictures = [];
      job.result = {
        video: typeof state.video === 'string' ? state.video : null,
        checkOk: typeof check?.ok === 'boolean' ? check.ok : null,
        problems: (check?.probleme ?? []).map((p) => clip(String(p), 160)).slice(0, 8),
      };
      touch(job);
      notify(job, 'done', `STUDIO-JOB ${job.name}: finished`,
        `STUDIO-RESULT The studio job "${job.name}" is finished and cut.\nVideo: ${job.result.video ?? 'unknown'}\n`
        + `Check: ${job.result.checkOk === null ? 'not available' : job.result.checkOk ? 'passed' : `PROBLEMS: ${job.result.problems.join('; ') || 'see the job folder'}`}\n`
        + 'Look at the check sheets in the job folder before you tell the person it is good; report it in a few sentences. Never publish: only the person decides that.');
      return;
    }
    if (state?.schritt === 'abgebrochen') {
      job.phase = 'failed';
      touch(job);
      notify(job, 'failed', `STUDIO-JOB ${job.name}: cancelled`, `STUDIO-RESULT The studio job "${job.name}" was cancelled in the studio. Tell the person.`);
      return;
    }
    if (failed) {
      job.failures += 1;
      const why = r.timedOut ? 'the studio step ran into its time limit'
        : r.spawnError ? `the studio program could not be started (${r.spawnError})`
          : clip(String(json?.fehler ?? (json?.berichte as { text?: string }[] | undefined)?.find((b) => (b as { fehler?: boolean }).fehler)?.text ?? r.stderrTail ?? 'the studio failed'), 300);
      job.lastError = why;
      touch(job);
      if (job.failures >= MAX_FAILURES) {
        job.phase = 'failed';
        touch(job);
        notify(job, 'failed', `STUDIO-JOB ${job.name}: given up`, `STUDIO-RESULT The studio job "${job.name}" failed ${job.failures} times in a row and is given up. Last error: ${why}. Tell the person.`);
      } else if (job.failures === TELL_FAILURES || /Kontingent|Startbild|Drehbuch/i.test(why)) {
        // A problem that asks someone to act or to know (quota, start picture, screenplay) wakes the General at once, once
        // per distinct text. Any other failure is retried on its own and shows in the job status (`error`); it is told
        // when it lasts, so that a broken setup is not silent until the job is given up.
        notify(job, `error:${why.slice(0, 60)}`, `STUDIO-JOB ${job.name}: problem`, `STUDIO-RESULT The studio job "${job.name}" has a problem: ${why}\nIt is tried again on its own; tell the person only if it needs them.`);
      }
      return;
    }
    job.failures = 0;
    job.lastError = null;
    const missing = Array.isArray(state?.fehlende_bilder) ? (state!.fehlende_bilder as string[]) : [];
    job.missingPictures = state?.schritt === 'wartet_auf_bilder' ? missing : [];
    // While an order at the Dot is open the General has been told already; the count falling picture by picture is no news.
    const dotOpen = !!job.dot && (job.dot.closed === null || job.dot.closed === 'complete');
    if (state?.schritt === 'wartet_auf_bilder' && !dotOpen) {
      const canOrder = deps.dotMail().enabled;
      // No order is open: this wake is the one that makes the General act (order the pictures or tell the person).
      notify(job, `pictures:${missing.length}`, `STUDIO-JOB ${job.name}: waiting for pictures`,
        `STUDIO-RESULT The studio job "${job.name}" waits for ${missing.length} start picture(s) and starts by itself once they lie there:\n${missing.slice(0, 12).join('\n')}\nTell the person which pictures are missing now, not tomorrow.`
        + (canOrder ? '\nIf the job has a picture order (bilder-auftrag.json), you can have the Dot paint them: studio_job request_pictures with the job name.' : ''));
    }
    touch(job);
  }

  /** Prepares (once) and moves a job as far as possible; starts the Kaggle run when the job is ready. */
  async function advance(job: StudioJob, s: Extract<StudioDir, { ok: true }>): Promise<void> {
    if (job.dot?.moveOn) { job.dot.moveOn = false; touch(job); }
    try {
      const known = await run(s, 'status', [job.name], SHORT_MS, 'advance');
      if (known.json?.ok !== true) {
        if (!job.drehbuch) throw new Error('the job has no saved screenplay');
        const prepared = await run(s, 'vorbereiten', [job.drehbuch], LONG_MS, 'advance');
        if (prepared.json?.ok !== true) { absorb(job, { ...prepared, json: prepared.json ?? { ok: false, fehler: prepared.stderrTail || 'the studio gave no answer' } }); return; }
      }
      const r = await run(s, 'fortsetzen', [job.name, '--starten-erlaubt'], LONG_MS, 'advance');
      absorb(job, r);
    } catch (error) {
      absorb(job, { code: 1, timedOut: false, json: { ok: false, fehler: (error as Error).message }, stderrTail: '', spawnError: null });
    }
  }

  const openJobs = (only?: string): StudioJob[] => load().jobs.filter((j) => (j.phase === 'open' || j.phase === 'submitting') && (!only || j.name === only));

  // ------------------------------------------------------------------ actions
  async function check(ref: unknown): Promise<StudioReply> {
    const s = studio();
    if (!s.ok) return { status: 'not_set_up', reason: s.reason };
    const target = resolveStudioRef(ref, s, true);
    if (!target.ok) return { status: 'refused', reason: target.reason };
    const release = take('check');
    if (!release) return busyReply();
    try {
      const r = await run(s, 'pruefe-drehbuch', [target.file!], SHORT_MS, 'check');
      if (r.spawnError || r.timedOut || !r.json) return { status: 'failed', reason: r.timedOut ? 'time limit' : r.spawnError ?? clip(r.stderrTail, 200) };
      const j = r.json;
      if (j.ok === false) return { status: 'invalid', errors: String(j.fehler ?? '').split(' | ').slice(0, 10).map((e) => clip(e, 240)) };
      const missing = (j.fehlende_bilder as string[] | undefined) ?? [];
      return {
        status: missing.length ? 'ok_waiting_for_pictures' : 'ok', name: j.name, scenes: j.szenen, seconds: j.dauer_s,
        ...(missing.length ? { missing_pictures: missing.slice(0, 12) } : {}),
        ...((j.warnungen as string[] | undefined)?.length ? { warnings: (j.warnungen as string[]).slice(0, 5).map((w) => clip(w, 200)) } : {}),
      };
    } finally { release(); }
  }

  async function submit(ref: unknown, origin: string | null): Promise<StudioReply> {
    const s = studio();
    if (!s.ok) return { status: 'not_set_up', reason: s.reason };
    const target = resolveStudioRef(ref, s, true);
    if (!target.ok) return { status: 'refused', reason: target.reason };
    const release = take('advance');
    if (!release) return busyReply();
    let name = '';
    try {
      const checked = await run(s, 'pruefe-drehbuch', [target.file!], SHORT_MS, 'advance');
      if (checked.spawnError || checked.timedOut || !checked.json) { release(); return { status: 'failed', reason: checked.timedOut ? 'time limit' : checked.spawnError ?? clip(checked.stderrTail, 200) }; }
      if (checked.json.ok === false) { release(); return { status: 'invalid', errors: String(checked.json.fehler ?? '').split(' | ').slice(0, 10).map((e) => clip(e, 240)) }; }
      name = String(checked.json.name);
      if (!JOB_NAME.test(name)) { release(); return { status: 'invalid', errors: ['the screenplay name is not usable'] }; }
    } catch (error) { release(); throw error; }
    const old = find(name);
    if (old && (old.phase === 'open' || old.phase === 'submitting')) { release(); return { status: 'already_open', name, job: brief(old) }; }
    if (old?.phase === 'done') { release(); return { status: 'already_done', name, job: brief(old), hint: 'use another name in the screenplay for a new run' }; }
    const job: StudioJob = {
      name, drehbuch: target.file, submittedAt: deps.now(), updatedAt: deps.now(), phase: 'submitting', schritt: null, note: null,
      failures: 0, lastError: null, missingPictures: [], result: null, sent: [], pending: null, chat: origin,
    };
    const jobs = load().jobs.filter((j) => j.name !== name);
    store = { version: 1, jobs: [...jobs, job].slice(-100) };
    save();
    // Back to the caller at once; the upload goes on here, the General is woken when the job ends or needs something.
    void (async () => {
      try { await advance(job, s); } finally {
        if (job.phase === 'submitting') job.phase = 'open';
        touch(job);
        release();
      }
    })();
    return { status: 'submitted', name, hint: 'uploading and starting in the background; you are woken when it needs the person or is done' };
  }

  async function status(ref: unknown): Promise<StudioReply> {
    const s = studio();
    if (!s.ok) return { status: 'not_set_up', reason: s.reason };
    if (ref === undefined || ref === null || ref === '') return await list();
    const target = resolveStudioRef(ref, s, false);
    if (!target.ok) return { status: 'refused', reason: target.reason };
    const job = target.name ? find(target.name) : undefined;
    if (!job) return { status: 'unknown', hint: 'no such job was submitted through this tool' };
    if (!busy) {
      const release = take('status');
      if (release) {
        try {
          const r = await run(s, 'status', [job.name], SHORT_MS, 'status');
          const z = (r.json?.auftraege as Record<string, any>[] | undefined)?.[0];
          if (z) {
            job.schritt = String(z.schritt ?? job.schritt ?? '');
            job.note = clip(String((z.letzte_nachrichten ?? []).at(-1) ?? job.note ?? ''), 200) || null;
            if (Array.isArray(z.fehlende_bilder) && z.schritt === 'wartet_auf_bilder') job.missingPictures = z.fehlende_bilder;
            touch(job);
          }
        } finally { release(); }
      }
    }
    return { status: 'ok', job: brief(job), studio_busy: !!busy };
  }

  async function list(): Promise<StudioReply> {
    const s = studio();
    if (!s.ok) return { status: 'not_set_up', reason: s.reason };
    const jobs = load().jobs.slice(-15).reverse();
    return { status: 'ok', open: openJobs().length, studio_busy: busy ? busy.kind : null, jobs: jobs.map(brief) };
  }

  /** Moves open jobs now (the General asked); the answer of each comes as a notice. */
  async function resume(ref: unknown, origin: string | null): Promise<StudioReply> {
    const s = studio();
    if (!s.ok) return { status: 'not_set_up', reason: s.reason };
    let only: string | undefined;
    if (ref !== undefined && ref !== null && ref !== '') {
      const target = resolveStudioRef(ref, s, false);
      if (!target.ok) return { status: 'refused', reason: target.reason };
      only = target.name ?? undefined;
      if (!only || !find(only)) return { status: 'unknown', hint: 'no such job was submitted through this tool' };
      adopt(find(only)!, origin);
    }
    if (openJobs(only).length === 0) return { status: 'nothing_open' };
    if (busy) return busyReply();
    void tick({ only, force: true }).catch((error: unknown) => deps.log(`studio resume failed: ${(error as Error).message}`));
    return { status: 'started', jobs: openJobs(only).map((j) => j.name) };
  }

  /**
   * One round over the open jobs. Does nothing (no process) without open jobs, while a studio process runs, and
   * while an end-of-workday run is on, unless the General asked for it.
   */
  async function tick(opts: { only?: string; force?: boolean } = {}): Promise<number> {
    if (disposed) return 0;
    flush();
    const todo = openJobs(opts.only);
    if (todo.length === 0 || busy) return 0;
    if (!opts.force && deps.workdayHeld()) return 0;
    const s = studio();
    if (!s.ok) return 0;
    let moved = 0;
    for (const job of todo) {
      const release = take('advance');
      if (!release) break;
      try {
        await advance(job, s);
        moved += 1;
      } finally { release(); }
      if (disposed) break;
    }
    return moved;
  }

  // ------------------------------------------------------------------ pictures from the Dot (mail)
  const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$/;

  /** Why the mail link cannot be used right now, or null. Never names an address or the password. */
  function dotProblem(cfg: DotMailConfig): string | null {
    if (!cfg.enabled) return 'the setting DOT_MAIL_ENABLED is off';
    if (!ADDRESS.test(cfg.from)) return 'the setting DOT_MAIL_FROM is empty or not an address';
    if (!ADDRESS.test(cfg.to) || !/@([a-z0-9-]+\.)*dotmail\.com$/i.test(cfg.to)) return 'the setting DOT_MAIL_TO must be an address ending in @dotmail.com';
    if (!cfg.password) return 'the secret DOT_MAIL_APP_PASSWORD is missing in the vault';
    return null;
  }

  /** The login as the studio program takes it: JSON on stdin. */
  const loginOf = (cfg: DotMailConfig): string => JSON.stringify({ adresse: cfg.from, passwort: cfg.password, dot: cfg.to });

  const dotOpenJobs = (): StudioJob[] => openJobs().filter((j) => j.dot && j.dot.closed === null);

  /**
   * An order at the Dot is open and the mail link is usable, or its pictures are there and the job is still to be moved
   * on: the end-of-workday run may wait.
   */
  function dotPending(): boolean {
    if (openJobs().some((j) => j.dot?.moveOn)) return true;
    return dotOpenJobs().length > 0 && dotProblem(deps.dotMail()) === null;
  }

  /** An order given up longer ago than this is the person's decision by now, not news. */
  const DOT_STOPPED_SHOW_MS = 7 * 86_400_000;

  /** What the health list reads: states and times only, no name and no address. */
  function dotHealth(): StudioDotHealth {
    const cfg = deps.dotMail();
    const open = dotOpenJobs();
    const stopped = openJobs().filter((j) => (j.dot?.closed === 'login' || j.dot?.closed === 'failed')
      && deps.now() - (j.dot.lastPollAt ?? j.dot.requestedAt) < DOT_STOPPED_SHOW_MS);
    return {
      enabled: cfg.enabled,
      ready: dotProblem(cfg) === null,
      lastOkAt: open.length > 0 ? Math.max(...open.map((j) => j.dot!.lastOkAt)) : null,
      stopped: stopped.length,
    };
  }

  async function requestPictures(ref: unknown, origin: string | null): Promise<StudioReply> {
    const s = studio();
    if (!s.ok) return { status: 'not_set_up', reason: s.reason };
    const cfg = deps.dotMail();
    const problem = dotProblem(cfg);
    if (problem) return { status: cfg.enabled ? 'not_set_up' : 'not_enabled', reason: problem };
    const target = resolveStudioRef(ref, s, false);
    if (!target.ok) return { status: 'refused', reason: target.reason };
    if (!target.name) return { status: 'refused', reason: 'a job name is needed, not a path' };
    const job = find(target.name);
    if (!job) return { status: 'unknown', hint: 'no such job was submitted through this tool' };
    adopt(job, origin);
    if (job.phase !== 'open') return { status: 'refused', reason: 'the job is not open' };
    if (job.dot && job.dot.closed !== 'login') return { status: 'already_requested', job: brief(job) };
    if (job.schritt !== 'wartet_auf_bilder') return { status: 'not_waiting_for_pictures', step: job.schritt, hint: 'only a job that waits for start pictures can order them' };
    const release = takeMail();
    if (!release) return { status: 'busy', running: 'mail', hint: 'the mailbox is being read; try again in a minute' };
    try {
      const r = await run(s, 'bilder-anfordern', [job.name], MAIL_STEP_MS, 'mail', loginOf(cfg));
      const j = r.json;
      if (r.spawnError || r.timedOut || !j) return { status: 'failed', reason: r.timedOut ? 'time limit' : 'the studio gave no answer' };
      if (j.ok === true) {
        const now = deps.now();
        job.dot = { requestedAt: now, lastPollAt: null, lastOkAt: now, liveMs: 0, got: Number(j.da) || 0, of: Number(j.von) || 0, closed: null, failures: 0, lastGotAt: null };
        job.sent = job.sent.filter((k) => !k.startsWith('dot:'));
        touch(job);
        return { status: 'requested', job: brief(job), hint: 'the order is in the mail; the replies are collected every few minutes while the program runs, and you are woken once: all pictures there, the Dot answers without pictures, nothing after 3 hours, or the login refused' };
      }
      const code = String(j.code ?? 'failed');
      if (code === 'besetzt') return { status: 'busy', running: job.name, hint: 'another step of this job is running; nothing was sent, try again in a minute' };
      if (code === 'anmeldung_abgelehnt') return { status: 'login_refused', hint: 'Gmail refused the login: the person must check DOT_MAIL_FROM and the secret DOT_MAIL_APP_PASSWORD; nothing was sent' };
      if (code === 'unklar_ob_gesendet') return { status: 'unclear', hint: 'a mail may or may not have gone out; it is NOT sent again. Ask the person to look in the Gmail sent folder' };
      if (code === 'tageslimit') return { status: 'daily_limit', hint: 'the daily limit of mails to the Dot is used up' };
      if (code === 'kein_bilder_auftrag') return { status: 'no_picture_order', hint: 'the job has no bilder-auftrag.json next to its screenplay' };
      return { status: 'failed', code, reason: clip(String(j.fehler ?? 'the studio failed'), 300) };
    } finally { release(); }
  }

  /** Counts the time the service really ran and collected; a long pause (PC off) between two looks is not waiting time. */
  function dotTime(d: DotRequest, now: number): void {
    const gap = now - d.lastOkAt;
    if (gap > 0 && gap <= DOT_GAP_MS) d.liveMs += gap;
    d.lastOkAt = now;
  }

  /** What one `bilder-abholen` answer means for the order; notices are queued, the job may be complete. */
  function absorbMail(job: StudioJob, r: StudioRun): void {
    const d = job.dot;
    if (!d) return;
    const j = r.json;
    const now = deps.now();
    const code = typeof j?.code === 'string' ? j.code : '';
    if (r.spawnError || r.timedOut || !j || (j.ok === false && code !== 'anmeldung_abgelehnt' && code !== 'besetzt')) {
      d.failures += 1;
      if (d.failures >= DOT_MAX_FAILURES) {
        d.closed = 'failed';
        touch(job);
        notify(job, 'dot:failed', `STUDIO-JOB ${job.name}: mail link failed`, `STUDIO-RESULT The mail link to the Dot failed ${d.failures} times in a row for the studio job "${job.name}" and is not tried again (${r.timedOut ? 'time limit' : code || 'no answer'}). ${d.got} of ${d.of} pictures arrived. Tell the person.`);
      } else touch(job);
      return;
    }
    if (code === 'besetzt') { touch(job); return; }
    if (j.ok === false) {
      d.closed = 'login';
      touch(job);
      notify(job, 'dot:login', `STUDIO-JOB ${job.name}: mail login refused`, `STUDIO-RESULT Gmail refused the login while collecting the pictures for the studio job "${job.name}". It is not tried again. Tell the person to check DOT_MAIL_FROM and the app password (secret DOT_MAIL_APP_PASSWORD).`);
      return;
    }
    d.failures = 0;
    dotTime(d, now);
    const got = Number(j.da) || 0;
    if (got > d.got) d.lastGotAt = now;
    d.got = got;
    d.of = Number(j.von) || d.of;
    if (j.alle_da === true) {
      d.closed = 'complete';
      d.moveOn = true;
      // Progress, not news: the job goes on by itself and wakes the General when it is done. The state shows in the
      // job status (`pictures_from_dot.state: complete`).
      touch(job);
      return;
    }
    d.bounced = j.unzustellbar === true;
    touch(job);
    if (d.bounced) {
      notify(job, 'dot:bounced', `STUDIO-JOB ${job.name}: the picture order came back`, `STUDIO-RESULT The mail with the picture order of the studio job "${job.name}" could not be delivered to the Dot (the mail provider sent it back); ${d.got} of ${d.of} pictures are there. Waiting will not help. Tell the person; a likely reason is a mail that is too large.`);
    }
    if (Number(j.antworten_ohne_bilder) > 0) {
      notify(job, 'dot:no-pictures', `STUDIO-JOB ${job.name}: the Dot answered without pictures`, `STUDIO-RESULT The Dot answered the picture order of the studio job "${job.name}" without a usable picture (${d.got} of ${d.of} are there). The text of the answer is not passed on. Tell the person; they can look at the mailbox.`);
    }
    if (d.liveMs >= DOT_WAIT_MS) {
      notify(job, 'dot:waiting', `STUDIO-JOB ${job.name}: no pictures yet`, `STUDIO-RESULT ${d.got} of ${d.of} start pictures for the studio job "${job.name}" have arrived from the Dot after ${Math.round(d.liveMs / 3600_000)} hours of running time. Tell the person. The mailbox is still looked at.`);
    }
    if (d.liveMs >= DOT_EXPIRE_MS) { d.closed = 'expired'; touch(job); }
  }

  /**
   * Moves the jobs on whose pictures are all there, once each. While another studio step runs they wait for the next
   * mail round, not for the slow resume round.
   */
  async function moveOnWithPictures(): Promise<void> {
    for (const job of openJobs().filter((j) => j.dot?.moveOn)) {
      if (disposed) return;
      const s = studio();
      if (!s.ok) return;
      const release = take('advance');
      if (!release) return;
      try { await advance(job, s); } finally { release(); }
    }
  }

  /**
   * One mail round: collects the replies of every open picture order (read only) and, when all pictures are there,
   * moves the job on at once. Does nothing (no process) without an open order, while the mailbox is being read, and during
   * an end-of-workday run unless that run asks (`force`). Returns how many orders were looked at.
   */
  async function pollMail(opts: { force?: boolean } = {}): Promise<number> {
    if (disposed) return 0;
    if (!opts.force && deps.workdayHeld()) return 0;
    const looked = await collectPictures(opts);
    await moveOnWithPictures();
    return looked;
  }

  async function collectPictures(opts: { force?: boolean }): Promise<number> {
    const jobs = dotOpenJobs();
    if (jobs.length === 0 || mailBusy) return 0;
    const s = studio();
    if (!s.ok) return 0;
    const cfg = deps.dotMail();
    if (dotProblem(cfg) !== null) return 0;
    let looked = 0;
    for (const job of jobs) {
      if (job.dot?.closed !== null || disposed) continue;
      if (!opts.force && job.dot.lastPollAt !== null && deps.now() - job.dot.lastPollAt < MAIL_POLL_MS - 10_000) continue;
      const release = takeMail();
      if (!release) break;
      // Counted from the start of the look: counted from its end, every second round came a moment too early and was skipped.
      job.dot.lastPollAt = deps.now();
      let r: StudioRun;
      try { r = await run(s, 'bilder-abholen', [job.name], MAIL_STEP_MS, 'mail', loginOf(cfg)); } finally { release(); }
      looked += 1;
      absorbMail(job, r);
    }
    return looked;
  }

  /** What the cockpit shows of the picture orders: the open ones, and a finished one for an hour. Names and counts only. */
  function pictureOrders(): PictureOrder[] {
    const now = deps.now();
    return load().jobs.flatMap((job) => {
      const d = job.dot;
      if (!d || job.phase === 'failed') return [];
      const recent = d.closed === 'complete' && now - (d.lastGotAt ?? d.lastOkAt) < DOT_SHOW_MS;
      const stopped = job.phase === 'open' && (d.closed === 'login' || d.closed === 'failed' || d.closed === 'expired');
      if (d.closed !== null && !recent && !stopped) return [];
      return [{ name: job.name, got: d.got, of: d.of, state: d.closed ?? (d.bounced ? 'bounced' : 'waiting'), ordered_at: d.requestedAt, looked_at: d.lastPollAt, last_picture_at: d.lastGotAt ?? null }];
    });
  }

  async function handle(action: string, ref: unknown, origin: string | null = null): Promise<StudioReply> {
    switch (action) {
      case 'check': return await check(ref);
      case 'submit': return await submit(ref, origin);
      case 'status': return await status(ref);
      case 'list': return await list();
      case 'resume': return await resume(ref, origin);
      case 'request_pictures': return await requestPictures(ref, origin);
      case 'song':
      case 'song_status':
        return deps.songs ? await deps.songs.handle(action, ref, origin) : { status: 'not_set_up', reason: 'the song driver is not available' };
      default: return { status: 'refused', reason: 'unknown action' };
    }
  }

  return {
    handle, tick, flush, load, pollMail, dotPending, dotHealth, pictureOrders,
    /** One look at the open song (Flow Music); starts no browser call without one. */
    songTick: async (): Promise<void> => { await deps.songs?.tick(); },
    openCount: () => openJobs().length,
    uploading: () => busy?.kind === 'advance',
    dispose: () => { disposed = true; deps.songs?.dispose(); },
    /** Tests only. */
    _busy: () => busy,
  };
}

export type Studio = ReturnType<typeof createStudio>;
