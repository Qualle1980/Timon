/**
 * Person-only action classifier (TIMON PR B part 1).
 *
 * Pure: no I/O, no imports outside node built-ins (none needed).
 * Says whether a tool use may only be approved by a PERSON — never a remembered
 * "always" rule, never auto mode. Callers are wired in later; this module only classifies.
 *
 * Bias: a false positive costs one extra approval card; a false negative lets an
 * agent delete or publish without a person. When a pattern is ambiguous, classify
 * as person-only and document why in a comment at the match site.
 */

export type PersonOnlyReason =
  | 'deploy'
  | 'delete'
  | 'git-publish'
  | 'package-publish'
  | 'git-destroy'
  | 'acl'
  | 'mail-send'
  | 'purge'
  | 'trigger-enable';

export const PERSON_ONLY_REASONS: readonly PersonOnlyReason[] = [
  'deploy',
  'delete',
  'git-publish',
  'package-publish',
  'git-destroy',
  'acl',
  'mail-send',
  'purge',
  'trigger-enable',
] as const;

/** null when the tool use is not person-only. */
export function personOnlyReason(toolName: string, input: unknown): PersonOnlyReason | null {
  if (toolName === 'deploy_rebuild') return 'deploy';

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = commandFromInput(input);
    if (command === null) return null;
    return shellPersonOnlyReason(command);
  }

  return namedToolPersonOnlyReason(toolName, input);
}

// ---------------------------------------------------------------------------
// Shell tools (Bash / PowerShell)
// ---------------------------------------------------------------------------

function commandFromInput(input: unknown): string | null {
  if (input === null || typeof input !== 'object') return null;
  const command = (input as { command?: unknown }).command;
  return typeof command === 'string' ? command : null;
}

/**
 * Walk the command left-to-right. First matching segment wins so that
 * `echo hi; rm foo; git push` yields 'delete', not 'git-publish'.
 */
function shellPersonOnlyReason(command: string): PersonOnlyReason | null {
  for (const segment of expandSegments(command)) {
    const reason = classifyShellSegment(segment);
    if (reason !== null) return reason;
  }
  return null;
}

/**
 * Split on shell/cmd separators, then unwrap nested `cmd /c`, `powershell -Command`,
 * `pwsh -c`, `bash -c`, `sh -c` so the inner command is inspected in order.
 *
 * Single `&` is included because cmd.exe uses it as a statement separator
 * (`echo hi & del foo`); without it the delete would be a false negative.
 */
function expandSegments(command: string): string[] {
  const out: string[] = [];
  for (const raw of splitSegments(command)) {
    const unwrapped = unwrapNestedCommand(raw);
    if (unwrapped !== null) {
      out.push(...expandSegments(unwrapped));
    } else {
      out.push(raw);
    }
  }
  return out;
}

/** Split on `;`, newlines, `&&`, `||`, `|`, and lone `&` (not part of `&&`). */
function splitSegments(command: string): string[] {
  const parts = command.split(/\n+|&&|\|\||;|&(?!&)|\|/);
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/**
 * If the segment is a known outer shell wrapper, return the inner command text.
 * Path prefixes and `.exe` on the wrapper are ignored (`C:\...\cmd.exe /c ...`).
 */
function unwrapNestedCommand(segment: string): string | null {
  const trimmed = stripLeadingNoise(segment);
  const tokens = tokenize(trimmed);
  if (tokens.length < 2) return null;

  const wrap = commandWord(tokens[0] ?? '');
  const rest = tokens.slice(1);

  // cmd /c ...  |  cmd.exe /c ...
  if (wrap === 'cmd') {
    const cIdx = rest.findIndex((t) => {
      const l = t.toLowerCase();
      return l === '/c' || l === '/k';
    });
    if (cIdx >= 0 && cIdx + 1 < rest.length) {
      return stripOuterQuotes(rest.slice(cIdx + 1).join(' '));
    }
    return null;
  }

  // powershell[.exe] -Command ...  |  -c ...
  if (wrap === 'powershell') {
    return unwrapFlagArg(rest, ['-command', '-c']);
  }

  // pwsh -c ...  |  -Command ...
  if (wrap === 'pwsh') {
    return unwrapFlagArg(rest, ['-c', '-command']);
  }

  // bash -c '...'  |  sh -c "..."
  if (wrap === 'bash' || wrap === 'sh') {
    return unwrapFlagArg(rest, ['-c']);
  }

  return null;
}

function unwrapFlagArg(rest: string[], flags: string[]): string | null {
  for (let i = 0; i < rest.length; i++) {
    const t = (rest[i] ?? '').toLowerCase();
    if (flags.includes(t) && i + 1 < rest.length) {
      return stripOuterQuotes(rest.slice(i + 1).join(' '));
    }
  }
  return null;
}

function classifyShellSegment(segment: string): PersonOnlyReason | null {
  const trimmed = stripLeadingNoise(segment);
  const tokens = tokenize(trimmed);
  if (tokens.length === 0) return null;

  const word = commandWord(tokens[0] ?? '');
  // Keep original case for flags like -D (force delete) vs -d (merged-only).
  const lowerTokens = tokens.map((t) => t.toLowerCase());

  // --- delete (simple commands + git rm/clean + find -delete) ---
  if (DELETE_WORDS.has(word)) return 'delete';
  if (word === 'git' && (lowerTokens[1] === 'rm' || lowerTokens[1] === 'clean')) return 'delete';
  // find ... -delete is destructive even when -delete is not the first token.
  if (word === 'find' && lowerTokens.includes('-delete')) return 'delete';

  // --- git-publish (before git-destroy so `git push --force` stays publish) ---
  if (word === 'git' && lowerTokens[1] === 'push') return 'git-publish';
  if (word === 'git' && lowerTokens[1] === 'merge') {
    // Explicitly safe: aborting a merge does not publish.
    if (lowerTokens.includes('--abort')) return null;
    return 'git-publish';
  }
  if (word === 'gh' && lowerTokens[1] === 'pr' && lowerTokens[2] === 'merge') return 'git-publish';
  if (word === 'gh' && lowerTokens[1] === 'release' && lowerTokens[2] === 'create') {
    return 'git-publish';
  }

  // --- package-publish (a package registry is as public as a pushed branch) ---
  if (isPackagePublish(word, lowerTokens)) return 'package-publish';

  // --- git-destroy ---
  if (word === 'git' && lowerTokens[1] === 'reset' && lowerTokens.includes('--hard')) {
    return 'git-destroy';
  }
  if (word === 'git' && lowerTokens[1] === 'branch' && isForceBranchDelete(tokens)) {
    return 'git-destroy';
  }
  if (word === 'git' && lowerTokens[1] === 'checkout' && isDestructiveCheckout(lowerTokens)) {
    return 'git-destroy';
  }
  if (word === 'git' && lowerTokens[1] === 'restore') {
    // `git restore --staged` only unstages; working-tree restore discards edits.
    if (!lowerTokens.includes('--staged')) return 'git-destroy';
    return null;
  }
  if (word === 'git' && lowerTokens[1] === 'stash') {
    if (lowerTokens[2] === 'drop' || lowerTokens[2] === 'clear') return 'git-destroy';
  }
  if (word === 'git' && lowerTokens[1] === 'tag') {
    if (lowerTokens.includes('-d') || lowerTokens.includes('--delete')) return 'git-destroy';
  }

  // --- acl ---
  if (ACL_WORDS.has(word)) return 'acl';
  if (word === 'net' && (lowerTokens[1] === 'user' || lowerTokens[1] === 'localgroup')) {
    return 'acl';
  }

  // --- mail-send ---
  if (word === 'send-mailmessage') return 'mail-send';

  return null;
}

/**
 * Uploads to a public package registry: npm, pnpm, yarn, bun, cargo, poetry,
 * twine, gem, nuget and dotnet nuget. A dry-run flag still counts: it is easy
 * to drop in a retry, and one extra card is the cheaper mistake.
 * `npm.cmd` is how npm is often called on Windows, so the shim suffix is ignored.
 */
function isPackagePublish(rawWord: string, lowerTokens: string[]): boolean {
  const word = rawWord.replace(/\.(cmd|bat|ps1)$/, '');
  const sub = lowerTokens[1];
  if (word === 'npm' || word === 'pnpm' || word === 'bun' || word === 'cargo' || word === 'poetry') {
    return sub === 'publish';
  }
  if (word === 'yarn') {
    // Yarn 1: `yarn publish`; Yarn 2 and later: `yarn npm publish`.
    return sub === 'publish' || (sub === 'npm' && lowerTokens[2] === 'publish');
  }
  if (word === 'twine') return sub === 'upload';
  if (word === 'gem' || word === 'nuget') return sub === 'push';
  if (word === 'dotnet') return sub === 'nuget' && lowerTokens[2] === 'push';
  return false;
}

const DELETE_WORDS: ReadonlySet<string> = new Set([
  'rm',
  'rmdir',
  'rd',
  'del',
  'erase',
  'unlink',
  'shred',
  'remove-item',
  'ri',
]);

const ACL_WORDS: ReadonlySet<string> = new Set([
  'icacls',
  'cacls',
  'takeown',
  'set-acl',
  'chmod',
  'chown',
]);

/**
 * `git branch -D`, `-d -f`, `--delete --force`, and combined `-df` / `-fd`.
 * Plain `git branch -d` (merged-only) is omitted from the brief; leave it null.
 * Case matters for `-D` vs `-d`, so this inspects the original tokens.
 */
function isForceBranchDelete(tokens: string[]): boolean {
  const args = tokens.slice(2);
  if (args.some((a) => a === '-D')) return true;
  const lower = args.map((a) => a.toLowerCase());
  if (lower.includes('-d') && lower.includes('-f')) return true;
  if (lower.includes('--delete') && lower.includes('--force')) return true;
  for (const a of args) {
    // Combined short flags: -df, -fd, -Df, etc. — force-delete a branch.
    if (
      /^-[A-Za-z]*[Dd][A-Za-z]*[Ff][A-Za-z]*$/.test(a) ||
      /^-[A-Za-z]*[Ff][A-Za-z]*[Dd][A-Za-z]*$/.test(a)
    ) {
      return true;
    }
  }
  return false;
}

function isDestructiveCheckout(lowerTokens: string[]): boolean {
  // Only the path-discard forms listed in the brief; switching branches stays null.
  if (lowerTokens[2] === '.') return true;
  if (lowerTokens[2] === '--' && lowerTokens.length >= 4) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Named / MCP tools
// ---------------------------------------------------------------------------

function namedToolPersonOnlyReason(toolName: string, input: unknown): PersonOnlyReason | null {
  const name = toolLeafName(toolName);

  // mail-send: (send|reply|forward) AND (mail|email|message)
  if (
    (name.includes('send') || name.includes('reply') || name.includes('forward')) &&
    (name.includes('mail') || name.includes('email') || name.includes('message'))
  ) {
    return 'mail-send';
  }

  // purge: contains purge, or is/ends with delete_mission / remove_mission
  if (
    name.includes('purge') ||
    name === 'delete_mission' ||
    name.endsWith('delete_mission') ||
    name === 'remove_mission' ||
    name.endsWith('remove_mission')
  ) {
    return 'purge';
  }

  // trigger-enable: (trigger|routine) AND (enable|activate|input.enabled===true)
  if (name.includes('trigger') || name.includes('routine')) {
    if (name.includes('enable') || name.includes('activate')) return 'trigger-enable';
    if (inputEnabledTrue(input)) return 'trigger-enable';
  }

  // delete: the General's `path_delete` (a folder or file into the trash, only after a person's click)
  if (name === 'path_delete' || name === 'project_delete') return 'delete';

  // delete: name starts with delete_ or remove_
  if (name.startsWith('delete_') || name.startsWith('remove_')) return 'delete';

  return null;
}

/** MCP tools look like `mcp__server__tool`; use the last `__` part, lowercased. */
function toolLeafName(toolName: string): string {
  const idx = toolName.lastIndexOf('__');
  if (idx >= 0) return toolName.slice(idx + 2).toLowerCase();
  return toolName.toLowerCase();
}

function inputEnabledTrue(input: unknown): boolean {
  if (input === null || typeof input !== 'object') return false;
  return (input as { enabled?: unknown }).enabled === true;
}

// ---------------------------------------------------------------------------
// Token / path helpers
// ---------------------------------------------------------------------------

/** Drop optional leading `sudo` and background `&` so the real verb is first. */
function stripLeadingNoise(segment: string): string {
  let s = segment.trim();
  for (;;) {
    if (s.startsWith('&')) {
      s = s.slice(1).trim();
      continue;
    }
    if (/^sudo(\s+|$)/i.test(s)) {
      s = s.replace(/^sudo\s*/i, '').trim();
      continue;
    }
    break;
  }
  return s;
}

/** Whitespace tokenize; keeps quoted spans as one token when possible. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const tok = m[1] ?? m[2] ?? m[3] ?? '';
    if (tok.length > 0) tokens.push(tok);
  }
  return tokens;
}

/**
 * First command word: basename of the first token, without a trailing `.exe`.
 * `C:\Windows\System32\icacls.exe` -> `icacls`.
 */
function commandWord(token: string): string {
  const base = basename(token);
  return base.replace(/\.exe$/i, '').toLowerCase();
}

function basename(pathLike: string): string {
  const normalized = pathLike.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] ?? pathLike;
}

function stripOuterQuotes(s: string): string {
  const t = s.trim();
  if (t.length >= 2) {
    const a = t[0];
    const b = t[t.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) {
      return t.slice(1, -1);
    }
  }
  return t;
}
