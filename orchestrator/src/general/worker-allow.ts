/**
 * What a `projects.<slug>.workerAllow` pattern may be (`task-envelope.ts` matches it, the
 * configuration schema refuses the rest at load): a program and its subcommand or script, or one
 * MCP tool's exact name. Pure, no imports: the schema and the envelope both read it.
 */
const NEVER_PATTERNS: ReadonlySet<string> = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'eval', 'exec', 'source',
  'sudo', 'doas', 'su', 'runas', 'runuser', 'env', 'xargs', 'nohup', 'timeout', 'time', 'nice', 'command', 'builtin',
  'watch', 'ssh', 'scp', 'parallel', 'script', 'chroot', 'setsid', 'start', 'start-process', 'invoke-expression',
  'iex', 'invoke-command', 'icm', 'wsl', 'rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'format',
]);

/** Programs that do anything their next word says: a pattern must name that word (`npm run e2e`, not `npm`). */
const NEEDS_SECOND_WORD: ReadonlySet<string> = new Set([
  'node', 'python', 'python3', 'py', 'deno', 'bun', 'ruby', 'perl', 'php', 'java', 'dotnet', 'npx', 'pnpx', 'bunx',
  'uvx', 'pipx', 'npm', 'pnpm', 'yarn', 'git', 'gh', 'docker', 'podman', 'kubectl', 'cargo', 'go', 'pip', 'pip3',
  'uv', 'make', 'curl', 'wget', 'winget', 'choco', 'gradle', 'mvn',
]);

/**
 * Subcommands that publish, delete, sign in or spend, whatever the program (`npm publish`,
 * `cargo publish`, `gh release`, `docker push`, `terraform destroy`): they stay with the person,
 * so no pattern may name one (the person-only check does not know every package manager).
 */
const KEEP_ASKING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'publish', 'unpublish', 'deprecate', 'dist-tag', 'owner', 'push', 'release', 'deploy', 'upload', 'login', 'logout',
  'adduser', 'token', 'auth', 'secret', 'secrets', 'credential', 'credentials', 'delete', 'remove', 'rm', 'uninstall',
  'prune', 'destroy', 'purge', 'apply', 'merge', 'reset', 'clean', 'pay', 'checkout', 'subscribe',
]);

/** Words of an MCP tool name that make it reach other people or money (`create_pull_request`, `send_email`). */
const KEEP_ASKING_TOOL_WORDS: ReadonlySet<string> = new Set([
  'send', 'pull', 'pr', 'comment', 'issue', 'email', 'mail', 'message', 'post', 'tweet', 'transfer', 'payment',
  'invoice', 'order', 'buy', 'share', 'invite', 'grant', 'permission', 'permissions', 'fork', 'write', 'update',
  'create', 'edit', 'set', 'put', 'patch', 'commit', 'execute', 'exec', 'run', 'eval', 'evaluate',
]);

const PATTERN_WORD = /^[A-Za-z0-9@._][\w@.:+/=,-]*$/;
const MCP_PATTERN = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;

/** A command word as the program it names: no folder, no Windows extension, no case. */
export function patternProgramOf(word: string): string {
  const name = word.replace(/\\/g, '/').split('/').pop() ?? word;
  return name.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/** Why `pattern` cannot be a `workerAllow` entry, or null when it can (`general/task-envelope.ts` matches it). */
export function workerAllowPatternProblem(pattern: string): string | null {
  const text = pattern.trim();
  if (text !== pattern || text.length === 0 || text.length > 200) return 'empty, too long or padded with spaces';
  if (text.startsWith('mcp__')) {
    if (!MCP_PATTERN.test(text)) return 'an MCP pattern is one exact tool name, mcp__<server>__<tool>';
    if (text.toLowerCase().startsWith('mcp__timon')) return "Timon's own tools (every timon server) keep their own rules";
    // An outside tool that publishes or sends (`mcp__github__merge_pull_request`, a mail `send`) stays asked.
    const parts = text.slice(5).toLowerCase().split(/[_-]+/);
    if (parts.some((w) => KEEP_ASKING_SUBCOMMANDS.has(w) || KEEP_ASKING_TOOL_WORDS.has(w))) {
      return 'a tool that publishes, sends, deletes or signs in stays with the person';
    }
    return null;
  }
  const words = text.split(/ +/);
  if (words.length > 6) return 'at most six words';
  if (!words.every((w) => PATTERN_WORD.test(w))) return 'plain words only: no quotes, variables, wildcards or shell operators';
  const program = patternProgramOf(words[0]!);
  if (NEVER_PATTERNS.has(program)) return `\`${program}\` runs or deletes whatever follows it`;
  if (words.slice(1).some((w) => KEEP_ASKING_SUBCOMMANDS.has(w.toLowerCase()))) {
    return 'publishing, pushing, deleting, signing in and paying stay with the person';
  }
  if (NEEDS_SECOND_WORD.has(program) && (words.length < 2 || words[1]!.startsWith('-'))) {
    return `\`${program}\` alone would allow anything it can run: name the subcommand or the script`;
  }
  return null;
}
