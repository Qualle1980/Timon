/**
 * One song at a time from Google Flow Music, ordered by the General (`studio_job song`).
 *
 * A FIXED program drives https://www.flowmusic.app in the dedicated browser profile "Flow Music": no model, no free
 * command, no free argument. It attaches the saved vocal, checks that the vocal chip and the exact order text are in
 * the composer, sends, waits for the song card, downloads the WAV once, checks it and wakes the General once.
 *
 * Safety rules kept here: the intent is saved BEFORE the send click ("sending") and a crash in between leaves the
 * song "unclear", never sent again by itself; an existing name is never ordered twice; the daily limit counts every
 * order that reached "sending"; the download menu is clicked once; nothing is clicked unless the active tab is on the
 * Flow Music origin; a person using the profile is never fought (the song waits as "browser_in_use").
 * Page text is foreign data: it is compared with the table in `flow-page.ts` and never passed on.
 */
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BeatAborted, BeatError, checkSource, prepareBeat, runLocal, type LocalRun } from './flow-beat.js';
import { speechDirSyntax } from '../gemini-live/speech-dir.js';
import { beatUploadStem, CARD_ID, FLOW, mmss, orderText, pageExpression, SongOrder, VOICE_NAME, type PageFn, type SongCard } from './flow-page.js';
import { JOB_NAME, resolveStudioDir, resolveStudioRef } from './studio-process.js';

export type SongPhase = 'queued' | 'sending' | 'sent' | 'done' | 'failed' | 'unclear' | 'login_needed';

export type Song = {
  name: string;
  titel: string;
  orderedAt: number;
  updatedAt: number;
  phase: SongPhase;
  /** Where the work is: waiting_card, download_clicked ... */
  step: string | null;
  /** A short code of the last problem; never page text. */
  note: string | null;
  attempts: number;
  voice: string;
  /** Text of the order, saved so that a restart compares the same thing. */
  order: string;
  /** When the send click was about to happen (counts for the daily limit). */
  sendingAt: number | null;
  sentAt: number | null;
  chatUrl: string | null;
  /** Card titles on the page before the order was sent. */
  before: string[];
  /** Ids of those cards: a new song may carry the title of an old one. Absent in older files. */
  beforeIds?: string[];
  cardTitle: string | null;
  /** The id of the song's own card; null or absent when the page gave none. */
  cardId?: string | null;
  downloadsBefore: string[];
  downloadClickedAt: number | null;
  file: string | null;
  /** The copy in the person's library folder (file name only), or the code of why there is none. Decided once, at the end. */
  library?: { done: boolean; name: string | null; error: string | null };
  bytes: number | null;
  seconds: number | null;
  blockedSince: number | null;
  sent: string[];
  pending: { key: string; title: string; body: string } | null;
  /** The General conversation that ordered the song: its notices go back there. Absent in older files. */
  chat?: string | null;
  /** Language and lyrics of the order, kept for the data sheet. Absent in older files. */
  sprache?: string;
  lyrics?: string;
  /** A finished song to sing on: where it is and how far its preparation is. Absent = a song without a beat. */
  beat?: { source: string; orderDir: string; outDir: string; hasVocal: boolean; file: string | null; name: string | null; /** Name of the current upload in the browser, without its ending. */ upload?: string };
  /** The data sheet (datenblatt.md) written once with the finished song; a failure never fails the song. */
  sheet?: { done: boolean; copy: string | null; error: string | null };
};

type Store = { version: 1; songs: Song[] };
export type SongReply = Record<string, unknown> & { status: string };

export type BrowserCall = (profileId: string, command: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<unknown>;

export type FlowDeps = {
  /** Value of the setting STUDIO_DIR. */
  studioDir: () => string;
  file: string;
  /** Value of the setting STUDIO_LIBRARY_DIR (empty = no copy). */
  libraryDir: () => string;
  now: () => number;
  /** Waits; a test advances its clock instead. */
  sleep: (ms: number) => Promise<void>;
  settings: () => { enabled: boolean; voice: string; maxPerDay: number };
  /** The dedicated browser profile (found or created); null while no owner exists. */
  profile: () => { id: string } | null;
  call: BrowserCall;
  /** A person holds the control of this profile right now. */
  inUse: (profileId: string) => boolean;
  general: () => string | null;
  tell: (general: string, title: string, body: string, job: string, chat?: string | null) => void;
  workdayHeld: () => boolean;
  log: (text: string) => void;
  /** Starts the local programs (vocal stripping, ffmpeg); a test injects a stand-in. */
  run?: LocalRun;
};

const POLL_MS = 3_000;
/** A menu answers at once; looking every three seconds would only be slow. */
const MENU_POLL_MS = 200;
const PAGE_WAIT_MS = 30_000;
const CONFIRM_MS = 60_000;
/** After the send click, the card should show up within this time; later the order is "unclear". */
const CARD_WAIT_MS = 15 * 60_000;
const DOWNLOAD_WAIT_MS = 3 * 60_000;
const DOWNLOAD_PROGRESS_EXTRA_MS = 3 * 60_000;
const MAX_ATTEMPTS = 5;
const LOGIN_RETRY_MS = 10 * 60_000;
const ORDER_FILE = 'lied-auftrag.json';
const ORDER_MAX_BYTES = 64 * 1024;
/** The size of one piece of an uploaded file, as the browser MCP sends it. */
const UPLOAD_CHUNK_BYTES = 128 * 1024;
const CHOOSER_WAIT_MS = 3_000;
const UPLOAD_APPEAR_MS = 30_000;
const UPLOAD_PROCESSING_MS = 15_000;

/** The browser answered, but not with what the table says: the code names the place to look. */
class Stop extends Error {
  constructor(readonly phase: 'failed' | 'login_needed', readonly code: string) { super(code); }
}
/** A person uses the profile: wait, never fight. */
class InUse extends Error {}
/** This instance was ended (the module was reloaded): a later one may already be at work on the same song. */
class Disposed extends Error {}

const localDay = (ms: number): string => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

export function createFlowMusic(deps: FlowDeps) {
  let store: Store | null = null;
  let running = false;
  let disposed = false;
  /** Ends a local program that is still running when the driver is disposed. */
  const stopLocal = new AbortController();
  const runner: LocalRun = deps.run ?? runLocal;

  function load(): Store {
    if (store) return store;
    store = { version: 1, songs: [] };
    if (existsSync(deps.file)) {
      try {
        const raw = JSON.parse(readFileSync(deps.file, 'utf8')) as Store;
        if (raw && Array.isArray(raw.songs)) store = raw;
      } catch { /* a broken file starts empty; the songs on disk stay */ }
    }
    // A restart in the middle of the send: nobody knows whether it went out, so it is never sent again.
    for (const s of store.songs) {
      if (s.phase === 'sending') {
        s.phase = 'unclear';
        s.note = 'crash_while_sending';
        queue(s, 'unclear', `STUDIO-SONG ${s.name}: unclear`, unclearText(s));
      }
    }
    return store;
  }

  function save(): void {
    // An ended instance must not write its old copy over the work of the next one.
    if (!store || disposed) return;
    mkdirSync(dirname(deps.file), { recursive: true });
    const tmp = `${deps.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(store), 'utf8');
    renameSync(tmp, deps.file);
  }

  const find = (name: string): Song | undefined => load().songs.find((s) => s.name === name);
  const touch = (s: Song): void => { s.updatedAt = deps.now(); save(); };
  const isOpen = (s: Song): boolean => s.phase === 'queued' || s.phase === 'sending' || s.phase === 'sent';

  /** Queues a notice once per key; it is delivered by `flush`. */
  function queue(s: Song, key: string, title: string, body: string): void {
    if (s.sent.includes(key) || s.pending?.key === key) return;
    s.pending = { key, title, body };
    touch(s);
    flush();
  }

  function flush(): void {
    const general = deps.general();
    if (!general || !store || disposed) return;
    for (const s of store.songs) {
      if (!s.pending) continue;
      const notice = s.pending;
      s.sent = [...s.sent, notice.key].slice(-20);
      s.pending = null;
      // Marked before the wake: a crash in between loses one notice rather than telling twice.
      touch(s);
      try { deps.tell(general, notice.title, notice.body, s.name, s.chat ?? null); } catch (error) {
        deps.log(`song notice for ${s.name} failed: ${(error as Error).message}`);
        s.sent = s.sent.filter((k) => k !== notice.key);
        s.pending = notice;
        touch(s);
      }
    }
  }

  const unclearText = (s: Song): string => `STUDIO-RESULT The order for the song "${s.name}" may or may not have gone out to Flow Music (${s.note ?? 'unknown'}). `
    + 'It is NOT sent again. Tell the person to look at the Flow Music chat in the browser profile "Flow Music"; they decide whether to order again under a new name.';

  function finish(s: Song, phase: 'failed' | 'login_needed' | 'unclear' | 'done', code: string | null): void {
    s.phase = phase;
    s.note = code;
    touch(s);
    if (phase === 'login_needed') {
      queue(s, 'login_needed', `STUDIO-SONG ${s.name}: sign-in needed`,
        `STUDIO-RESULT The browser profile "Flow Music" is not signed in to ${FLOW.origin} (${code ?? 'login'}). Nothing was sent. Tell the person to open that profile in the Timon browser and sign in; then the song can be ordered again under the same name.`);
    } else if (phase === 'failed') {
      queue(s, 'failed', `STUDIO-SONG ${s.name}: failed`,
        `STUDIO-RESULT The song "${s.name}" could not be made: ${code ?? 'unknown'}. ${s.sendingAt ? s.cardTitle ? 'The song itself exists in Flow Music, only the download failed: order it again with the same file and only the download is repeated, no new song is made.' : 'The order WAS sent to Flow Music, so look at its chat before ordering again.' : 'Nothing was sent.'} Tell the person.`);
    } else if (phase === 'unclear') {
      queue(s, 'unclear', `STUDIO-SONG ${s.name}: unclear`, unclearText(s));
    }
  }

  // ------------------------------------------------------------------ the browser
  type Pt = { x: number; y: number };
  /** Every command to the browser goes through here: an ended instance clicks nothing any more. */
  const browser: FlowDeps['call'] = async (...args) => {
    if (disposed) throw new Disposed();
    return deps.call(...args);
  };
  const profileId = (): string => {
    const p = deps.profile();
    if (!p) throw new Stop('failed', 'no_profile_owner');
    return p.id;
  };

  type Chooser = { id: string; multiple: boolean };
  const status = async (id: string): Promise<{ tabs: { id: string; url: string }[]; activeTabId: string | null; downloads: Download[]; chooser: Chooser | null }> => {
    const r = (await browser(id, { action: 'status' })) as Record<string, unknown> | null;
    const fc = r?.fileChooser as { id?: unknown; multiple?: unknown } | null | undefined;
    return {
      chooser: fc && typeof fc.id === 'string' ? { id: fc.id, multiple: fc.multiple === true } : null,
      tabs: Array.isArray(r?.tabs) ? (r!.tabs as { id: string; url: string }[]) : [],
      activeTabId: typeof r?.activeTabId === 'string' ? r.activeTabId : null,
      downloads: Array.isArray(r?.downloads) ? (r!.downloads as Download[]) : [],
    };
  };
  type Download = { id: string; name: string; mimeType: string; size: number; receivedBytes: number; state: string };

  const originOf = (url: string | undefined): string => { try { return new URL(url ?? '').origin; } catch { return ''; } };

  /** True when the active tab is on the Flow Music origin. */
  async function onFlow(id: string): Promise<boolean> {
    const s = await status(id);
    return originOf(s.tabs.find((t) => t.id === s.activeTabId)?.url) === FLOW.origin;
  }

  async function ev<T>(id: string, fn: PageFn, ...args: unknown[]): Promise<T> {
    const r = (await browser(id, { action: 'evaluate', expression: pageExpression(fn, ...args) })) as { result?: T } | null;
    return (r?.result ?? null) as T;
  }

  /** Looks at the page until `check` answers something; errors while a page loads are tried again. */
  async function until<T>(check: () => Promise<T | null | false>, ms: number, pollMs = POLL_MS): Promise<T | null> {
    const end = deps.now() + ms;
    for (;;) {
      try { const v = await check(); if (v) return v; } catch (error) { if (error instanceof InUse || error instanceof Stop || error instanceof Disposed) throw error; }
      if (deps.now() >= end) return null;
      await deps.sleep(Math.min(pollMs, Math.max(50, end - deps.now())));
    }
  }

  const free = (id: string): void => { if (deps.inUse(id)) throw new InUse(); };

  async function pointer(id: string, type: 'click' | 'move', p: Pt, opts: { check?: boolean } = {}): Promise<void> {
    if (opts.check !== false) {
      free(id);
      if (!(await onFlow(id))) throw new Stop('login_needed', 'foreign_origin');
    }
    await browser(id, { action: 'input', event: { type, x: p.x, y: p.y } });
  }

  /** Real pointer events (Radix menus ignore element.click()): move, then click at the centre. */
  async function realClick(id: string, p: Pt): Promise<void> {
    await pointer(id, 'move', p);
    await pointer(id, 'click', p);
  }

  async function pressKey(id: string, key: string): Promise<void> {
    free(id);
    if (!(await onFlow(id))) throw new Stop('login_needed', 'foreign_origin');
    await browser(id, { action: 'input', event: { type: 'key', key } });
  }

  const findPt = (id: string, q: Record<string, unknown>): Promise<(Pt & { n: number }) | null> => ev(id, 'find', q);

  async function navigate(id: string, url: string): Promise<void> {
    free(id);
    await browser(id, { action: 'navigate', url });
    const page = await until(async () => {
      const s = await ev<{ origin: string; ready: string } | null>(id, 'state');
      return s && s.ready !== 'loading' ? s : null;
    }, PAGE_WAIT_MS);
    if (!page) throw new Stop('failed', 'page_not_loading');
    if (page.origin !== FLOW.origin) throw new Stop('login_needed', 'foreign_origin');
  }

  // ------------------------------------------------------------------ the beat
  const beatName = (s: Song): string | null => (s.beat?.upload ?? null);

  /** Strips the vocal of the template and makes the MP3; short failure codes, nothing sent. */
  async function makeBeat(s: Song): Promise<void> {
    const b = s.beat!;
    const studio = resolveStudioDir(deps.studioDir());
    if (!studio.ok) throw new Stop('failed', 'studio_not_set_up');
    try {
      const done = await prepareBeat({ source: b.source, orderDir: b.orderDir, outDir: b.outDir, studioDir: studio.dir, hasVocal: b.hasVocal }, runner, stopLocal.signal,
        (name) => { s.step = name; touch(s); }, wavSeconds);
      b.file = done.file;
      b.name = done.name;
      s.step = null;
      touch(s);
    } catch (error) {
      if (error instanceof BeatAborted) throw new Disposed();
      if (error instanceof BeatError) throw new Stop('failed', error.code);
      throw error;
    }
  }

  /** Is this file input one that takes audio? An empty accept takes anything. */
  const takesAudio = (accept: string): boolean => accept.trim() === '' || /audio|\.mp3|\*\/\*/i.test(accept);

  /**
   * Uploads beat.mp3 through the composer button. The page opens a menu first; a file chooser
   * that opens at once is handled too. Audio is never given to a chooser that takes images only.
   */
  async function attachBeat(id: string, s: Song, file: string): Promise<void> {
    free(id);
    const upload = beatUploadStem();
    s.beat!.upload = upload;
    save();
    const button = await until(() => findPt(id, { sel: 'button', label: FLOW.attachLabel }), 15_000);
    if (!button) throw new Stop('failed', 'page_changed_attach_button');
    // A leftover chooser of the profile (this one is ours alone) is dismissed first.
    const old = (await status(id)).chooser;
    if (old) await browser(id, { action: 'fileUploadCancel', chooserId: old.id }).catch(() => undefined);
    await ev<boolean>(id, 'hookChooser');
    await realClick(id, button);
    let chooser = await until(async () => (await status(id)).chooser, CHOOSER_WAIT_MS, MENU_POLL_MS);
    if (!chooser) {
      const item = await until(() => findPt(id, { sel: FLOW.attachMenuItem, text: FLOW.attachMenuTexts }), 5_000, MENU_POLL_MS);
      if (!item) throw new Stop('failed', 'page_changed_attach_menu');
      await realClick(id, item);
      chooser = await until(async () => (await status(id)).chooser, 8_000, MENU_POLL_MS);
      if (!chooser) throw new Stop('failed', 'chooser_missing');
    }
    const seen = await ev<{ picked: { accept: string } | null; inputs: { accept: string }[] } | null>(id, 'pickedInput');
    const audioOk = seen?.picked ? takesAudio(seen.picked.accept) : (seen?.inputs ?? []).some((i) => takesAudio(i.accept));
    if (!audioOk) {
      await browser(id, { action: 'fileUploadCancel', chooserId: chooser.id }).catch(() => undefined);
      throw new Stop('failed', 'chooser_image_only');
    }
    if (chooser.multiple) {
      await browser(id, { action: 'fileUploadCancel', chooserId: chooser.id }).catch(() => undefined);
      throw new Stop('failed', 'chooser_unexpected');
    }
    await uploadTo(id, chooser.id, file, `${upload}.mp3`);

    // The composer must show the attachment; the page may say "Processing your upload" for up to about 15 s.
    const chips = [...FLOW.chipLabels(s.voice)];
    const look = async (): Promise<{ beat: boolean; busy: boolean } | null> => {
      const c = await ev<{ has: boolean; beat: boolean; busy: boolean } | null>(id, 'composer', FLOW.composer, chips, s.order, upload, FLOW.uploadBusy);
      return c?.has ? c : null;
    };
    const shown = await until(async () => { const c = await look(); return c?.beat ? c : null; }, UPLOAD_APPEAR_MS);
    if (!shown) throw new Stop('failed', 'beat_attachment_missing');
    const ready = await until(async () => { const c = await look(); return c && c.beat && !c.busy ? c : null; }, UPLOAD_PROCESSING_MS);
    if (!ready) throw new Stop('failed', 'beat_processing_timeout');
  }

  /** The file goes to the chooser in pieces like the browser MCP does; any failure cancels the chooser. */
  async function uploadTo(id: string, chooserId: string, file: string, name: string): Promise<void> {
    let fd: number | null = null;
    try {
      fd = openSync(file, 'r');
      const size = statSync(file).size;
      free(id);
      if (!(await onFlow(id))) throw new Stop('login_needed', 'foreign_origin');
      const begun = (await browser(id, { action: 'fileUploadBegin', chooserId, name, size })) as { uploadId?: unknown } | null;
      if (typeof begun?.uploadId !== 'string') throw new Stop('failed', 'upload_refused');
      const uploadId = begun.uploadId;
      const bytes = Buffer.alloc(UPLOAD_CHUNK_BYTES);
      for (let offset = 0; offset < size;) {
        const n = readSync(fd, bytes, 0, Math.min(bytes.length, size - offset), offset);
        if (!n) throw new Stop('failed', 'upload_file_changed');
        const next = (await browser(id, { action: 'fileUploadChunk', uploadId, offset, data: bytes.subarray(0, n).toString('base64') })) as { offset?: unknown } | null;
        offset += n;
        if (next?.offset !== offset) throw new Stop('failed', 'upload_offset');
      }
      free(id);
      await browser(id, { action: 'fileUploadCommit', chooserId, uploadIds: [uploadId] });
    } catch (error) {
      try { await deps.call(profileId(), { action: 'fileUploadCancel', chooserId }); } catch { /* the chooser may be gone already */ }
      if (error instanceof Stop || error instanceof InUse || error instanceof Disposed) throw error;
      throw new Stop('failed', 'upload_failed');
    } finally { if (fd !== null) closeSync(fd); }
  }

  // ------------------------------------------------------------------ order: queued -> sent
  async function prepareAndSend(s: Song): Promise<void> {
    // Before the browser is touched: the local work on a beat (nothing is sent if it fails, and a restart repeats it).
    if (s.beat && !s.beat.file) await makeBeat(s);
    const id = profileId();
    free(id);
    await browser(id, { action: 'start' }, { timeoutMs: 85_000 });
    await navigate(id, FLOW.libraryUrl);

    // The vocals tab of the library.
    const tab = await until(() => findPt(id, { sel: '[role="tab"], button, a', text: FLOW.vocalsTab }), PAGE_WAIT_MS);
    if (!tab) {
      const signIn = await ev<boolean>(id, 'hasButton', FLOW.signIn);
      throw new Stop(signIn ? 'login_needed' : 'failed', signIn ? 'sign_in_page' : 'page_changed_vocals_tab');
    }
    await realClick(id, tab);
    await deps.sleep(1_000);

    const more = await until(() => findPt(id, { sel: 'button', label: FLOW.vocalMore(s.voice) }), 15_000);
    if (!more) throw new Stop('failed', 'vocal_missing');
    if (more.n > 1) throw new Stop('failed', 'vocal_ambiguous');
    await realClick(id, more);
    const item = await until(() => findPt(id, { sel: FLOW.menuItem, text: FLOW.addToPrompt }), 10_000);
    if (!item) throw new Stop('failed', 'page_changed_add_to_prompt');
    await realClick(id, item);

    // The last chat opens with the vocal chip in the composer.
    const chips = [...FLOW.chipLabels(s.voice)];
    const composer = await until(async () => {
      const c = await ev<{ has: boolean; chip: boolean } | null>(id, 'composer', FLOW.composer, chips, s.order, beatName(s), FLOW.uploadBusy);
      return c?.has ? c : null;
    }, PAGE_WAIT_MS);
    if (!composer) throw new Stop('login_needed', 'composer_missing');
    if (!composer.chip) {
      const again = await until(async () => { const c = await ev<{ chip: boolean } | null>(id, 'composer', FLOW.composer, chips, s.order, beatName(s), FLOW.uploadBusy); return c?.chip ? c : null; }, 10_000);
      if (!again) throw new Stop('failed', 'chip_missing');
    }

    if (s.beat?.file) await attachBeat(id, s, s.beat.file);

    const cards = await cardsOn(id);
    s.before = [...new Set(cards.map((c) => c.title))].slice(0, 300);
    s.beforeIds = cards.flatMap((c) => c.id ?? []);
    s.chatUrl = (await ev<{ href: string }>(id, 'state')).href;
    save();

    // Replace whatever the composer holds with the order text.
    const box = await findPt(id, { sel: FLOW.composer });
    if (!box) throw new Stop('login_needed', 'composer_missing');
    await realClick(id, box);
    if (!(await ev<boolean>(id, 'focusComposer', FLOW.composer))) throw new Stop('login_needed', 'composer_missing');
    free(id);
    await browser(id, { action: 'input', event: { type: 'text', text: s.order } });

    // The last look before the send: chip and exact text.
    const check = await ev<{ has: boolean; match: boolean; chip: boolean; beat: boolean } | null>(id, 'composer', FLOW.composer, chips, s.order, beatName(s), FLOW.uploadBusy);
    if (!check?.has) throw new Stop('login_needed', 'composer_missing');
    if (!check.chip) throw new Stop('failed', 'chip_missing');
    if (!check.beat || (s.beat && !s.beat.upload)) throw new Stop('failed', 'beat_missing');
    if (!check.match) throw new Stop('failed', 'text_mismatch');
    const send = await findPt(id, { sel: 'button', label: FLOW.sendLabel });
    if (!send) throw new Stop('failed', 'page_changed_send_button');
    free(id);
    if (!(await onFlow(id))) throw new Stop('login_needed', 'foreign_origin');

    // Saved before the click: from here on a crash means "unclear", never a second send.
    s.phase = 'sending';
    s.sendingAt = deps.now();
    s.step = 'sending';
    touch(s);
    try {
      await pointer(id, 'move', send, { check: false });
      await pointer(id, 'click', send, { check: false });
    } catch (error) {
      s.note = `send_click_${(error as Error).name === 'NativeBrowserError' ? 'refused' : 'error'}`;
      finish(s, 'unclear', s.note);
      return;
    }
    // Did the page take it? The composer empties or a new card appears; if neither, it stays unclear and is not clicked again.
    const taken = await until(async () => {
      const c = await ev<{ empty: boolean } | null>(id, 'composer', FLOW.composer, chips, s.order, beatName(s), FLOW.uploadBusy);
      if (c?.empty) return true;
      return freshCards(s, await cardsOn(id)).length > 0;
    }, CONFIRM_MS).catch(() => null);
    if (!taken) { finish(s, 'unclear', 'composer_not_cleared'); return; }
    s.phase = 'sent';
    s.sentAt = deps.now();
    s.step = 'waiting_card';
    s.note = null;
    touch(s);
  }

  async function cardsOn(id: string): Promise<SongCard[]> {
    const cards = (await ev<SongCard[] | null>(id, 'cards', FLOW.cardMorePrefix)) ?? [];
    return cards.map((c) => ({ title: c.title, id: c.id !== null && CARD_ID.test(c.id) ? c.id : null }));
  }

  /** The cards that were not there before the order: told apart by their id, by the title only where the page gives no id. */
  function freshCards(s: Song, now: SongCard[]): SongCard[] {
    const known = s.beforeIds;
    const taken = load().songs.flatMap((x) => (x.name !== s.name && x.cardId ? [x.cardId] : []));
    const fresh = now.filter((c) => (known && c.id !== null ? !known.includes(c.id) && !taken.includes(c.id) : !s.before.includes(c.title)));
    // The library beside the chat lists the same song once more, without an id.
    const own = fresh.filter((c) => c.id !== null);
    return own.length ? own : fresh;
  }

  // ------------------------------------------------------------------ sent -> done
  async function collect(s: Song): Promise<void> {
    const id = profileId();
    free(id);
    if (!(await onFlow(id))) {
      // After a restart of Timon the profile is closed: it is opened first, otherwise every command is refused.
      await browser(id, { action: 'start' }, { timeoutMs: 85_000 });
      // The tab may be elsewhere: back to the chat the order went to; a sign-in page there is the person's job.
      try { await navigate(id, s.chatUrl ?? FLOW.origin); } catch (error) {
        if (error instanceof Stop && error.phase === 'login_needed') {
          queue(s, 'login_needed', `STUDIO-SONG ${s.name}: sign-in needed`,
            `STUDIO-RESULT The song "${s.name}" was ordered, but the browser profile "Flow Music" asks for a sign-in at ${FLOW.origin} now. Tell the person to sign in there; the song is picked up afterwards by itself.`);
          s.note = 'login_needed';
          touch(s);
          return;
        }
        throw error;
      }
    }
    if (s.note === 'login_needed' || s.note === 'browser_in_use') { s.note = null; s.blockedSince = null; touch(s); }

    if (!s.cardTitle) {
      const end = (s.sentAt ?? deps.now()) + CARD_WAIT_MS;
      const found = await until(async () => {
        const fresh = freshCards(s, await cardsOn(id));
        if (!fresh.length) return null;
        // One new card, or the one named like the order; several others cannot be told apart.
        const same = fresh.filter((c) => c.title.trim().toLowerCase() === s.titel.trim().toLowerCase());
        if (same.length === 1) return same[0]!;
        if (fresh.length === 1) return fresh[0]!;
        throw new Stop('failed', 'card_ambiguous');
      }, Math.max(0, Math.min(3 * 60_000, end - deps.now())));
      if (!found) {
        if (deps.now() >= end) finish(s, 'unclear', 'no_song_card');
        return;
      }
      s.cardTitle = found.title;
      s.cardId = found.id;
      s.step = 'card_found';
      touch(s);
    }

    if (s.downloadClickedAt === null) {
      free(id);
      s.downloadsBefore = (await status(id)).downloads.map((d) => d.id);
      const card = { sel: s.cardId ? `[id="${s.cardId}"] button` : 'button', label: [`${FLOW.cardMorePrefix}${s.cardTitle}`] };
      let more = await until(() => findPt(id, card), 15_000);
      if (!more) {
        // After a restart the tab may show another page of the site.
        await navigate(id, s.chatUrl ?? FLOW.origin);
        more = await until(() => findPt(id, card), PAGE_WAIT_MS);
      }
      if (!more) throw new Stop('failed', 'page_changed_card_menu');
      await realClick(id, more);
      const dl = await until(() => findPt(id, { sel: FLOW.menuItem, text: FLOW.download }), 8_000, MENU_POLL_MS);
      if (!dl) throw new Stop('failed', 'page_changed_download_menu');
      // The pointer rests on "Download"; the submenu is walked with the keys. A pointer that jumps to "WAV" closes the
      // submenu when it opens to the left (a narrow window), and the click lands on nothing.
      await pointer(id, 'move', dl);
      const focused = (accept: (item: string) => boolean): Promise<string | null> => until(async () => {
        const item = await ev<string | null>(id, 'focusedItem', FLOW.menuItem);
        return item !== null && accept(item) ? item : null;
      }, 3_000, MENU_POLL_MS);
      const isDownload = (item: string): boolean => (FLOW.download as readonly string[]).includes(item);
      const isWav = (item: string | null): boolean => item !== null && (FLOW.wav as readonly string[]).includes(item);
      if (!(await focused(isDownload))) throw new Stop('failed', 'page_changed_download_menu');
      await pressKey(id, 'ArrowRight');
      let item = await focused((t) => !isDownload(t));
      for (let step = 0; step < 8 && item !== null && !isWav(item); step++) {
        const before: string = item;
        await pressKey(id, 'ArrowDown');
        item = await focused((t) => t !== before);
      }
      if (!isWav(item)) throw new Stop('failed', 'page_changed_wav_item');
      free(id);
      // Saved before the click: this click is made once, whatever happens next.
      s.downloadClickedAt = deps.now();
      s.step = 'download_clicked';
      touch(s);
      await pressKey(id, 'Enter');
    }

    // The download shows up in the browser's list up to a minute after the click.
    const clicked = s.downloadClickedAt!;
    const got = await until(async () => {
      const list = (await status(id)).downloads.filter((d) => !s.downloadsBefore.includes(d.id));
      const bad = list.find((d) => d.state === 'interrupted' || d.state === 'cancelled');
      if (bad && !list.some((d) => d.state === 'completed')) throw new Stop('failed', 'download_interrupted');
      const done = list.find((d) => d.state === 'completed' && (/\.wav$/i.test(d.name) || /wav/i.test(d.mimeType)));
      if (done) return done;
      const moving = list.some((d) => d.state === 'progressing');
      // A download that is still coming gets more time; none at all is given up on after three minutes.
      if (deps.now() - clicked > DOWNLOAD_WAIT_MS + (moving ? DOWNLOAD_PROGRESS_EXTRA_MS : 0)) throw new Stop('failed', 'download_timeout');
      return null;
    }, 2 * 60_000);
    if (!got) return; // looked long enough for this round; the next one goes on
    await save_wav(s, id, got);
  }

  /** Reads the finished download in chunks, checks it and puts it in place without overwriting anything. */
  async function save_wav(s: Song, id: string, d: Download): Promise<void> {
    const studio = resolveStudioDir(deps.studioDir());
    if (!studio.ok) throw new Stop('failed', 'studio_not_set_up');
    const dir = join(studio.dir, 'lieder', s.name, 'lied');
    const target = join(dir, `${s.name}.wav`);
    if (existsSync(target)) throw new Stop('failed', 'already_exists');
    mkdirSync(dir, { recursive: true });
    const part = `${target}.part`;
    rmSync(part, { force: true });
    const fd = openSync(part, 'w');
    let total = 0;
    try {
      for (let offset = 0; ;) {
        const r = (await browser(id, { action: 'downloadRead', downloadId: d.id, offset, length: 128 * 1024 })) as { data?: string; eof?: boolean } | null;
        const bytes = Buffer.from(typeof r?.data === 'string' ? r.data : '', 'base64');
        if (bytes.length) { writeAll(fd, bytes); total += bytes.length; offset += bytes.length; }
        if (r?.eof === true) break;
        if (!bytes.length) throw new Stop('failed', 'download_read_empty');
      }
    } catch (error) { closeSync(fd); rmSync(part, { force: true }); throw error; }
    closeSync(fd);
    try {
      const head = readHead(part);
      if (total !== d.receivedBytes || (d.size > 0 && total !== d.size)) throw new Stop('failed', 'size_mismatch');
      if (head.length < 44 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') throw new Stop('failed', 'bad_wav');
      s.seconds = wavSeconds(head, total);
      if (existsSync(target)) throw new Stop('failed', 'already_exists');
      copyFileSync(part, target, constants.COPYFILE_EXCL);
    } finally { rmSync(part, { force: true }); }
    s.file = target;
    s.bytes = total;
    s.phase = 'done';
    s.step = null;
    s.note = null;
    // Recorded with the result, before anything else can fail: a song is copied once, never again after a restart.
    s.library = copyToLibrary(target, s.name);
    s.sheet = writeSheet(s, join(studio.dir, 'lieder', s.name));
    touch(s);
    try { await browser(id, { action: 'downloadDelete', downloadId: d.id }); } catch { /* the copy is made; a leftover in the browser does no harm */ }
    queue(s, 'done', `STUDIO-SONG ${s.name}: finished`,
      `STUDIO-RESULT The song "${s.name}" (title "${s.titel}") is finished and saved as WAV:\n${target}\n${s.seconds ? `Length about ${Math.floor(s.seconds / 60)}:${String(Math.round(s.seconds % 60)).padStart(2, '0')}. ` : ''}`
      + (s.library?.name ? `A copy also lies in the person's library folder as Musik/${s.library.name}. ` : s.library?.error ? `The copy into the library folder failed (${s.library.error}); the song itself is fine. ` : '')
      + 'The person must listen to it first; never publish it. Report it in a few sentences.');
  }

  /**
   * Copies a finished song to <library>/Musik/<name>.wav. Never overwrites: a taken name gets " 2", " 3" ... (COPYFILE_EXCL).
   * A failure is noted and never turns the song into a failure; the original in the studio stays.
   */
  function copyToLibrary(source: string, name: string): { done: boolean; name: string | null; error: string | null } {
    const raw = deps.libraryDir().trim();
    if (!raw) return { done: false, name: null, error: null };
    try {
      if (speechDirSyntax(raw)) return { done: false, name: null, error: 'library_dir_invalid' };
      if (!existsSync(raw) || !statSync(raw).isDirectory()) return { done: false, name: null, error: 'library_dir_missing' };
      const dir = join(raw, 'Musik');
      mkdirSync(dir, { recursive: true });
      for (let n = 1; n <= 99; n++) {
        const file = `${name}${n === 1 ? '' : ` ${n}`}.wav`;
        try { copyFileSync(source, join(dir, file), constants.COPYFILE_EXCL); return { done: true, name: file, error: null }; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      return { done: false, name: null, error: 'library_names_taken' };
    } catch (error) {
      deps.log(`song ${name}: library copy failed (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
      return { done: false, name: null, error: 'library_copy_failed' };
    }
  }

  /**
   * Writes lieder/<name>/datenblatt.md and copies it beside the song in the library. Never overwrites; a failure is noted
   * and never turns the song into a failure. No guesses about tempo or key: only what the order itself says.
   */
  function writeSheet(s: Song, folder: string): { done: boolean; copy: string | null; error: string | null } {
    try {
      const language = { de: 'German', en: 'English', ar: 'Lebanese Arabic' }[s.sprache as 'de' | 'en' | 'ar'] ?? s.sprache ?? 'unknown';
      const lines = [
        `# ${s.titel}`, '',
        `- Song name: ${s.name}`,
        `- Language: ${language}`,
        `- Length: ${s.seconds ? mmss(Math.round(s.seconds)) : 'unknown'}`,
        `- Date: ${new Date(deps.now()).toISOString()}`,
        `- Finished beat used: ${s.beat ? `yes, ${s.beat.source}${s.beat.hasVocal ? ' (its vocal was removed first)' : ' (used as it is)'}` : 'no'}`,
        `- Saved vocal: ${s.voice}`, '',
        '## Order text', '', s.order, '',
        '## Lyrics', '', s.lyrics ?? '', '',
      ];
      const file = join(folder, 'datenblatt.md');
      writeFileSync(file, lines.join('\n'), { encoding: 'utf8', flag: 'wx' });
      let copy: string | null = null;
      const wav = s.library?.name;
      const raw = deps.libraryDir().trim();
      if (wav && s.library?.done && raw) {
        const target = join(raw, 'Musik', wav.replace(/\.wav$/i, '.md'));
        try { copyFileSync(file, target, constants.COPYFILE_EXCL); copy = target.slice(Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\')) + 1); } catch (error) {
          deps.log(`song ${s.name}: data sheet copy failed (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
          return { done: true, copy: null, error: 'sheet_copy_failed' };
        }
      }
      return { done: true, copy, error: null };
    } catch (error) {
      deps.log(`song ${s.name}: data sheet failed (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
      return { done: false, copy: null, error: 'sheet_failed' };
    }
  }

  // ------------------------------------------------------------------ driving
  async function drive(s: Song): Promise<void> {
    if (running || disposed) return;
    running = true;
    try {
      if (s.phase === 'queued') {
        if (!deps.settings().enabled) return;
        try { await prepareAndSend(s); } catch (error) { handleError(s, error); }
      }
      if (s.phase === 'sent') {
        try { await collect(s); } catch (error) { handleError(s, error); }
      }
    } finally { running = false; }
  }

  function handleError(s: Song, error: unknown): void {
    if (error instanceof Disposed) return;
    if (error instanceof InUse) {
      s.blockedSince = s.blockedSince ?? deps.now();
      s.note = 'browser_in_use';
      touch(s);
      // No wake: it goes on by itself when the person is done, and the song status says `browser_in_use`.
      return;
    }
    s.blockedSince = null;
    if (s.phase === 'sending') { finish(s, 'unclear', error instanceof Stop ? error.code : 'error_while_sending'); return; }
    if (error instanceof Stop) {
      if (s.phase === 'sent' && error.phase === 'login_needed') { s.note = error.code; touch(s); return; }
      finish(s, error.phase, error.code);
      return;
    }
    const code = (error as { body?: { code?: string } }).body?.code ?? 'browser_error';
    deps.log(`song ${s.name}: ${code}`);
    s.attempts += 1;
    s.note = code;
    touch(s);
    // Before the send a hiccup of the browser is retried; after it, waiting goes on until the deadlines.
    if (s.phase === 'queued' && s.attempts >= MAX_ATTEMPTS) finish(s, 'failed', code);
  }

  /** Looks at the open song. Does nothing (no browser call) without an open song. */
  async function tick(opts: { force?: boolean } = {}): Promise<void> {
    if (disposed) return;
    flush();
    const s = load().songs.find(isOpen);
    if (!s || running) return;
    if (!deps.settings().enabled) return;
    if (s.phase === 'queued' && !opts.force && deps.workdayHeld()) return;
    // Asking for a sign-in: look again only now and then, not every minute.
    if (s.phase === 'sent' && s.note === 'login_needed' && deps.now() - s.updatedAt < LOGIN_RETRY_MS) return;
    await drive(s);
  }

  // ------------------------------------------------------------------ actions
  function brief(s: Song): Record<string, unknown> {
    return {
      name: s.name, phase: s.phase, step: s.step, note: s.note, title: s.titel,
      ...(s.file ? { file: s.file, bytes: s.bytes, seconds: s.seconds, library_copy: s.library?.name ?? s.library?.error ?? null } : {}),
      since_minutes: Math.round((deps.now() - s.orderedAt) / 60_000),
    };
  }

  function readOrder(ref: unknown, dir: string): { ok: true; order: SongOrder; orderDir: string } | { ok: false; reply: SongReply } {
    const target = resolveStudioRef(ref, { dir }, true);
    if (!target.ok) return { ok: false, reply: { status: 'refused', reason: target.reason } };
    if (!target.file || target.file.split(/[\\/]/).pop()!.toLowerCase() !== ORDER_FILE) return { ok: false, reply: { status: 'refused', reason: `a song order is a file named ${ORDER_FILE} inside the studio folder` } };
    let text: string;
    try {
      if (statSync(target.file).size > ORDER_MAX_BYTES) return { ok: false, reply: { status: 'refused', reason: 'the song order is larger than 64 KB' } };
      text = readFileSync(target.file, 'utf8');
    } catch { return { ok: false, reply: { status: 'refused', reason: 'the file cannot be read' } }; }
    let json: unknown;
    try { json = JSON.parse(text); } catch { return { ok: false, reply: { status: 'invalid', errors: ['the file is not valid JSON'] } }; }
    const parsed = SongOrder.safeParse(json);
    if (!parsed.success) return { ok: false, reply: { status: 'invalid', errors: parsed.error.issues.slice(0, 8).map((i) => `${i.path.join('.') || 'file'}: ${i.message}`.slice(0, 200)) } };
    return { ok: true, order: parsed.data, orderDir: dirname(target.file) };
  }

  async function order(ref: unknown, origin: string | null): Promise<SongReply> {
    const cfg = deps.settings();
    if (!cfg.enabled) return { status: 'not_enabled', reason: 'the setting FLOW_MUSIC_ENABLED is off' };
    if (!VOICE_NAME.test(cfg.voice)) return { status: 'not_set_up', reason: 'the setting FLOW_MUSIC_VOICE is empty or not a plain name' };
    const studio = resolveStudioDir(deps.studioDir());
    if (!studio.ok) return { status: 'not_set_up', reason: studio.reason };
    if (deps.workdayHeld()) return { status: 'held', hint: 'an end-of-workday run is on: no new song is started now; try again later' };
    const read = readOrder(ref, studio.dir);
    if (!read.ok) return read.reply;
    const o = read.order;
    if (o.vorlage) {
      // The template must be there before anything is queued: a missing file is told at once, not minutes later.
      const src = checkSource(read.orderDir, o.vorlage);
      if (!src.ok) return { status: 'invalid', errors: ['vorlage: the file is not next to the order file'] };
    }
    if (!JOB_NAME.test(o.name)) return { status: 'invalid', errors: ['name is not usable'] };
    if (existsSync(join(studio.dir, 'lieder', o.name, 'lied', `${o.name}.wav`))) return { status: 'already_exists', name: o.name, hint: 'a song with this name is already saved; use another name' };
    const open = load().songs.find(isOpen);
    if (open) return { status: 'busy', song: brief(open), hint: 'one song at a time' };
    const old = find(o.name);
    // The song exists, only its download failed: the same order fetches it, nothing is sent again.
    if (old && old.phase === 'failed' && old.cardTitle && !old.file) {
      old.phase = 'sent';
      old.step = 'card_found';
      old.note = null;
      old.downloadClickedAt = null;
      old.sent = old.sent.filter((k) => k !== 'failed');
      if (!old.chat && origin) old.chat = origin;
      touch(old);
      void drive(old).catch((error: unknown) => deps.log(`song drive failed: ${(error as Error).message}`));
      return { status: 'download_again', name: old.name, hint: 'the song exists in Flow Music already; only the download is repeated, no new song is made. You are woken once.' };
    }
    // Only an attempt that proved to send nothing may be made again under its name.
    if (old && !((old.phase === 'failed' || old.phase === 'login_needed') && old.sendingAt === null)) return { status: 'already_ordered', name: o.name, song: brief(old), hint: 'use another name for a new song' };
    const today = localDay(deps.now());
    const used = load().songs.filter((x) => x.sendingAt !== null && localDay(x.sendingAt) === today).length;
    if (used >= cfg.maxPerDay) return { status: 'daily_limit', hint: `the limit of ${cfg.maxPerDay} songs a day (FLOW_MUSIC_MAX_PER_DAY) is used up` };
    if (!deps.profile()) return { status: 'not_set_up', reason: 'no account owns the browser profile "Flow Music" yet' };
    const song: Song = {
      name: o.name, titel: o.titel, orderedAt: deps.now(), updatedAt: deps.now(), phase: 'queued', step: null, note: null, attempts: 0,
      voice: cfg.voice, order: orderText(o, cfg.voice), sendingAt: null, sentAt: null, chatUrl: null, before: [], cardTitle: null,
      downloadsBefore: [], downloadClickedAt: null, file: null, bytes: null, seconds: null, blockedSince: null, sent: [], pending: null, chat: origin,
      sprache: o.sprache, lyrics: o.text,
      ...(o.vorlage ? { beat: { source: o.vorlage, orderDir: read.orderDir, outDir: join(studio.dir, 'lieder', o.name), hasVocal: o.vorlage_hat_gesang !== false, file: null, name: null } } : {}),
    };
    store = { version: 1, songs: [...load().songs.filter((x) => x.name !== o.name), song].slice(-100) };
    save();
    void drive(song).catch((error: unknown) => deps.log(`song drive failed: ${(error as Error).message}`));
    return { status: 'ordered', name: o.name, hint: 'the browser works in the background; you are woken once when the song is saved or needs the person. The person must listen to it before anything is published.' };
  }

  async function songStatus(ref: unknown): Promise<SongReply> {
    const songs = load().songs;
    if (ref === undefined || ref === null || ref === '') return { status: 'ok', open: songs.filter(isOpen).length, songs: songs.slice(-10).reverse().map(brief) };
    if (typeof ref !== 'string' || !JOB_NAME.test(ref.trim())) return { status: 'refused', reason: 'a song name is needed' };
    const s = find(ref.trim());
    return s ? { status: 'ok', song: brief(s) } : { status: 'unknown', hint: 'no such song was ordered through this tool' };
  }

  async function handle(action: string, ref: unknown, origin: string | null = null): Promise<SongReply> {
    if (action === 'song') return await order(ref, origin);
    if (action === 'song_status') return await songStatus(ref);
    return { status: 'refused', reason: 'unknown action' };
  }

  return {
    handle, tick, flush, load,
    open: () => load().songs.filter(isOpen).length,
    dispose: () => { disposed = true; stopLocal.abort(); },
  };
}

export type FlowMusic = ReturnType<typeof createFlowMusic>;

function writeAll(fd: number, bytes: Buffer): void {
  let done = 0;
  while (done < bytes.length) done += writeSync(fd, bytes, done, bytes.length - done);
}

function readHead(file: string): Buffer {
  const fd = openSync(file, 'r');
  try { const b = Buffer.alloc(4096); const n = readSync(fd, b, 0, b.length, 0); return b.subarray(0, n); } finally { closeSync(fd); }
}

/** Length from the `fmt ` byte rate and the `data` chunk; a streamed file with a bogus size uses the rest of the file. */
export function wavSeconds(head: Buffer, fileSize: number): number | null {
  let pos = 12;
  let byteRate = 0;
  while (pos + 8 <= head.length) {
    const id = head.toString('latin1', pos, pos + 4);
    const size = head.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 16 <= head.length) byteRate = head.readUInt32LE(pos + 16);
    if (id === 'data') {
      const real = size === 0 || size === 0xffffffff || pos + 8 + size > fileSize ? fileSize - (pos + 8) : size;
      return byteRate > 0 ? real / byteRate : null;
    }
    pos += 8 + size + (size % 2);
  }
  return null;
}
