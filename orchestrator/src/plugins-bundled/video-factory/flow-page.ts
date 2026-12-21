/**
 * Everything the song driver knows about the page of Google Flow Music (https://www.flowmusic.app), in one place.
 *
 * The labels and selectors below were read by hand on 2026-12-19 and cannot be checked from here: when the page
 * changes, this table is the only thing to fix. Page text is foreign data: it is only ever compared with this table,
 * never passed on. The scripts run in the page through `evaluate`; each one is a constant function and its arguments
 * go in as JSON, nothing is concatenated into the code.
 */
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
} as const;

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
  /** What the composer holds, compared in the page: { has, match, empty, chip }. The text itself never leaves the page. */
  composer: String.raw`(sel, chips, expected) => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const el = document.querySelector(sel);
    if (!el) return { has: false, match: false, empty: true, chip: false };
    const text = norm('value' in el ? el.value : el.innerText);
    const labels = Array.from(document.querySelectorAll('button[aria-label]')).map((b) => (b.getAttribute('aria-label') || '').trim().toLowerCase());
    return { has: true, match: text === norm(expected), empty: text === '', chip: chips.every((c) => labels.includes(c.toLowerCase())) };
  }`,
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

/** The file `lied-auftrag.json`: exactly these keys. Messages never repeat a value. */
export const SongOrder = z.strictObject({
  name: z.string().regex(JOB_NAME, 'name: lower case letters, digits and "-", 2 to 36 characters'),
  titel: z.string().min(1).max(80).regex(/^[^\r\n\u0000-\u001f\u007f]+$/, 'titel: one line, no control characters'),
  sprache: z.enum(['de', 'en', 'ar'], { message: 'sprache: the language of the lyrics, "de", "en" or "ar"' }),
  text: z.string().min(20).max(4000).regex(/^[^\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]+$/, 'text: no control characters other than line breaks'),
  stil: z.string().min(10).max(600).regex(/^[^\r\n\u0000-\u001f\u007f]+$/, 'stil: one line, no control characters'),
  sekunden: z.number().int().min(45).max(300).optional(),
});
export type SongOrder = z.infer<typeof SongOrder>;

export const DEFAULT_SECONDS = 150;

export const mmss = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** The fixed order text, on ONE line (Enter sends in the composer): line breaks of the lyrics become " / ". */
export function orderText(order: SongOrder, voice: string): string {
  const lyrics = order.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' / ');
  const language = LANGUAGES[order.sprache];
  return `Create exactly one new song of about ${mmss(order.sekunden ?? DEFAULT_SECONDS)} minutes with Lyria 4. Title: ${order.titel}. `
    + `Use the attached vocal "${voice}" as the lead singer: exactly the ${language.voice}. `
    + 'Everything else must be new: a new melody, not a remix of an earlier song. '
    + `Sing exactly these lyrics in ${language.sing}, do not change, translate or add words. `
    + 'SOUND QUALITY: voice very close to the microphone, dry, clean, always in front of the music, no hiss, no second singer, no choir. '
    + `STYLE: ${order.stil} LYRICS: ${lyrics}`;
}

/** A vocal name as the setting may hold it: it ends up in labels and in the order text. */
export const VOICE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,39}$/u;
