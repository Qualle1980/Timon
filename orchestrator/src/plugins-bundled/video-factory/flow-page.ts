/**
 * Everything the song driver knows about the page of Google Flow Music (https://www.flowmusic.app), in one place.
 *
 * The labels and selectors below were read by hand on 2026-12-19 and cannot be checked from here: when the page
 * changes, this table is the only thing to fix. Page text is foreign data: it is only ever compared with this table,
 * never passed on. The scripts run in the page through `evaluate`; each one is a constant function and its arguments
 * go in as JSON, nothing is concatenated into the code.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { JOB_NAME } from './studio-process.js';

export const FLOW = {
  origin: 'https://www.flowmusic.app',
  libraryUrl: 'https://www.flowmusic.app/library/ingredients',
  /** The tab of the saved vocals in the library (German UI first, English probably). */
  vocalsTab: ['gesang', 'vocals'],
  /** Buttons that only a page asking for a sign-in shows. */
  signIn: ['sign in', 'log in', 'anmelden', 'continue with google', 'mit google fortfahren'],
  /** The "..." button of a vocal row. The row also holds "Play <source song>", so only the whole label counts. */
  vocalMore: (voice: string): string[] => [`more options for ${voice}`],
  /** Item of the "..." menu of a vocal. */
  addToPrompt: ['add to prompt'],
  /** The composer of the chat (the text box). */
  composer: 'textarea[placeholder="Message Producer"], [contenteditable="true"][aria-placeholder="Message Producer"], [contenteditable="true"][data-placeholder="Message Producer"]',
  sendLabel: ['send message'],
  /** Labels of the chip of an attached vocal. */
  chipLabels: (voice: string): string[] => [`remove ${voice}`, `play ${voice}`],
  /** A song card is found by its button "More options for <title>"; this is the part before the title (lower case). */
  cardMorePrefix: 'more options for ',
  menuItem: '[role="menuitem"]',
  download: ['download', 'herunterladen'],
  wav: ['wav'],
  // Read on the real page on 2026-12-21: the composer button that adds a beat opens a menu (Create: Record, Lyrics, Style,
  // Remix; Upload: Audio, Image). A page that opens the file chooser at once is supported too.
  attachLabel: ['add audio or image'],
  /** Labels of the hidden inputs beside it (documentation for the hand check; the driver reads their `accept`). */
  attachInputs: ['upload audio file', 'upload image file'],
  /** Items of a menu behind that button that mean "an audio file from this computer" (lower case, whole text). German and English. */
  attachMenuItem: '[role="menuitem"], [role="option"]',
  attachMenuTexts: ['audio', 'upload audio', 'upload audio file', 'upload an audio file', 'upload file', 'upload from computer', 'audio hochladen', 'audiodatei hochladen', 'audio-datei hochladen', 'datei hochladen', 'vom computer hochladen'],
  /** While one of these is shown the upload is still being processed (it stays up to about 15 s). */
  uploadBusy: ['processing your upload', 'upload wird verarbeitet'],
} as const;

/**
 * The name the beat gets in the browser, without its ending: the page shows an upload without it ("Play ya-amar-beat").
 * New for every attempt, because the chat keeps the cards of earlier uploads: only this one may count as attached.
 */
export const beatUploadStem = (): string => `beat-${randomBytes(4).toString('hex')}`;

/** The scripts that run in the page. Plain strings on purpose: a compiler must not rewrite them. */
const PAGE = {
  state: String.raw`() => ({ href: location.href, origin: location.origin, ready: document.readyState })`,
  /**
   * q = { sel, text?: string[] (whole text, case blind), label?: string[] (whole aria-label) }.
   * Scrolls the element into view and answers the centre of it in viewport pixels, or null.
   */
  find: String.raw`(q) => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const text = (q.text || []).map(norm);
    const label = (q.label || []).map(norm);
    const nodes = Array.from(document.querySelectorAll(q.sel)).filter((el) => {
      const t = norm(el.textContent);
      const a = norm(el.getAttribute('aria-label'));
      if (text.length && !text.some((w) => t === w)) return false;
      if (label.length && !label.includes(a)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!nodes.length) return null;
    const el = nodes[0];
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), n: nodes.length };
  }`,
  /** The text of the menu item that has the keyboard focus, or null. */
  focusedItem: String.raw`(sel) => {
    const el = document.activeElement;
    return el && el.matches(sel) ? (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase() : null;
  }`,
  /**
   * All song cards on the page as { id, title }: the title from the label of their "More options for ..." button, the id
   * from the element "song-<uuid>" around it. Rows of the library beside the chat have no id (null). Two songs may carry
   * the same title, never the same id.
   */
  cards: String.raw`(prefix) => {
    const out = [];
    for (const el of document.querySelectorAll('button[aria-label]')) {
      const a = (el.getAttribute('aria-label') || '').trim();
      if (!a.toLowerCase().startsWith(prefix)) continue;
      const title = a.slice(prefix.length).trim();
      if (!title) continue;
      const box = el.closest('[id^="song-"]');
      const id = box ? box.id : null;
      if (!out.some((c) => c.id === id && (id || c.title === title))) out.push({ id, title });
    }
    return out;
  }`,
  /**
   * What the composer holds, compared in the page: { has, match, empty, chip, beat, busy }. The text itself never leaves the
   * page. `beat` = no beat expected, or an element outside the composer carries the name of the upload (without its ending); `busy` = an upload notice shows.
   */
  composer: String.raw`(sel, chips, expected, beatName, busyWords) => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const el = document.querySelector(sel);
    if (!el) return { has: false, match: false, empty: true, chip: false, beat: false, busy: false };
    const text = norm('value' in el ? el.value : el.innerText);
    const labels = Array.from(document.querySelectorAll('button[aria-label]')).map((b) => (b.getAttribute('aria-label') || '').trim().toLowerCase());
    const name = beatName ? beatName.toLowerCase() : '';
    const carries = (n) => n !== el && !n.contains(el) && !el.contains(n) && n.tagName !== 'INPUT' && n.tagName !== 'TEXTAREA'
      && [n.getAttribute('aria-label'), n.getAttribute('title'), n.children.length < 4 ? n.textContent : ''].some((v) => {
        const t = norm(v).toLowerCase();
        return t.length > 0 && t.length < 200 && t.includes(name);
      });
    const beat = !name || Array.from(document.querySelectorAll('[aria-label], [title], span, p, a, button, li, div')).some(carries);
    const bodyText = norm(document.body ? document.body.innerText : '').toLowerCase();
    const busy = (busyWords || []).some((w) => bodyText.includes(w));
    return { has: true, match: text === norm(expected), empty: text === '', chip: chips.every((c) => labels.includes(c.toLowerCase())), beat, busy };
  }`,
  /**
   * Starts to note which file input the page opens (the click event of an input of type file), so that a chooser can be
   * told apart: audio or only images. Answers true.
   */
  hookChooser: String.raw`() => {
    window.__flowPick = null;
    if (!window.__flowHooked) {
      window.__flowHooked = true;
      document.addEventListener('click', (e) => {
        const t = e.target;
        if (t && t.tagName === 'INPUT' && t.type === 'file') window.__flowPick = { accept: t.getAttribute('accept') || '', label: (t.getAttribute('aria-label') || '').toLowerCase() };
      }, true);
    }
    return true;
  }`,
  /** { picked: the input that was opened last or null, inputs: every file input of the page } with its accept and label. */
  pickedInput: String.raw`() => ({
    picked: window.__flowPick || null,
    inputs: Array.from(document.querySelectorAll('input[type="file"]')).map((i) => ({ accept: i.getAttribute('accept') || '', label: (i.getAttribute('aria-label') || '').toLowerCase() })),
  })`,
  /** Puts the cursor in the composer with its content selected, so that typed text replaces it. */
  focusComposer: String.raw`(sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.focus();
    if ('value' in el) { el.select(); return true; }
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }`,
  /** True when any button or link has one of these texts (a page asking for a sign-in). */
  hasButton: String.raw`(words) => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    return Array.from(document.querySelectorAll('button, a')).some((el) => words.includes(norm(el.textContent)));
  }`,
} as const;

export type PageFn = keyof typeof PAGE;

export type SongCard = { id: string | null; title: string };

/** The only shape of a card id that is accepted: it goes into a selector. */
export const CARD_ID = /^song-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The expression for `evaluate`: a tag comment (so a test page can tell the scripts apart), the constant function, JSON arguments. */
export function pageExpression(fn: PageFn, ...args: unknown[]): string {
  return `/*flow:${fn}*/(${PAGE[fn]})(${args.map((a) => JSON.stringify(a)).join(',')})`;
}

/** Tests only: the source of every script, to prove it compiles. */
export const PAGE_SOURCES: Readonly<Record<string, string>> = PAGE;

// ------------------------------------------------------------------ the order

/** What the order says about the language of the lyrics: the saved vocal keeps its timbre, its accent follows the language. */
const LANGUAGES = {
  de: { voice: 'same voice and same timbre, with clear, natural, native German pronunciation and small oriental vocal ornaments only at the ends of lines', sing: 'German' },
  en: { voice: 'same voice and same timbre, with clear, natural, native English pronunciation and small oriental vocal ornaments only at the ends of lines', sing: 'English' },
  ar: { voice: 'same voice, same timbre and same Lebanese accent', sing: 'Lebanese Arabic' },
} as const;

/** A beat template: a plain file name (no path part, no leading "-" or "."), next to the order file. */
export const BEAT_SOURCE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _().,+&'-]{0,100}\.(?:mp3|wav|m4a)$/iu;

/** The file `lied-auftrag.json`: exactly these keys. Messages never repeat a value. */
export const SongOrder = z.strictObject({
  name: z.string().regex(JOB_NAME, 'name: lower case letters, digits and "-", 2 to 36 characters'),
  titel: z.string().min(1).max(80).regex(/^[^\r\n\u0000-\u001f\u007f]+$/, 'titel: one line, no control characters'),
  sprache: z.enum(['de', 'en', 'ar'], { message: 'sprache: the language of the lyrics, "de", "en" or "ar"' }),
  text: z.string().min(20).max(4000).regex(/^[^\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]+$/, 'text: no control characters other than line breaks'),
  stil: z.string().min(10).max(600).regex(/^[^\r\n\u0000-\u001f\u007f]+$/, 'stil: one line, no control characters').optional(),
  sekunden: z.number().int().min(45).max(300).optional(),
  /** A finished song to sing on: its file name (.mp3, .wav, .m4a), next to the order file. */
  vorlage: z.string().regex(BEAT_SOURCE_NAME, 'vorlage: a plain file name ending in .mp3, .wav or .m4a, no folder, next to the order file').refine((v) => !v.includes('..'), 'vorlage: no ".." in the file name').optional(),
  /** Does the template still carry a vocal (default yes)? false = it is used as it is. */
  vorlage_hat_gesang: z.boolean().optional(),
}).superRefine((o, ctx) => {
  if (o.vorlage === undefined && o.vorlage_hat_gesang !== undefined) ctx.addIssue({ code: 'custom', path: ['vorlage_hat_gesang'], message: 'vorlage_hat_gesang is only allowed together with vorlage' });
  if (o.vorlage === undefined && o.stil === undefined) ctx.addIssue({ code: 'custom', path: ['stil'], message: 'stil is needed unless a vorlage is given' });
});
export type SongOrder = z.infer<typeof SongOrder>;

export const DEFAULT_SECONDS = 150;

export const mmss = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** How the saved vocal sounds (one place: this is the description sent with every order). */
export const SAVED_VOICE_LOOK = 'The voice: one woman around 30, a warm full mezzo, slightly husky in the quiet lines, clear and strong in the chorus, very emotional, you hear her breathe.';

/** The vocal is sung in the key of the music, never spoken. */
const SINGING = 'The vocal is really sung: a flowing melody through every line, in the key of the music and locked to its chords and groove, with long held notes in the chorus; never spoken, rapped, chanted or shouted.';

/** Voice and music are one record: close and clear, not pasted on top. */
const SOUND = 'SOUND QUALITY: the voice is clear and close but blended with the music, so that voice and music sound like one record; no hiss, no second lead singer, no choir.';

/** The fixed order text, on ONE line (Enter sends in the composer): line breaks of the lyrics become " / ". */
export function orderText(order: SongOrder, voice: string): string {
  const lyrics = order.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' / ');
  const language = LANGUAGES[order.sprache];
  const style = order.stil ? `STYLE: ${order.stil} ` : '';
  const head = order.vorlage
    ? `Create exactly one song on the uploaded beat with Lyria 4. Title: ${order.titel}. `
      + 'Keep the uploaded beat, its tempo, key, arrangement and full length, do not replace it. '
      + `Add a new lead vocal by the attached vocal "${voice}": exactly the ${language.voice}. `
    : `Create exactly one new song of about ${mmss(order.sekunden ?? DEFAULT_SECONDS)} minutes with Lyria 4. Title: ${order.titel}. `
      + `Use the attached vocal "${voice}" as the lead singer: exactly the ${language.voice}. `
      + 'Everything else must be new: a new melody, not a remix of an earlier song. ';
  return `${head}${SAVED_VOICE_LOOK} `
    + `Sing exactly these lyrics in ${language.sing}, do not change, translate or add words. `
    + `${SINGING} ${SOUND} ${style}LYRICS: ${lyrics}`;
}

/** A vocal name as the setting may hold it: it ends up in labels and in the order text. */
export const VOICE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,39}$/u;
