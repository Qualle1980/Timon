/**
 * Whether a command an agent proposes is denied by the Claude settings of the
 * folder it runs in. A `deny` entry there wins over every approval: a card
 * that offers "Allow" for such a command promises something the agent can
 * never do (live test 2026-12-06, C14/G2: the General was allowed
 * `gh pr merge`, and `Bash(gh pr merge*)` in its `.claude/settings.json`
 * refused it every time). Only the project settings of the working folder are
 * read: they are where a mission's own rules live.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The shell tools a proposed command would run through. */
const SHELL_TOOLS = ['Bash', 'PowerShell'] as const;

/** The settings files of a working folder, in the order the CLI layers them. */
const SETTINGS_FILES = [join('.claude', 'settings.json'), join('.claude', 'settings.local.json')] as const;

export type DenyMatch = {
  /** The entry as written, e.g. `Bash(gh pr merge*)`. */
  readonly rule: string;
  /** The file it was read from, relative to the working folder. */
  readonly file: string;
};

export type SettingsSource = { readonly file: string; readonly text: string };

/**
 * The parts the CLI checks one by one: a rule on the first command of
 * `a && b` must not be dodged by the second, and the other way round.
 * Quotes are not parsed: a split too many only finds more to check.
 */
export function commandParts(command: string): string[] {
  return command.split(/&&|\|\||;|\|/).map((p) => p.trim()).filter((p) => p !== '');
}

/** Whether one `deny` entry covers one command part. */
export function ruleCovers(rule: string, part: string): boolean {
  const m = /^\s*([A-Za-z]+)\s*(?:\((.*)\))?\s*$/s.exec(rule);
  if (!m || !(SHELL_TOOLS as readonly string[]).includes(m[1]!)) return false;
  const pattern = m[2]?.trim();
  if (pattern === undefined || pattern === '' || pattern === '*') return true;
  // `npm run test:*`: the older prefix form.
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2);
    return part === prefix || part.startsWith(`${prefix} `);
  }
  if (!pattern.includes('*')) return part === pattern;
  const regex = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
  return regex.test(part);
}

function denyList(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { permissions?: { deny?: unknown } };
    const deny = parsed?.permissions?.deny;
    return Array.isArray(deny) ? deny.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    // A broken file denies nothing here: the CLI says so itself when it starts.
    return [];
  }
}

/** The first `deny` entry of `sources` that covers a part of `command`; null when none does. */
export function deniedBy(command: string, sources: readonly SettingsSource[]): DenyMatch | null {
  const parts = commandParts(command);
  for (const source of sources) {
    for (const rule of denyList(source.text)) {
      if (parts.some((part) => ruleCovers(rule, part))) return { rule, file: source.file };
    }
  }
  return null;
}

/** The settings files of `folder` that exist; none for an unknown folder. */
export function readFolderSettings(folder: string | null): SettingsSource[] {
  if (!folder) return [];
  const out: SettingsSource[] = [];
  for (const file of SETTINGS_FILES) {
    try {
      out.push({ file, text: readFileSync(join(folder, file), 'utf8') });
    } catch {
      // Absent or unreadable: nothing denied from there.
    }
  }
  return out;
}

/** What the agent and the owner read about a command its own settings deny. */
export function deniedNote(match: DenyMatch): string {
  return `Your settings deny this command (\`${match.rule}\` in ${match.file}), and a deny wins over any approval: `
    + 'you cannot run it yourself, even if the user agrees. The card offers the user to run it in their own terminal only.';
}
