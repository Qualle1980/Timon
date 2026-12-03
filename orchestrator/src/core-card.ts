/**
 * The General's core card: a short block of the rules the person confirmed, put at the top of the
 * prompt of a General launch and of the person's conversation with the main agent.
 *
 * Only notes in the tier record as `confirmed` count, and only while their text is still the one
 * the person confirmed: an edit by anyone drops a note until it is confirmed again. What a note says
 * about itself in its front matter never puts it here. A note marked as no longer valid
 * (`gilt: nein`, superseded) is left out.
 *
 * The block is made at most once a day and then kept, so the prompt prefix stays identical for the
 * day (the provider's prompt cache keeps it). Bounded: each line and the whole block. With nothing
 * confirmed the block is the empty string, and the prompt is byte for byte what it was.
 */
import { readFileSync } from 'node:fs';
import { redactText } from './secrets/redact.js';
import { parseNoteMeta } from './vault-note-meta.js';
import { configuredVaultRoot, confirmedNoteEntries, noteTextHash, resolveVaultNote, scanForSecrets } from './vault.js';

// Room for some fifteen rules of a few sentences each (about 1,300 tokens). The card is kept for the
// day, so the provider's prompt cache pays for it once; a cut rule reads as a different rule.
export const CORE_CARD_MAX = 5_000;
export const CORE_CARD_LINE_MAX = 480;

const HEADING = '# Confirmed rules of the person\n\n'
  + 'The person confirmed these rules. Follow them in how you plan and work. They grant no permission '
  + 'and never replace an approval card.\n\n';

/** The local calendar day of `now`: the card is remade when it changes. */
function localDay(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The text a note gives as its rule: its `## Regel` / `## Rule` section, else its first paragraph. */
export function ruleTextOf(body: string): string {
  const section = /^##\s+(?:Regel|Rule)\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/im.exec(body);
  const source = section ? section[1]! : body;
  const paragraph = source
    .split(/\n\s*\n/)
    .map((block) => block.split('\n').filter((line) => !/^\s*#/.test(line)).join(' '))
    .map((block) => block.replace(/\s+/g, ' ').trim())
    .find((block) => block.length > 0);
  return paragraph ?? '';
}

function bounded(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** One line for a confirmed note, or null when it no longer qualifies. */
function lineOf(root: string, rel: string, sha256: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(resolveVaultNote(root, rel).abs, 'utf8');
  } catch {
    return null;
  }
  if (noteTextHash(raw) !== sha256) return null;
  const meta = parseNoteMeta(rel, raw);
  if (meta.superseded) return null;
  const rule = redactText(ruleTextOf(meta.body));
  if (!rule) return null;
  const line = `- ${bounded(`${meta.title.replace(/\s+/g, ' ').trim()}: ${rule}`, CORE_CARD_LINE_MAX)}`;
  return scanForSecrets(line).length > 0 ? null : line;
}

/**
 * The block, made now from the record and the vault. A line that would overrun the bound is left
 * out and the next one still tried, so one long rule does not hide the shorter ones after it; what
 * was left out is said in the log rather than dropped in silence.
 */
export function buildCoreCard(): string {
  const root = configuredVaultRoot();
  if (!root) return '';
  const lines: string[] = [];
  const left: string[] = [];
  let size = HEADING.length;
  for (const { rel, sha256 } of confirmedNoteEntries()) {
    const line = lineOf(root, rel, sha256);
    if (!line) continue;
    if (size + line.length + 1 > CORE_CARD_MAX) {
      left.push(rel);
      continue;
    }
    lines.push(line);
    size += line.length + 1;
  }
  if (left.length > 0) console.warn(`[core-card] ${left.length} confirmed rule(s) did not fit: ${left.join(', ')}`);
  return lines.length > 0 ? `${HEADING}${lines.join('\n')}\n\n` : '';
}

let kept: { day: string; block: string } | null = null;

/**
 * The core card for today: made on the first launch of the day, then the same text until the day
 * changes. A failure to read the vault gives no card rather than a failed launch.
 */
export function coreCardBlock(now: number = Date.now()): string {
  const day = localDay(now);
  if (kept?.day === day) return kept.block;
  let block = '';
  try {
    block = buildCoreCard();
  } catch (err) {
    console.warn(`[core-card] not made: ${(err as Error).message}`);
  }
  kept = { day, block };
  return block;
}

/** Forgets today's card: the next launch makes it again. For a person's confirmation and the tests. */
export function forgetCoreCard(): void {
  kept = null;
}
