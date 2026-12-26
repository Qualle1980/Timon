/**
 * The task envelope (Phase C, step 1 of the General plan of 04/12/2026): what a
 * worker on a fenced code task may do without asking anyone.
 *
 * Kreislauf test 2 (E2): a Claude worker in `acceptEdits` asked a person for every
 * `npm test` and `git status`, the cards expired after five minutes and the work
 * stalled. Inside the Windows worker fence such a command can only touch the slot's
 * own copy of the repository, on the task's own branch: the person has nothing to
 * decide there. Providers without a guarded mode already run there with no prompt
 * at all (`resolveFencedPermissionMode`); this envelope is narrower on purpose.
 *
 * Pure: no I/O. The caller proves the context (a live worker slot, a code task on
 * its `timon/task/` branch); this module only reads the tool use.
 *
 * Bias: a command this module does not fully understand is NOT in the envelope.
 * That costs a question (to the person today, to the General next); a false
 * positive would run something nobody approved. The fence does not limit the
 * network, so nothing that reaches it, installs or fetches is listed here, and a
 * shell wrapper, a substitution or an environment expansion takes the command out.
 *
 * What this list is not: a sandbox. `npm test` runs test files the worker wrote,
 * and git runs hooks and config of the slot's own copy, so the boundary against a
 * hostile worker is the fence (its account, its copy, landing only through the
 * broker). The list keeps out what the fence does not stop: reaching the network,
 * installing, publishing.
 */
import { personOnlyReason } from './person-only.js';
import { patternProgramOf as programOf, workerAllowPatternProblem } from './worker-allow.js';

/** Why a tool use is inside the envelope, for the audit event. */
export type EnvelopeReason = 'file-tool' | 'local-command' | 'project-allow' | 'browser-local' | 'local-server';

/** File tools: inside the fence they reach the slot copy only. */
const FILE_TOOLS: ReadonlySet<string> = new Set([
  'Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Grep', 'Glob', 'LS', 'TodoWrite',
]);

const SHELL_TOOLS: ReadonlySet<string> = new Set(['Bash', 'PowerShell']);

/** Commands that read or arrange files of the working copy and nothing else. */
const LOCAL_WORDS: ReadonlySet<string> = new Set([
  'ls', 'dir', 'pwd', 'cd', 'echo', 'cat', 'type', 'head', 'tail', 'wc', 'sort', 'uniq',
  'diff', 'rg', 'grep', 'findstr', 'which', 'where', 'mkdir', 'touch', 'cp', 'mv', 'true',
  'false', 'test', 'get-childitem', 'get-content', 'select-string', 'get-location',
  'set-location', 'test-path', 'new-item', 'copy-item', 'move-item', 'tsc',
]);

/** `git` subcommands that stay in the slot copy and never move another branch. */
const GIT_LOCAL: ReadonlySet<string> = new Set([
  'status', 'diff', 'log', 'show', 'add', 'commit', 'rev-parse', 'ls-files', 'blame', 'grep',
]);

/** Package scripts a coder runs to check its work. */
const CHECK_SCRIPTS: ReadonlySet<string> = new Set([
  'test', 'lint', 'typecheck', 'type-check', 'check', 'build', 'format:check', 'test:unit',
]);

/** `npx` tools that check code and need no download when the project has them. */
const NPX_CHECKERS: ReadonlySet<string> = new Set(['tsc', 'eslint', 'vitest', 'jest', 'mocha', 'prettier']);

/**
 * The project's own allowlist (`projects.<slug>.workerAllow` in the configuration, the maintainer
 * 06/12/2026): what the owner allowed the workers of one project on top of the fixed list
 * above, so the General is not asked about it every time. The idea is upstream's
 * "Always allow covers the command" (ai-timon/timon f72b5c4a0): a shell pattern is a program
 * and its subcommand or script (`npm run e2e`, `python scripts/check.py`) and covers every
 * command line starting with those words; an MCP pattern is one tool's exact name.
 *
 * A pattern never widens past what the person keeps: person-only actions (deleting,
 * publishing, pushing, rights, accounts) are refused before any pattern is read, Timon's own
 * tools cannot be listed, and a program that runs whatever follows it (a shell, `sudo`, `env`,
 * `xargs`…) or a bare interpreter or package runner cannot be a pattern. The rule a pattern
 * must meet lives in `worker-allow.ts` (`workerAllowPatternProblem`), which the schema reads too.
 *
 * A command segment matches when it starts with a valid pattern's words, compared without case
 * (Windows paths).
 */
function matchesPattern(tokens: readonly string[], patterns: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const program = programOf(tokens[0]!);
  return patterns.some((pattern) => {
    if (pattern.startsWith('mcp__') || workerAllowPatternProblem(pattern) !== null) return false;
    const words = pattern.split(/ +/);
    if (programOf(words[0]!) !== program || tokens.length < words.length) return false;
    return words.slice(1).every((w, i) => tokens[i + 1]!.toLowerCase() === w.toLowerCase());
  });
}

/**
 * Whether `toolName` with `input` is inside the envelope of a fenced task.
 * Returns the reason, or null when someone has to decide. `projectAllow` is the task's
 * project allowlist (`workerAllow`), already read from the configuration by the caller.
 */
export function envelopeAllows(
  toolName: string,
  input: unknown,
  projectAllow: readonly string[] = [],
  browserPageLocal = false,
): EnvelopeReason | null {
  // A person-only action stays with the person, whatever the context. One exception:
  // the fence directive itself tells the worker to delete a `repo` folder left in its
  // slot before it clones (`fencedDirective`); Kreislauf test 3 put that card in front
  // of the person on every start. Only that exact folder, relative to the slot root.
  const personOnly = personOnlyReason(toolName, input);
  if (personOnly !== null) {
    const command = SHELL_TOOLS.has(toolName) ? commandOf(input) : null;
    if (personOnly !== 'delete' || command === null || !onlySlotRepoDeletes(command)) return null;
  }
  if (FILE_TOOLS.has(toolName)) return 'file-tool';
  if (toolName.startsWith(BROWSER_PREFIX) && browserAllows(toolName, input, browserPageLocal)) return 'browser-local';
  if (!SHELL_TOOLS.has(toolName)) {
    return toolName.startsWith('mcp__') && workerAllowPatternProblem(toolName) === null && projectAllow.includes(toolName)
      ? 'project-allow'
      : null;
  }
  const raw = commandOf(input);
  if (raw === null) return null;
  // Live test 12: `(npm install | tail -2; npm test | tail -15)` asked each time. In bash a
  // group only runs what it holds; PowerShell's `( … )` is a value, so only the Bash tool.
  const command = toolName === 'Bash' ? withoutBashGroups(raw) ?? raw : raw;
  if (localCommand(command, personOnly === 'delete')) return 'local-command';
  if (personOnly === null && localServeCommand(command)) return 'local-server';
  // The project's patterns: the same guards as the fixed list, each segment local or allowed.
  const shellPatterns = projectAllow.filter((p) => !p.startsWith('mcp__'));
  if (shellPatterns.length > 0 && personOnly === null && localCommand(command, false, shellPatterns)) return 'project-allow';
  return null;
}

/**
 * The browser a review checks the app in (Testlauf 09/12/2026, T-1): a reviewer opened its
 * own test server on localhost and asked the General six times to load and probe the page.
 * Loading a page on the machine itself, and working in it while the selected page is such a
 * page, is inside the envelope. Leaving localhost, picking another page of the session (a
 * project's browser profile may carry logins), credentials and file transfer still ask.
 */
const BROWSER_PREFIX = 'mcp__timon-browser__';

/** Browser tools that act on the selected page only. */
const BROWSER_PAGE_TOOLS: ReadonlySet<string> = new Set([
  'click', 'drag', 'emulate', 'evaluate_script', 'fill', 'fill_form', 'get_console_message',
  'get_network_request', 'handle_dialog', 'hover', 'list_console_messages', 'list_network_requests',
  'press_key', 'resize_page', 'scroll_page', 'take_screenshot', 'take_snapshot', 'wait_for',
]);

/** `http(s)://localhost`, `127.0.0.1` or `[::1]`, any port, any path. */
const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/[^\s]*)?$/i;

/**
 * Where a browser call leaves the selected page: `local` for a page on this machine,
 * `other` for anything else (another site, another page of the session), null when the
 * call stays on the page it is on. The caller keeps this per mission.
 */
export function browserNavigation(toolName: string, input: unknown): 'local' | 'other' | null {
  if (!toolName.startsWith(BROWSER_PREFIX)) return null;
  const tool = toolName.slice(BROWSER_PREFIX.length);
  const rec = input !== null && typeof input === 'object' ? input as Record<string, unknown> : {};
  if (tool === 'navigate_page') {
    const type = typeof rec.type === 'string' ? rec.type : 'url';
    if (type === 'reload') return null;
    if (type !== 'url') return 'other';
    return typeof rec.url === 'string' && LOCAL_URL.test(rec.url.trim()) ? 'local' : 'other';
  }
  if (tool === 'new_page') return typeof rec.url === 'string' && LOCAL_URL.test(rec.url.trim()) ? 'local' : 'other';
  if (tool === 'select_page' || tool === 'close_page') return 'other';
  return null;
}

function browserAllows(toolName: string, input: unknown, pageLocal: boolean): boolean {
  const tool = toolName.slice(BROWSER_PREFIX.length);
  if (tool === 'list_pages') return true;
  const nav = browserNavigation(toolName, input);
  if (nav === 'local') return true;
  if (nav === 'other') return false;
  if (tool === 'navigate_page') return pageLocal; // reload
  if (!pageLocal || !BROWSER_PAGE_TOOLS.has(tool)) return false;
  if (tool === 'evaluate_script') return !reachesOutside(JSON.stringify(input ?? ''));
  return true;
}

/** A script that names an address other than this machine (`fetch('https://…')`, `//host`). */
function reachesOutside(text: string): boolean {
  const re = /(?:[a-z][a-z0-9+.-]*:)?\/\/([^\s/'"`\\:]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const host = (m[1] ?? '').toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[') return true;
  }
  return false;
}

/**
 * The reviewer's own test server for the browser check (T-1): `node <script in the repo> &`,
 * `npm start`, `npm run dev|start|serve|preview` or `python -m http.server`, optionally with a
 * `PORT=<n>` prefix, a `timeout <n>` limit, output to null and in the background. Runs what
 * the worker wrote, like `npm test` does; nothing else may be chained to it.
 */
const SERVE_SCRIPTS = new Set(['dev', 'start', 'serve', 'preview']);

export function localServeCommand(command: string): boolean {
  // The same guards as `localCommand`: nothing this module cannot read.
  if (/\$\(|\$\{|`|<\(|>\(|%[A-Za-z_]|\/dev\/(tcp|udp)|[$<]/.test(command)) return false;
  if (/\\["']/.test(command)) return false;
  if (/[(){}]/.test(command.replace(/"[^"]*"|'[^']*'/g, ''))) return false;
  // The reviewer of the Testlauf sent the start, a pause and a probe as one command.
  const segments = splitCommandSegments(command);
  if (segments.length === 0) return false;
  let served = false;
  for (const segment of segments) {
    if (serveSegment(segment)) { served = true; continue; }
    if (/^sleep\s+\d{1,3}(\.\d+)?s?$/i.test(segment) || localCurl(segment)) continue;
    if (/&\s*$/.test(segment) || !localSegment(segment)) return false;
  }
  return served || segments.some(localCurl);
}

function serveSegment(segment: string): boolean {
  let rest = segment.trim();
  // A bare `node x.js` stays a question (any script); only one started as a background server.
  const background = /(^|[^&])&\s*$/.test(rest);
  rest = rest.replace(/\s*&\s*$/, '').replace(/\s+2>&1\s*$/, '').replace(/\s+>\s*(\/dev\/null|nul)\s*$/i, '');
  rest = rest.replace(/\s+2>&1\s*$/, '').trim();
  rest = rest.replace(/^PORT=\d{1,5}\s+/, '').replace(/^timeout\s+\d{1,5}s?\s+/, '');
  if (/[&>]/.test(rest)) return false;
  const tokens = tokenize(rest).map((t) => t.toLowerCase());
  const [word, a1, a2, ...more] = tokens;
  if (word === 'node' && background && a1 !== undefined && a2 === undefined) {
    return /^(\.\/)?[a-z0-9_-]+(\/[a-z0-9_.-]+)*\.(c|m)?js$/.test(a1) && !a1.includes('..');
  }
  if (word === 'npm' || word === 'npm.cmd') {
    if (a1 === 'start' && a2 === undefined) return true;
    return a1 === 'run' && SERVE_SCRIPTS.has(a2 ?? '') && more.length === 0;
  }
  return false;
}

/** `curl` that only reads a page on this machine: a few output flags, nothing sent, nothing written. */
const CURL_FLAGS = new Set(['-s', '-S', '-sS', '-f', '-fsS', '-sf', '-I', '-i', '-L', '--silent', '--show-error', '--fail', '--head', '--include']);

function localCurl(segment: string): boolean {
  const tokens = tokenize(segment.replace(/\s+2>&1\s*$/, ''));
  if ((tokens[0] ?? '').toLowerCase() !== 'curl') return false;
  let url = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (CURL_FLAGS.has(t)) continue;
    if (t === '-o' || t === '--output') { if (!/^(\/dev\/null|nul)$/i.test(tokens[++i] ?? '')) return false; continue; }
    if (t === '-w' || t === '--write-out') { i++; continue; }
    if (t === '-m' || t === '--max-time') { if (!/^\d{1,3}$/.test(tokens[++i] ?? '')) return false; continue; }
    const target = /^https?:\/\//i.test(t) ? t : `http://${t}`;
    if (!LOCAL_URL.test(target)) return false;
    url = true;
  }
  return url;
}

function commandOf(input: unknown): string | null {
  if (input === null || typeof input !== 'object') return null;
  const command = (input as { command?: unknown }).command;
  return typeof command === 'string' && command.trim().length > 0 ? command : null;
}

/**
 * The command with its bash subshell groups `( … )` taken out, or null when a parenthesis is
 * anything else. A `(` must open a command (at the start or after `;`, `&&`, `||`, `|`, a newline
 * or another `(`), a `)` must close one (before the end, a separator, a redirection or another
 * `)`), and they must pair up. `$(`, `<(` and `>(` are never groups.
 */
export function withoutBashGroups(command: string): string | null {
  let out = '';
  let quote: '"' | "'" | null = null;
  let depth = 0;
  let found = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote !== null) {
      out += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; out += c; continue; }
    if (c === '(') {
      const before = out.replace(/[ \t]+$/, '');
      if (!(before === '' || /(;|&&|\|\||\||\n|\()$/.test(before)) || /[$<>]$/.test(out)) return null;
      depth++; found = true; out += ' ';
      continue;
    }
    if (c === ')') {
      if (depth === 0) return null;
      const after = command.slice(i + 1).replace(/^[ \t]+/, '');
      if (!(after === '' || /^(;|&&|\|\||\||\n|\r|\)|\d?>)/.test(after))) return null;
      depth--; out += ' ';
      continue;
    }
    out += c;
  }
  if (quote !== null || depth !== 0) return null;
  return found ? out : command;
}

/** Every segment of the command is a known local one. */
export function localCommand(command: string, slotRepoDeletes = false, projectAllow: readonly string[] = []): boolean {
  // Substitutions and expansions run text this module cannot see.
  if (/\$\(|\$\{|`|<\(|>\(|%[A-Za-z_]|\/dev\/(tcp|udp)/.test(command)) return false;
  // An escaped quote would make the quote-aware splitter below disagree with the shell
  // (`echo \"; rm -rf x; echo \"` is three commands for bash): never judged, always asked.
  if (/\\["']/.test(command)) return false;
  // Outside quotes, `( … )` is a PowerShell subexpression or a bash subshell, and
  // `{ … }` a script block: both run what they hold.
  if (/[(){}]/.test(command.replace(/"[^"]*"|'[^']*'/g, ''))) return false;
  // `2>&1` and `>&2` redirect a stream; any other lone `&` outside quotes
  // backgrounds or chains.
  const flat = command.replace(/\d?>&\d/g, ' ');
  if (/(^|[^&])&([^&]|$)/.test(flat.replace(/"[^"]*"|'[^']*'/g, ' '))) return false;
  const segments = splitCommandSegments(flat);
  if (segments.length === 0) return false;
  return segments.every((segment) => localSegment(segment, slotRepoDeletes, projectAllow));
}

/**
 * Split on newlines, `&&`, `||`, `;`, `|` only outside quotes so a quoted
 * commit message or a grep pattern may hold those characters.
 */
function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  const push = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) segments.push(trimmed);
    current = '';
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote !== null) {
      current += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      current += c;
      continue;
    }
    if (c === '\r' || c === '\n') {
      push();
      while (i + 1 < command.length && (command[i + 1] === '\r' || command[i + 1] === '\n')) i++;
      continue;
    }
    if (c === '&' && command[i + 1] === '&') {
      push();
      i++;
      continue;
    }
    if (c === '|' && command[i + 1] === '|') {
      push();
      i++;
      continue;
    }
    if (c === ';' || c === '|') {
      push();
      continue;
    }
    current += c;
  }
  push();
  return segments;
}

/** The slot's own clone folder, as the fence directive names it. */
const SLOT_REPO = new Set(['repo', './repo', '.\\repo', 'repo/', 'repo\\']);

/** A delete of the slot's `repo` folder and nothing else: `rm -rf repo`, `Remove-Item -Recurse -Force repo`. */
function slotRepoDelete(segment: string): boolean {
  const tokens = tokenize(segment);
  const word = (tokens[0] ?? '').toLowerCase();
  if (word !== 'rm' && word !== 'remove-item' && word !== 'rmdir' && word !== 'rd') return false;
  const targets = tokens.slice(1).filter((t) => !t.startsWith('-') && !/^\/[sq]$/i.test(t));
  return targets.length === 1 && SLOT_REPO.has(targets[0]!);
}

/** Every delete in the command is `slotRepoDelete`, and everything else is local. */
function onlySlotRepoDeletes(command: string): boolean {
  return localCommand(command, true);
}

function localSegment(segment: string, slotRepoDeletes = false, projectAllow: readonly string[] = []): boolean {
  if (slotRepoDeletes && slotRepoDelete(segment)) return true;
  // Redirections write inside the working copy; their target is not a command.
  const tokens = tokenize(segment.replace(/\d?>>?\s*("[^"]*"|'[^']*'|\S+)/g, ' '));
  const head = tokens[0];
  if (head === undefined) return false;
  // `FOO=bar cmd` changes what the command reads: not judged here.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) return false;
  if (projectAllow.length > 0 && matchesPattern(tokens, projectAllow)) return true;
  const word = head.toLowerCase();
  const args = tokens.slice(1).map((t) => t.toLowerCase());
  // `rg --pre` runs a command on every file it searches.
  if (word === 'rg') return !args.some((a) => a.startsWith('--pre'));
  if (LOCAL_WORDS.has(word)) return true;
  if (word === 'sed') return sedPrintOnly(args);
  if (word === 'find') return !args.some((a) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint'].includes(a));
  if (word === 'git') return gitLocal(args);
  if (word === 'npm' || word === 'npm.cmd' || word === 'pnpm' || word === 'yarn') {
    return packageCheck(word === 'npm.cmd' ? 'npm' : word, args);
  }
  if (word === 'npx' || word === 'npx.cmd') {
    return args.length > 0 && NPX_CHECKERS.has(args[0] ?? '') && !args.some((a) => a === '-p' || a.startsWith('--package'));
  }
  if (word === 'node') return args[0] === '--test';
  if (word === 'pytest') return true;
  if (word === 'python' || word === 'python3' || word === 'py') {
    return args[0] === '-m' && (args[1] === 'pytest' || args[1] === 'unittest');
  }
  if (word === 'cargo') return ['test', 'build', 'check', 'clippy', 'fmt'].includes(args[0] ?? '');
  if (word === 'go') return ['test', 'build', 'vet'].includes(args[0] ?? '');
  return false;
}

/**
 * `sed -n '<from>,<to>p' <files>`: prints lines and nothing else (live test 12: workers read
 * files this way). A script with `w`, `e`, `r` or `-i` writes or runs, so only line ranges pass.
 */
function sedPrintOnly(args: readonly string[]): boolean {
  if (args[0] !== '-n' || args.length < 2) return false;
  if (!/^(\d+|\$)(,(\d+|\$))?p$/.test(args[1]!)) return false;
  return args.slice(2).every((a) => !a.startsWith('-'));
}

function gitLocal(args: readonly string[]): boolean {
  const sub = args[0];
  // `git -c ...` and `git -C ...` change config or the repository: not judged here.
  if (sub === undefined || sub.startsWith('-')) return false;
  // The fence directive's clone: from the slot's own bundle, never a URL. A work mission
  // clones `in/base.bundle`; a review clones the `base.bundle` next to it in its review
  // folder (`fencedReviewDirective`), exactly as the daemon writes it.
  if (sub === 'clone') {
    const bundle = args.findIndex((a) => a === 'in/base.bundle' || a === 'in\\base.bundle' || a === 'base.bundle');
    const target = bundle > 0 ? args[bundle + 1] : undefined;
    // The clone lands in a folder named right after the bundle, never in the current one.
    return target !== undefined && !/^[-/\\]|\.\./.test(target)
      &&!args.some((a) => /:\/\/|^[\w.-]+@|^[a-z]:[\\/]|^\\\\/i.test(a));
  }
  if (sub === 'branch') {
    // Listing and showing only: `--show-current`, `-a`, `--list`, nothing that creates,
    // renames or deletes a branch.
    return args.slice(1).every((a) => ['--show-current', '-a', '--all', '--list', '-v', '-vv', '-r'].includes(a));
  }
  // Worker hand-in: only `git bundle create <slot-or-rel>/out/result.bundle HEAD`.
  if (sub === 'bundle') return gitBundleCreate(args);
  if (!GIT_LOCAL.has(sub)) return false;
  // `git commit --amend` rewrites a commit the landing may already hold; `--no-verify`
  // skips the repository's own checks.
  if (sub === 'commit' && args.some((a) => a === '--amend' || a === '--no-verify' || a === '-n')) return false;
  return true;
}

/** `git bundle create ../out/result.bundle HEAD` (or the same file under the slot root). */
function gitBundleCreate(args: readonly string[]): boolean {
  if (args[1] !== 'create' || args.length !== 4 || args[3] !== 'head') return false;
  return isWorkerResultBundlePath(args[2] ?? '');
}

/** Relative from the slot repo, or absolute under that slot's own `out/`. */
function isWorkerResultBundlePath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  if (normalized === '../out/result.bundle') return true;
  return /^(?:\/w\/w\d+|w:\/w\d+)\/out\/result\.bundle$/.test(normalized);
}

/**
 * Flags a dependency install may carry (the maintainer 12/12/2026, live test 12: `npm install` and `npm ci`
 * of a project's own lock file run without asking, in every project). Only the project's own
 * dependencies: no package names, nothing global, no other registry or folder.
 */
const INSTALL_FLAGS: ReadonlySet<string> = new Set([
  '--no-audit', '--no-fund', '--silent', '--quiet', '-s', '-q', '--prefer-offline', '--no-progress',
  '--loglevel=error', '--loglevel=warn', '--include=dev', '--frozen-lockfile', '--immutable', '--ignore-scripts',
]);
const INSTALL_WORDS: ReadonlySet<string> = new Set(['install', 'i', 'ci']);

function packageInstall(manager: string, args: readonly string[]): boolean {
  const first = args[0];
  if (first === undefined) return false;
  if (!INSTALL_WORDS.has(first) || (first === 'ci' && manager === 'yarn')) return false;
  return args.slice(1).every((a) => INSTALL_FLAGS.has(a));
}

function packageCheck(manager: string, args: readonly string[]): boolean {
  const first = args[0];
  if (first === undefined) return false;
  if (packageInstall(manager, args)) return true;
  if (first === 'test' || first === 't') return true;
  if (first === 'run' || first === 'run-script') return CHECK_SCRIPTS.has(args[1] ?? '');
  // `yarn lint` runs the script directly.
  return manager === 'yarn' && CHECK_SCRIPTS.has(first);
}

/** Whitespace tokens; a quoted span stays one token. */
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
