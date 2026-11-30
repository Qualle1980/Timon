import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * How the librarian's vault is laid out on disk. The doc prompts were written
 * for one layout only (a repo with `vault/CLAUDE.md` and `vault/wiki/`). A
 * plain Obsidian vault as the cwd has neither: the librarian then found no
 * rules to read and was told to write a `vault/wiki/...` tree that no note
 * links to.
 */
export interface VaultLayout {
  /** Path prefix from the cwd to the vault root: 'vault/' or ''. */
  prefix: string;
  /** The rules/index file to read first (cwd-relative), null when the vault has none. */
  rules: string | null;
  /** The vault has the `wiki/projects` + `wiki/topics` structure. */
  wiki: boolean;
}

/** The layout the prompts were written for, kept when the cwd is unknown. */
const REPO_LAYOUT: VaultLayout = { prefix: 'vault/', rules: 'vault/CLAUDE.md', wiki: true };
const RULE_FILES = ['CLAUDE.md', 'AGENTS.md', '_Start.md', '00-Index.md', 'README.md'];

function isDir(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export function vaultLayout(cwd: string | null | undefined): VaultLayout {
  if (!cwd || !isDir(cwd)) return REPO_LAYOUT;
  const prefix = isDir(join(cwd, 'vault')) ? 'vault/' : '';
  const root = join(cwd, prefix);
  const rule = RULE_FILES.find((name) => existsSync(join(root, name)));
  return { prefix, rules: rule ? prefix + rule : null, wiki: isDir(join(root, 'wiki')) };
}

/** Step "read the rules" of a doc prompt. */
export function readRulesStep(layout: VaultLayout): string {
  const step = layout.rules
    ? `Read \`${layout.rules}\` (vault rules: front matter, cross-linking, language).`
    : `This vault has no rules file: look at a few existing notes and follow their front matter, language and linking.`;
  // A librarian seeded earlier still carries the old `vault/CLAUDE.md` system prompt.
  return layout.rules === REPO_LAYOUT.rules ? step : `${step} The paths in this task describe this vault and override any \`vault/\` path in your system prompt.`;
}

/** Where a doc prompt may write, one line per bullet. */
export function writeTargets(layout: VaultLayout, projectSlug: string | null): string[] {
  const p = layout.prefix;
  if (!layout.wiki) {
    return [
      `   - Write into the vault's EXISTING folders (cwd-relative${p ? `, prefixed with \`${p}\`` : ''}); pick the folder whose notes match the lesson.`,
      `   - Never create \`vault/\` or \`wiki/\` trees: this vault does not use them.`,
    ];
  }
  return [
    projectSlug
      ? `   - Project-specific lessons → \`${p}wiki/projects/${projectSlug}/\` (update \`_index.md\` or create a dedicated note).`
      : `   - No project slug — write only if the lesson is clearly cross-cutting (\`${p}wiki/topics/\`).`,
    `   - Cross-cutting lessons → \`${p}wiki/topics/<topic>.md\` + a link from the project note where relevant.`,
  ];
}

/** The format rule naming the rules file. */
export function formatRule(layout: VaultLayout): string {
  return layout.rules
    ? `- Follow the ${layout.rules} format (front matter, language, topic-first, \`[[name]]\` cross-linking).`
    : `- Follow the format of the existing notes (front matter, language, \`[[name]]\` cross-linking).`;
}
