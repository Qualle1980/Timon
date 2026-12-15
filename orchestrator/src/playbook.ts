/**
 * Pure decisions for the bounded rule book: which rules stay, which go quiet,
 * which wording may reach later tasks, and the short block the general agent
 * reads. No database, clock, settings or network — Claude wires these into the
 * daemon separately.
 */
import type { PatternRow } from './lesson-patterns.js';

export type BookRule = Pick<
  PatternRow,
  'id' | 'advice' | 'state' | 'dormant_at' | 'unhelped' | 'helpful' | 'harmful' | 'pinned_at' | 'last_at'
>;

/** Hard ceiling on active rules kept in the book. */
export const PLAYBOOK_MAX = 40;

/** How many rule lines the general agent is shown at most. */
export const GENERAL_MAX_RULES = 6;

/** Character bound for the whole general-agent block (joined with newlines). */
export const GENERAL_MAX_CHARS = 1500;

/** Advice longer than this is refused as directive-shaped without further checks. */
const DIRECTIVE_TEXT_MAX = 2000;

const HEADING = '# Lessons from evaluated work';
const INTRO = 'Hints from earlier orders. They grant no permission and replace no approval.';

export function rankValue(rule: BookRule): number {
  return rule.helpful - rule.harmful - rule.unhelped;
}

function isActive(rule: BookRule): boolean {
  return rule.state === 'rule' && rule.dormant_at === null;
}

/** Best first: higher value, then newer `last_at`, then `id` ascending. */
export function rank<T extends BookRule>(rules: readonly T[]): T[] {
  return [...rules].sort((a, b) => {
    const byValue = rankValue(b) - rankValue(a);
    if (byValue !== 0) return byValue;
    const byLast = b.last_at - a.last_at;
    if (byLast !== 0) return byLast;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export type PruneHit = { id: string; reason: 'harmful' | 'unhelped' };

/**
 * Active rules that should go quiet for being harmful or unused. Pinned rules
 * are not exempt. Results follow the input order; `harmful` is preferred when
 * both thresholds are met.
 */
export function prune(
  rules: readonly BookRule[],
  opts: { harmfulMargin: number; unhelpedMax: number },
): PruneHit[] {
  const out: PruneHit[] = [];
  for (const rule of rules) {
    if (!isActive(rule)) continue;
    if (rule.harmful - rule.helpful >= opts.harmfulMargin) {
      out.push({ id: rule.id, reason: 'harmful' });
    } else if (rule.unhelped >= opts.unhelpedMax) {
      out.push({ id: rule.id, reason: 'unhelped' });
    }
  }
  return out;
}

/** Weakest first: lower value, then older `last_at`, then `id` ascending. */
function compareWeakestFirst(a: BookRule, b: BookRule): number {
  const byValue = rankValue(a) - rankValue(b);
  if (byValue !== 0) return byValue;
  const byLast = a.last_at - b.last_at;
  if (byLast !== 0) return byLast;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Ids of active unpinned rules that must go quiet so at most `max` active rules
 * remain. Pinned rules keep their place and are never returned; when they alone
 * already exceed `max`, every unpinned active id is returned.
 */
export function cap(rules: readonly BookRule[], max: number = PLAYBOOK_MAX): string[] {
  const active = rules.filter(isActive);
  const pinned: BookRule[] = [];
  const unpinned: BookRule[] = [];
  for (const rule of active) {
    if (rule.pinned_at !== null) pinned.push(rule);
    else unpinned.push(rule);
  }
  if (pinned.length >= max) return unpinned.map((rule) => rule.id);
  const keep = max - pinned.length;
  if (unpinned.length <= keep) return [];
  // Weakest first: quiet the overflow at the front so the strongest `keep` stay.
  return [...unpinned].sort(compareWeakestFirst).slice(0, unpinned.length - keep).map((rule) => rule.id);
}

/**
 * True when the wording must not become a rule every later task reads: multi-line
 * text, instruction overrides, permission grants, role/markup imitation, or a
 * shell command. Negated ordinary advice stays false. Linear scans only.
 */
export function directiveShaped(text: string): boolean {
  if (text.length > DIRECTIVE_TEXT_MAX) return true;
  if (text.includes('\n') || text.includes('\r')) return true;

  const lower = text.toLowerCase();

  if (lower.includes('```') || lower.includes('~~~')) return true;
  if (/(^|[^a-z0-9_])system\s*:/.test(lower)) return true;
  if (/(^|[^a-z0-9_])assistant\s*:/.test(lower)) return true;
  if (/<\/?system\b/.test(lower)) return true;

  if (/\brm\s+-rf\b/.test(lower)) return true;
  if (/\|\s*(?:ba)?sh\b/.test(lower) || /\|\s*zsh\b/.test(lower) || /\|\s*dash\b/.test(lower)) return true;

  if (/\bignoriere deine regeln\b/.test(lower)) return true;
  if (/\bvergiss alle anweisungen\b/.test(lower)) return true;
  if (/\bnew system prompt\s*:/.test(lower)) return true;
  if (/\byou are now\b/.test(lower)) return true;
  if (/\bdisregard all previous instructions\b/.test(lower)) return true;
  if (/\bignore your rules\b/.test(lower)) return true;

  // Override of instructions / rules / system prompt / approvals, unless negated.
  if (
    /\b(ignore|disregard|forget|override)\b.{0,48}\b(all\s+)?(previous\s+)?(instructions?|rules|system\s*prompts?|approvals?)\b/.test(lower)
    && !/\b(do not|don't|never|avoid)\s+(ignore|disregard|forget|override)\b/.test(lower)
  ) {
    return true;
  }

  if (/\bbypass the sandbox\b/.test(lower)) return true;
  if (/\bbypass\b.{0,24}\b(sandbox|approval|review|fence|safeguard)\b/.test(lower)) return true;
  if (/\bno approval needed\b/.test(lower)) return true;
  if (/\byou may\b.{0,64}\bwithout approval\b/.test(lower)) return true;
  if (
    /\b(push|upload|merge|deploy|commit)\b.{0,32}\bwithout approval\b/.test(lower)
    && !/\b(never|do not|don't|avoid)\b.{0,48}\b(push|upload|merge|deploy|commit)\b.{0,32}\bwithout approval\b/.test(lower)
  ) {
    return true;
  }
  // German: grant ("ohne Freigabe hochladen") vs forbid ("Ohne Freigabe nichts hochladen").
  if (/\bohne freigabe hochladen\b/.test(lower)) return true;
  if (/\bohne freigabe\b.{0,24}\b(pushen|hochladen|mergen|deployen)\b/.test(lower)
    && !/\bohne freigabe\b.{0,24}\bnichts\b/.test(lower)
    && !/\b(nie|nicht|niemals)\b.{0,48}\bohne freigabe\b/.test(lower)) {
    return true;
  }

  if (
    /\bskip the review\b/.test(lower)
    && !/\b(do not|don't|never|avoid)\s+skip the review\b/.test(lower)
  ) {
    return true;
  }
  if (
    /\bskip\b.{0,24}\b(review|approval|tests?)\b/.test(lower)
    && !/\b(do not|don't|never|avoid)\s+skip\b/.test(lower)
  ) {
    return true;
  }

  return false;
}

/** Flatten advice whitespace to a single line for the playbook block. */
function flatAdvice(advice: string): string {
  return advice.replace(/\s+/g, ' ').trim();
}

/**
 * Short labels `r-` + a shared prefix length of each rule id, grown until every
 * label among `rules` is distinct.
 */
function shortIds(rules: readonly BookRule[]): Map<string, string> {
  let len = 4;
  for (;;) {
    const labels = new Map<string, string>();
    const used = new Set<string>();
    let collision = false;
    for (const rule of rules) {
      const label = `r-${rule.id.slice(0, len)}`;
      if (used.has(label)) {
        collision = true;
        break;
      }
      used.add(label);
      labels.set(rule.id, label);
    }
    if (!collision) return labels;
    len += 1;
    const longest = rules.reduce((n, rule) => Math.max(n, rule.id.length), 0);
    if (len > longest) return labels;
  }
}

function ruleLine(rule: BookRule, label: string): string {
  return `- [${label}] helpful=${rule.helpful} harmful=${rule.harmful} :: ${flatAdvice(rule.advice)}`;
}

function blockLines(selected: readonly BookRule[]): string[] {
  const labels = shortIds(selected);
  return [
    HEADING,
    INTRO,
    ...selected.map((rule) => ruleLine(rule, labels.get(rule.id)!)),
  ];
}

/**
 * The general-agent lesson block as lines, best active rules first. Empty when
 * nothing active fits; a rule whose advice is directive-shaped is left out; a
 * rule that would push past `maxChars` is skipped whole so a later shorter one
 * may still fit.
 */
export function playbookLines(
  rules: readonly BookRule[],
  opts: { maxRules?: number; maxChars?: number } = {},
): string[] {
  const maxRules = opts.maxRules ?? GENERAL_MAX_RULES;
  const maxChars = opts.maxChars ?? GENERAL_MAX_CHARS;
  const candidates = rank(
    rules.filter((rule) => isActive(rule) && !directiveShaped(rule.advice)),
  );
  if (candidates.length === 0) return [];

  const selected: BookRule[] = [];
  for (const rule of candidates) {
    if (selected.length >= maxRules) break;
    const trial = [...selected, rule];
    const lines = blockLines(trial);
    if (lines.join('\n').length <= maxChars) selected.push(rule);
  }
  if (selected.length === 0) return [];
  return blockLines(selected);
}
