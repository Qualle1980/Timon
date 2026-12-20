/**
 * Reading an advert's text without a model: plain text from markup, search terms, language, and how much of
 * the job is remote. Every answer that the text does not clearly give is "unknown".
 */
import type { Remote } from './types.js';

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', auml: '\u00e4', ouml: '\u00f6', uuml: '\u00fc', Auml: '\u00c4', Ouml: '\u00d6', Uuml: '\u00dc',
  szlig: '\u00df', ndash: '-', mdash: '-', hellip: '...', bull: '-', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', bdquo: '"', euro: '\u20ac',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
    }
    return ENTITIES[name] ?? whole;
  });
}

/** Bounded; without control, zero-width and direction characters, and without runs of spaces. */
export function cleanLine(text: string, max: number, keepLines = false): string {
  // eslint-disable-next-line no-control-regex
  const bare = text.replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ');
  return (keepLines ? bare.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n') : bare.replace(/\s+/g, ' ')).trim().slice(0, max);
}

/** One advert's markup as plain text; some sources escape their markup a second time. */
export function plainText(markup: string, max = 20_000): string {
  const html = !/<[a-z/]/i.test(markup) && /&lt;[a-z/]/i.test(markup) ? decodeEntities(markup) : markup;
  const text = html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(?:br|\/p|\/li|\/h[1-6]|\/div|\/tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return cleanLine(decodeEntities(text), max, true);
}

/** Lower case words separated by one space: "KI-Agenten (m/w/d)" reads "ki agenten m w d". */
export function words(text: string): string {
  return text.toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}+#]+/gu, ' ').trim();
}

/** A longer word also matches its endings ("Agent" finds "Agenten"); a short one ("ai") only itself. */
function wordMatches(word: string, token: string): boolean {
  return token.length >= 4 ? word.startsWith(token) : word === token;
}

/** Whether every word of `term` stands in the title, in any order. */
export function titleHas(title: string, term: string): boolean {
  const tokens = words(term).split(' ').filter(Boolean);
  const all = words(title).split(' ');
  return tokens.length > 0 && tokens.every((token) => all.some((word) => wordMatches(word, token)));
}

/** Whether the words of `term` stand next to each other in `text`, in that order. */
export function textHas(text: string, term: string): boolean {
  const tokens = words(term).split(' ').filter(Boolean);
  if (tokens.length === 0) return false;
  const all = words(text).split(' ');
  for (let i = 0; i + tokens.length <= all.length; i += 1) {
    if (tokens.every((token, k) => wordMatches(all[i + k]!, token))) return true;
  }
  return false;
}

const DE = new Set(['und', 'der', 'die', 'das', 'mit', 'f\u00fcr', 'wir', 'du', 'sie', 'ist', 'eine', 'von', 'dich', 'zu', 'im', 'bei', 'oder', 'unser', 'deine', 'ihre']);
const EN = new Set(['and', 'the', 'with', 'for', 'we', 'you', 'is', 'of', 'to', 'our', 'your', 'are', 'or', 'this', 'that', 'will', 'as', 'be', 'on', 'have']);

/** The language an advert is written in, by its small words; null when it is not clear. */
export function languageOf(text: string): 'de' | 'en' | null {
  let de = 0;
  let en = 0;
  for (const word of words(text.slice(0, 6000)).split(' ')) {
    if (DE.has(word)) de += 1;
    if (EN.has(word)) en += 1;
  }
  if (de + en < 8) return null;
  if (de >= en * 2) return 'de';
  if (en >= de * 2) return 'en';
  return null;
}

const HOME = String.raw`(?:home[ -]?office|remote|mobile[sn]? arbeiten|mobil\b|from home|telearbeit|telework)`;
const PLACE = String.raw`(?:${HOME}|vor ort|im b\u00fcro|im office|on[ -]?site|in (?:the|our) office|in[ -]office)`;
/** One to four days: "30 Tage Urlaub und Homeoffice" and "5-Tage-Woche" say nothing about remote work. */
const FEW_DAYS = String.raw`(?<![\d.,])(?:[1-4]|ein(?:en|em)?|zwei|drei|vier|one|two|three|four)(?:\s*(?:-|\u2013|bis|to|oder|or)\s*(?:[1-5]|zwei|drei|vier|two|three|four))?(?:\s*x)?[\s-]*(?:tage?n?|days?)\b`;
const GAP = String.raw`(?:(?!urlaub|vacation|holiday|leave)[^.!?\n]){0,50}`;

// "Hybrid" alone is no sign: an AI advert also speaks of hybrid search and hybrid cloud.
const PARTIAL = [
  /\bhybrid\w*[\s-]+(?:arbeit|work|office|home|remote|vor ort|on[ -]?site|role|position|setup)/i,
  /\b(?:remote|home ?office)\s*(?:\/|\||,|or|oder|und|and)\s*hybrid/i,
  /\bhybrid\w*\s*(?:\/|\||,|\(|or|oder|und|and)\s*(?:remote|home ?office|on[ -]?site|vor ort)/i,
  new RegExp(`${FEW_DAYS}${GAP}${PLACE}`, 'i'),
  new RegExp(`${PLACE}${GAP}${FEW_DAYS}`, 'i'),
  new RegExp(String.raw`(?:teilweise|anteilig|partly|partially|gelegentlich\w*|occasional\w*)[\s-]+(?:im |von |in )?${HOME}`, 'i'),
  new RegExp(String.raw`(?<!\d)[1-9]\d\s?%\s*(?:\w+\s+)?${HOME}`, 'i'),
];
const FULL = [
  new RegExp(String.raw`100\s?%(?:ig\w*)?\s*(?:im |von |aus dem |in )?${HOME}`, 'i'),
  new RegExp(String.raw`${HOME}\s*(?:zu|:|\(|-)?\s*100\s?%`, 'i'),
  new RegExp(String.raw`(?:\bfully|\bfull|\bkomplett|\bvollst\u00e4ndig\w*|\brein|\bausschlie\u00dflich|\bentirely|\bcompletely|\bvoll)[\s-]+(?:im |von |aus dem )?${HOME}`, 'i'),
  /\bremote[ -]only\b|\bwork from anywhere\b|\b(?:bundesweit|deutschlandweit|europaweit|weltweit)\W{1,3}(?:remote|home ?office)\b|\bremote\W{1,3}(?:bundesweit|deutschlandweit|europaweit|weltweit)\b/i,
];
/** "Not 100 % remote", "keine reine Remote-Stelle": the words for full remote mean the opposite there. */
const NEGATED = new RegExp(String.raw`\b(?:kein\w*|nicht|not?|isn't|never)\b[^.!?\n]{0,25}${HOME}`, 'i');

/**
 * How much of the job is remote, from title and text. `allRemote`: the board lists remote jobs only, so silence
 * means full. Signs for both (often "fully remote or hybrid in Berlin") and a negation are left as unknown.
 */
export function remoteOf(title: string, text: string, allRemote = false): Remote {
  const all = `${title}\n${text}`;
  const partial = /\bhybrid/i.test(title) || PARTIAL.some((re) => re.test(all));
  const full = allRemote || FULL.some((re) => re.test(all)) || /\(\s*remote\s*\)|[-\u2013|,]\s*remote\s*$/i.test(title);
  if (NEGATED.test(all)) return partial ? 'partial' : 'unknown';
  if (full && partial) return 'unknown';
  if (full) return 'full';
  return partial ? 'partial' : 'unknown';
}

/** Whether the advert speaks of working from home at all. */
export function mentionsRemote(title: string, text: string): boolean {
  return new RegExp(HOME, 'i').test(`${title}\n${text}`);
}

const LEGAL = /\b(?:gmbh|mbh|ag|se|kg|kgaa|ohg|ug|co|inc|llc|ltd|limited|corp|corporation|plc|bv|sarl|deutschland|germany)\b/g;
const GENDER = /\([^)]{0,30}\b(?:m|w|f|d|x|div|gn|all genders?)\b[^)]{0,20}\)|\b[mwf]\s*[/|]\s*[mwfdx](?:\s*[/|]\s*[dx])?\b/gi;

/** Firm and title without legal forms and gender notes: the same job on two boards has the same key. */
export function duplicateKey(company: string, title: string): string {
  const firm = words(company).replace(LEGAL, ' ').replace(/\s+/g, '');
  const job = words(title.replace(GENDER, ' '));
  return firm && job ? `${firm}|${job}` : '';
}
