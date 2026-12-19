/**
 * The video studio as a tool of the General: the jobs the General handed in, the one studio process that may
 * run at a time, the periodic "resume" and the one wake when a job ends.
 *
 * The state lives in a small file (`jobs.json` under the Timon home), so a restart of the daemon loses nothing:
 * Kaggle keeps computing while the PC is off, the next start picks the open jobs up again, and a notice that
 * was not delivered yet is delivered then. Nothing here publishes, spends money or touches Kaggle credentials;
 * the studio program decides about the Kaggle quota itself, and a job only ever starts through `submit`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { JOB_NAME, resolveStudioDir, resolveStudioRef, runStudio, type StudioDir, type StudioRun } from './studio-process.js';

export type JobPhase = 'submitting' | 'open' | 'done' | 'failed';

export type StudioNotice = { key: string; title: string; body: string };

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
  /** Name of the General, or null while nobody holds the seat. */
  general: () => string | null;
  /** Writes the wake message to the General. */
  tell: (general: string, title: string, body: string, job: string) => void;
  /** An end-of-workday run is on: no new work is started. */
  workdayHeld: () => boolean;
  /** Tells the end-of-workday run that an upload runs. */
  setUploading: (busy: boolean) => void;
  log: (text: string) => void;
};

const SHORT_MS = 5 * 60_000;
const LONG_MS = 75 * 60_000;
/** After this many failed resumes in a row a job is given up on (and the General is told). */
export const MAX_FAILURES = 12;

const clip = (text: string, n: number): string => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

export type StudioReply = Record<string, unknown> & { status: string };

export function createStudio(deps: StudioDeps) {
  let store: Store | null = null;
  let busy: { kind: string; since: number; pid: number | null } | null = null;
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
      try { deps.tell(general, notice.title, notice.body, job.name); } catch (error) {
        deps.log(`studio notice for ${job.name} failed: ${(error as Error).message}`);
        job.sent = job.sent.filter((k) => k !== notice.key);
        job.pending = notice;
        touch(job);
      }
    }
  }

  const studio = (): StudioDir => resolveStudioDir(deps.studioDir());

  async function run(s: Extract<StudioDir, { ok: true }>, command: Parameters<typeof runStudio>[0], args: string[], timeoutMs: number, kind: string): Promise<StudioRun> {
    return await runStudio(command, args, {
      cwd: s.dir, program: s.program, node: deps.nodeBinary(), timeoutMs,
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

  const busyReply = (): StudioReply => ({ status: 'busy', running: busy?.kind ?? null, minutes: busy ? Math.round((deps.now() - busy.since) / 60_000) : 0,
    hint: 'one studio step runs at a time; try again later' });

  function brief(job: StudioJob): Record<string, unknown> {
    return {
      name: job.name, phase: job.phase, step: job.schritt, note: job.note,
      ...(job.missingPictures.length ? { missing_pictures: job.missingPictures.slice(0, 12) } : {}),
      ...(job.result ? { video: job.result.video, check_ok: job.result.checkOk, problems: job.result.problems.slice(0, 5) } : {}),
      ...(job.lastError ? { error: job.lastError } : {}),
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
      } else if (job.failures === 1 || /Kontingent|Startbild|Drehbuch/i.test(why)) {
        // One notice per distinct problem, not one per retry.
        notify(job, `error:${why.slice(0, 60)}`, `STUDIO-JOB ${job.name}: problem`, `STUDIO-RESULT The studio job "${job.name}" has a problem: ${why}\nIt is tried again on its own; tell the person only if it needs them.`);
      }
      return;
    }
    job.failures = 0;
    job.lastError = null;
    const missing = Array.isArray(state?.fehlende_bilder) ? (state!.fehlende_bilder as string[]) : [];
    job.missingPictures = state?.schritt === 'wartet_auf_bilder' ? missing : [];
    if (state?.schritt === 'wartet_auf_bilder') {
      notify(job, `pictures:${missing.length}`, `STUDIO-JOB ${job.name}: waiting for pictures`,
        `STUDIO-RESULT The studio job "${job.name}" waits for ${missing.length} start picture(s) and starts by itself once they lie there:\n${missing.slice(0, 12).join('\n')}\nTell the person which pictures are missing now, not tomorrow.`);
    }
    touch(job);
  }

  /** Prepares (once) and moves a job as far as possible; starts the Kaggle run when the job is ready. */
  async function advance(job: StudioJob, s: Extract<StudioDir, { ok: true }>): Promise<void> {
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

  async function submit(ref: unknown): Promise<StudioReply> {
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
      failures: 0, lastError: null, missingPictures: [], result: null, sent: [], pending: null,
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
  async function resume(ref: unknown): Promise<StudioReply> {
    const s = studio();
    if (!s.ok) return { status: 'not_set_up', reason: s.reason };
    let only: string | undefined;
    if (ref !== undefined && ref !== null && ref !== '') {
      const target = resolveStudioRef(ref, s, false);
      if (!target.ok) return { status: 'refused', reason: target.reason };
      only = target.name ?? undefined;
      if (!only || !find(only)) return { status: 'unknown', hint: 'no such job was submitted through this tool' };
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

  async function handle(action: string, ref: unknown): Promise<StudioReply> {
    switch (action) {
      case 'check': return await check(ref);
      case 'submit': return await submit(ref);
      case 'status': return await status(ref);
      case 'list': return await list();
      case 'resume': return await resume(ref);
      default: return { status: 'refused', reason: 'unknown action' };
    }
  }

  return {
    handle, tick, flush, load,
    openCount: () => openJobs().length,
    uploading: () => busy?.kind === 'advance',
    dispose: () => { disposed = true; },
    /** Tests only. */
    _busy: () => busy,
  };
}

export type Studio = ReturnType<typeof createStudio>;
