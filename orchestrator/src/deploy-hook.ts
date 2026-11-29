/**
 * Post-merge deploy hook: when a `merge` task goes DONE, optionally deploy what
 * the merge touched, to close the "code merged on main ≠ code deployed" gap.
 *
 * Safety policy (P24 redesign):
 *  - Off by default (`TIMON_DEPLOY_HOOK_ENABLED`). A merge DONE never starts a
 *    Docker rebuild on its own.
 *  - When switched on, a person must approve through `requestPermission`. An
 *    agent token can neither enable the setting nor approve the card.
 *  - Build context comes from git objects at a full commit SHA (never the live
 *    checkout folder). Symlinks and gitlinks in the context refuse the card.
 *  - A fixed service profile maps rebuildable services to context directories.
 *    `app-dev` is never rebuilt. Unmapped changed folders only get a restart
 *    notice.
 *  - After approval: `docker buildx build` from a tar on stdin (iidfile; up still
 *    pins that iid via a temp override — never the shared stack tag), then
 *    `docker compose -f - -f <override> up -d --no-build --pull never --no-deps`
 *    with the exact approved `compose config` bytes on stdin. After every
 *    replica verifies, `docker image tag <iid> <compose image ref>` so a later
 *    plain `up -d --no-build` (e.g. TTS plugin restart) keeps the verified
 *    build. No live build fallback. Failures say the manual path is not
 *    P24-verified.
 *  - `orchestrator/` (and other unmapped dirs) → NEVER automatic. The user is
 *    NOTIFIED with the exact restart command.
 *
 * Trigger: bus `mission_complete` (completed), same hook point as doc-task.
 */
import {
  existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { redactUrlCredentials } from './git-remote-url.js';
import { redactText } from './secrets/redact.js';
import type { BusEvent } from './bus.js';
import { bus } from './bus.js';
import { dbApi, type TaskRow } from './db.js';
import { loadConfig } from './agent.js';
import { getHost } from './host/index.js';
import { notifyUser } from './notify.js';
import { daemonMessage } from './daemon-message.js';
import { restartStatus } from './onboarding-restart.js';
import { settingBool, settingStr } from './settings.js';
import { requestPermission } from './permissions.js';

/** docker binary resolved as an absolute path (systemd --user services have a
 *  restricted PATH; we do not depend on PATH resolution). Fallback 'docker'. */
const DOCKER_BIN =
  ['/usr/bin/docker', '/usr/local/bin/docker', '/snap/bin/docker'].find((p) => existsSync(p)) ?? 'docker';

/**
 * Fixed rebuild profile: service → build context directory inside the commit.
 * Only these services can get a rebuild card. `app-dev` is intentionally absent.
 */
export const REBUILD_PROFILE: Readonly<Record<string, string>> = {
  app: 'app',
  'telegram-poll': 'app',
  'reply-worker': 'app',
  docs: 'public-docs',
  tts: 'tools/piper-tts',
};

/** Context directory → services that rebuild from it (derived from the profile). */
const CONTEXT_SERVICES: Readonly<Record<string, readonly string[]>> = (() => {
  const map: Record<string, string[]> = {};
  for (const [service, ctx] of Object.entries(REBUILD_PROFILE)) {
    (map[ctx] ??= []).push(service);
  }
  return map;
})();

/** Context dirs longest-first so `tools/piper-tts` wins over a shorter prefix. */
const CONTEXT_DIRS = Object.keys(CONTEXT_SERVICES).sort((a, b) => b.length - a.length);

/** Full canonical commit id only. */
const SHA_RE = /^[0-9a-f]{40}$/i;

/** Windows reserved device names (a path component, with or without a suffix). */
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** A refusal goes to the log and to a notification: no credentials in it. */
const clean = (text: string): string => redactText(redactUrlCredentials(text));

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/**
 * The restart line of THIS machine's daemon: the unit, label or task it really
 * runs under (a package's own unit on Linux, launchd, the scheduled task), not
 * the source checkout's systemd unit, which does nothing on any other install.
 * The desktop's embedded daemon has no line: the app runs it, so the app is
 * quit and reopened.
 */
function restartLine(): string {
  return restartStatus().command ?? 'quit and reopen Timon';
}

/** One deploy at a time per Compose project (not per checkout path or service). */
const repoInFlight = new Set<string>();

/**
 * While a deploy holds the project lock, keep only the newest approved plan for
 * that project and run it after the lock is released (with its own checkout).
 */
const pendingByRepo = new Map<string, { task: TaskRow; plan: DeployPlan; repoDir: string }>();

/**
 * Merge generation per repo: each merge whose checkout is still at that commit
 * bumps it before opening a card. An older approved deploy whose generation no
 * longer matches is aborted before build and before up.
 */
const mergeGenerationByRepo = new Map<string, number>();

/** Merge missions already handled — `mission_complete` can be re-emitted. */
const handled = new Set<string>();

/** Files modified by a commit (merge or normal). */
export function gitChangedFiles(dir: string, sha: string): Promise<string[]> {
  const parse = (out: string) => out.split('\n').map((s) => s.trim()).filter(Boolean);
  const host = getHost();
  const opts = { maxBuffer: 8 * 1024 * 1024, env: deployChildEnv() };
  return host.execAsync('git', ['-C', dir, 'diff', '--name-only', `${sha}^`, sha], opts)
    .then((r) => (r.code === 0
      ? parse(r.stdout)
      : host.execAsync('git', ['-C', dir, 'show', '--name-only', '--format=', sha], opts)
        .then((r2) => (r2.code === 0 ? parse(r2.stdout) : []))))
    .catch(() => []);
}

/**
 * Whether the live checkout is still the approved merge: HEAD is that commit,
 * no tracked file differs and no untracked file lies beside it. The build
 * itself comes from git objects, not from this checkout: this check only keeps
 * an approval from deploying a merge the checkout has since moved past.
 */
export async function checkoutIsAt(repoDir: string, sha: string): Promise<boolean> {
  if (!existsSync(repoDir)) return false;
  const host = getHost();
  const want = sha.trim().toLowerCase();
  const gitOpts = { env: deployChildEnv() };
  const headIsWanted = async (): Promise<boolean> => {
    const head = await host.execAsync('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD^{commit}'], gitOpts);
    return head.code === 0 && head.stdout.trim().toLowerCase() === want;
  };
  try {
    if (!(await headIsWanted())) return false;
    const status = await host.execAsync('git', ['-C', repoDir, 'status', '--porcelain', '--untracked-files=normal'], gitOpts);
    if (status.code !== 0 || status.stdout.trim() !== '') return false;
    return await headIsWanted();
  } catch {
    return false;
  }
}

/** The names Compose looks for, in its own order of preference. */
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

function lstatOrNull(p: string): Stats | null {
  try { return lstatSync(p); } catch { return null; }
}

/** The compose file Compose itself would pick in `dir`, or null. */
export function composeFile(dir: string): string | null {
  return COMPOSE_FILES.map((f) => join(dir, f)).find((f) => lstatOrNull(f) !== null) ?? null;
}

/**
 * `docker compose` against the live checkout: named compose file and project
 * so the rebuild replaces the running containers instead of starting a second
 * project. No `--project-directory` override from a snapshot folder.
 */
export function composeArgs(composePath: string, project: string, ...rest: string[]): string[] {
  return ['compose', '-p', project, '-f', composePath, ...rest];
}

/**
 * Child env for deploy docker/git helpers: daemon env minus agent overrides
 * (COMPOSE_*, GIT_*, BUILDX_*, DOCKER_CONFIG), compared case-insensitively so a
 * mixed-case `Docker_Config` cannot survive on Windows. PATH / home / temp /
 * DOCKER_HOST of the daemon stay. After scrubbing, replacement refs are pinned
 * off so every deploy git call (including cat-file --batch) sees original objects.
 */
export function deployChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'DOCKER_CONFIG'
      || upper.startsWith('COMPOSE_')
      || upper.startsWith('GIT_')
      || upper.startsWith('BUILDX_')
    ) {
      delete env[key];
    }
  }
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

/** Manual rebuild hint: never presented as a P24-verified path. Always names `-p`. */
export function manualHint(repoDir: string, services: readonly string[], project: string): string {
  return `Manual rebuild (not P24-verified): \`docker compose -p ${project} up -d --build ${services.join(' ')}\` (in ${repoDir}).`;
}

/**
 * Map changed paths to rebuildable services and to folders that only get a
 * restart notice (anything outside the fixed context directories).
 */
export function servicesForChanges(files: readonly string[]): {
  services: string[];
  notifyDirs: string[];
} {
  const services = new Set<string>();
  const notify = new Set<string>();
  for (const raw of files) {
    const file = raw.replace(/\\/g, '/');
    const ctx = CONTEXT_DIRS.find((d) => file === d || file.startsWith(`${d}/`)); // portability: git path uses /
    if (ctx) {
      for (const s of CONTEXT_SERVICES[ctx] ?? []) services.add(s);
      continue;
    }
    const top = file.split('/')[0];
    if (top) notify.add(top);
  }
  return { services: [...services], notifyDirs: [...notify] };
}

/** Why a relative path (posix, forward slashes) is unsafe on Windows, or null. */
export function unsafeWindowsName(relPath: string): string | null {
  if (relPath.includes(':')) return `unsafe Windows path (${relPath}): contains ':'`;
  const parts = relPath.split('/').filter(Boolean);
  const seen = new Map<string, string>();
  for (const part of parts) {
    if (/[.] $/.test(part) || part.endsWith('.') || part.endsWith(' ')) {
      return `unsafe Windows path (${relPath}): trailing dot or space`;
    }
    if (WIN_RESERVED.test(part)) {
      return `unsafe Windows path (${relPath}): reserved name ${part}`;
    }
  }
  // Case-insensitive collision among siblings is checked by the caller with the
  // full tree; here we only flag a single path's own components.
  void seen;
  return null;
}

/** One ls-tree entry under a context directory. */
export type TreeEntry = {
  mode: string;
  type: string;
  sha: string;
  /** Path relative to the context root (forward slashes). */
  path: string;
};

/**
 * Parse `git ls-tree -r -z --full-tree` output for entries under `contextDir`.
 * Paths are rewritten relative to the context root. A string is a refusal.
 */
export function parseContextTree(stdout: string, contextDir: string): TreeEntry[] | string {
  const prefix = contextDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const entries: TreeEntry[] = [];
  /** Lowercase directory/file prefix → first-seen spelling (every component). */
  const lowerPrefixes = new Map<string, string>();
  for (const raw of stdout.split('\0')) {
    if (!raw) continue;
    const tab = raw.indexOf('\t');
    if (tab < 0) continue;
    const meta = raw.slice(0, tab);
    // Refuse before any conversion: a literal backslash in a git path must not
    // become a tar path separator on Windows.
    const fullPath = raw.slice(tab + 1);
    if (fullPath.includes('\\')) {
      return `unsafe Windows path (${fullPath}): contains backslash`;
    }
    const [mode, type, sha] = meta.split(' ');
    if (!mode || !type || !sha) continue;
    if (!(fullPath === prefix || fullPath.startsWith(`${prefix}/`))) continue; // portability: git ls-tree path
    const rel = fullPath === prefix ? '' : fullPath.slice(prefix.length + 1);
    if (!rel) continue;
    if (mode === '120000') {
      return `the merge commits a symbolic link (${fullPath}); symlinks in the repo block the rebuild`;
    }
    if (mode === '160000') {
      return `the merge commits a gitlink (${fullPath}); gitlinks in the repo block the rebuild`;
    }
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
      return `the merge commits an unsupported tree entry (${fullPath}, mode ${mode})`;
    }
    const bad = unsafeWindowsName(rel);
    if (bad) return bad;
    // Case-insensitive collision on every directory prefix (Foo/a + foo/b), not
    // only on the full relative path.
    const parts = rel.split('/');
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      acc = i === 0 ? parts[0]! : `${acc}/${parts[i]}`;
      const key = acc.toLowerCase();
      const prior = lowerPrefixes.get(key);
      if (prior !== undefined && prior !== acc) {
        return `unsafe Windows path: case collision between ${prior} and ${acc}`;
      }
      lowerPrefixes.set(key, acc);
    }
    entries.push({ mode, type, sha, path: rel });
  }
  if (!entries.some((e) => e.path === 'Dockerfile')) {
    return `the merge has no regular Dockerfile at the root of ${prefix}`;
  }
  return entries;
}

/** ustar checksum: sum of header bytes with the checksum field as spaces. */
function tarChecksum(header: Buffer): number {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  return sum;
}

function writeTarHeader(name: string, size: number, mode: number, type: string): Buffer {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, 'utf8').copy(header, 0, 0, 100);
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'utf8');
  header.write('0000000\0', 108, 8, 'utf8'); // uid
  header.write('0000000\0', 116, 8, 'utf8'); // gid
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
  // Fixed mtime so the context digest is a pure function of the blob bytes.
  header.write('00000000000\0', 136, 12, 'utf8');
  header.write('        ', 148, 8, 'utf8'); // checksum placeholder
  header.write(type, 156, 1, 'utf8');
  header.write('ustar\0', 257, 6, 'utf8');
  header.write('00', 263, 2, 'utf8');
  const sum = tarChecksum(header);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  return header;
}

/**
 * Small in-memory ustar writer (no new dependency). Paths use forward slashes.
 * Long names (>100 bytes) use the GNU long-link convention Docker accepts.
 */
export function writeTar(files: ReadonlyArray<{ path: string; mode: number; body: Buffer }>): Buffer {
  const parts: Buffer[] = [];
  for (const file of files) {
    const name = file.path.replace(/\\/g, '/');
    const nameBytes = Buffer.from(name, 'utf8');
    if (nameBytes.length > 100) {
      const longName = Buffer.concat([nameBytes, Buffer.alloc(1)]); // NUL-terminated
      const paddedLong = Buffer.concat([
        longName,
        Buffer.alloc((512 - (longName.length % 512)) % 512),
      ]);
      parts.push(writeTarHeader('././@LongLink', longName.length, 0o644, 'L'));
      parts.push(paddedLong);
    }
    const headerName = nameBytes.length > 100 ? name.slice(0, 100) : name;
    parts.push(writeTarHeader(headerName, file.body.length, file.mode, '0'));
    parts.push(file.body);
    const pad = (512 - (file.body.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024)); // two zero blocks
  return Buffer.concat(parts);
}

type RunBinaryResult = { code: number; stdout: Buffer; stderr: Buffer };

/**
 * Process spawn used by `runBinary`. Tests mock this object (node:child_process
 * `spawn` is not redefinable under the test runner).
 */
export const deployProcess = { spawn };

/**
 * Spawn with shell:false and binary streams. Used for `git cat-file --batch`
 * and `docker buildx build` with a tar on stdin.
 */
export function runBinary(
  file: string,
  args: readonly string[],
  opts: {
    input?: Buffer;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
  } = {},
): Promise<RunBinaryResult> {
  return new Promise((resolve) => {
    const child = deployProcess.spawn(file, [...args], {
      shell: false,
      windowsHide: true,
      env: opts.env ?? deployChildEnv(),
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) });
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
        child.kill('SIGKILL');
        finish(124);
      }, opts.timeoutMs)
      : null;
    child.stdout?.on('data', (c: Buffer) => out.push(c));
    child.stderr?.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) => {
      err.push(Buffer.from(e.message));
      if (timer) clearTimeout(timer);
      finish(1);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      finish(code ?? 1);
    });
    const stdin = child.stdin;
    if (stdin) {
      // EPIPE / ERR_STREAM_DESTROYED when the child exits before consuming stdin
      // (large tar) must be a normal failure result, never an uncaught exception.
      stdin.on('error', (e: NodeJS.ErrnoException) => {
        err.push(Buffer.from(e.message || e.code || 'stdin error'));
        if (timer) clearTimeout(timer);
        finish(1);
      });
      if (opts.input && opts.input.length) {
        stdin.write(opts.input, (writeErr) => {
          if (writeErr) {
            err.push(Buffer.from(writeErr.message));
            if (timer) clearTimeout(timer);
            finish(1);
          }
          try { stdin.end(); } catch { /* already destroyed */ }
        });
      } else {
        stdin.end();
      }
    }
  });
}

/**
 * Read raw blob bytes with `git cat-file --batch` (no filters / EOL / attributes).
 * `wants` are full 40-hex object ids. Returns a map or a refusal string.
 */
export async function catFileBatch(
  repoDir: string,
  wants: readonly string[],
): Promise<Map<string, Buffer> | string> {
  if (wants.length === 0) return new Map();
  let git: string;
  try { git = getHost().bin('git'); } catch { return 'git is not available'; }
  const input = Buffer.from(wants.map((s) => `${s}\n`).join(''), 'utf8');
  const r = await runBinary(git, ['-C', repoDir, 'cat-file', '--batch'], {
    input,
    timeoutMs: 120_000,
  });
  // Redact the whole stderr first, then cut — a secret that straddles the old
  // cut point must not leave an unmasked suffix in the refusal.
  if (r.code !== 0) return `git cat-file failed: ${clean(r.stderr.toString('utf8')).slice(0, 200)}`;
  const map = new Map<string, Buffer>();
  let offset = 0;
  const buf = r.stdout;
  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = buf.slice(offset, nl).toString('utf8');
    offset = nl + 1;
    const parts = header.split(' ');
    if (parts[1] === 'missing') return `git object missing: ${parts[0]}`;
    if (parts.length < 3 || parts[1] !== 'blob') return `git cat-file returned a non-blob (${header})`;
    const sha = parts[0]!;
    const size = Number(parts[2]);
    if (!Number.isFinite(size) || size < 0) return `git cat-file size unreadable (${header})`;
    if (offset + size > buf.length) return 'git cat-file output truncated';
    map.set(sha, buf.slice(offset, offset + size));
    offset += size;
    if (offset < buf.length && buf[offset] === 0x0a) offset += 1; // trailing LF after payload
  }
  for (const w of wants) {
    if (!map.has(w)) return `git object missing: ${w}`;
  }
  return map;
}

/**
 * Build a Docker context tar from git objects at `sha` for `contextDir`.
 * Never reads the working tree. A string says why there is no tar.
 */
export async function contextTarFromGit(
  repoDir: string,
  sha: string,
  contextDir: string,
): Promise<{ tar: Buffer; digest: string } | string> {
  if (!SHA_RE.test(sha)) return `git could not use merge ${sha.slice(0, 8)} (need a full 40-character commit id)`;
  const host = getHost();
  const kind = await host.execAsync('git', ['-C', repoDir, 'cat-file', '-t', sha], {
    env: deployChildEnv(),
  }).catch(() => null);
  if (!kind || kind.code !== 0 || kind.stdout.trim() !== 'commit') {
    return `git could not produce merge ${sha.slice(0, 8)}`;
  }
  const listed = await host.execAsync(
    'git',
    ['-C', repoDir, 'ls-tree', '-r', '-z', '--full-tree', sha, '--', contextDir],
    { maxBuffer: 64 * 1024 * 1024, env: deployChildEnv() },
  ).catch(() => null);
  if (!listed || listed.code !== 0) return `git could not produce merge ${sha.slice(0, 8)}`;
  const parsed = parseContextTree(listed.stdout, contextDir);
  if (typeof parsed === 'string') return parsed;
  const blobs = await catFileBatch(repoDir, parsed.map((e) => e.sha));
  if (typeof blobs === 'string') return blobs;
  const files = parsed.map((e) => ({
    path: e.path,
    mode: e.mode === '100755' ? 0o755 : 0o644,
    body: blobs.get(e.sha)!,
  }));
  const tar = writeTar(files);
  return { tar, digest: sha256(tar) };
}

/** Default Compose image name for a service when the recipe has no `image:`. */
export function composeDefaultImage(project: string, service: string): string {
  return `${project}-${service}`;
}

/**
 * Image reference Compose uses for the service: explicit `image` from the
 * approved runtime model when present, otherwise `<project>-<service>`.
 */
export function composeImageRef(project: string, service: string, runtimeModel: Buffer): string {
  try {
    const parsed = JSON.parse(runtimeModel.toString('utf8')) as {
      services?: Record<string, { image?: unknown }>;
    };
    const image = parsed.services?.[service]?.image;
    if (typeof image === 'string' && image.trim()) return image.trim();
  } catch {
    /* fall through to the Compose default name */
  }
  return composeDefaultImage(project, service);
}

/** Pinned tag written by buildx before retagging to the compose default name. */
export function p24ImageTag(service: string, sha: string): string {
  return `timon-p24/${service}:${sha}`;
}

/**
 * What an approval covers: full SHA, services, per-service context digests,
 * runtime digest + the exact resolved model bytes that were hashed (fed to
 * `up -f -` on stdin so a later .env change cannot reach this deploy), and
 * merge generation.
 */
export type DeployPlan = {
  sha: string;
  project: string;
  services: readonly string[];
  contextDigests: Readonly<Record<string, string>>;
  runtimeDigest: string;
  /** Exact `docker compose config --format json` bytes that produced runtimeDigest. Never written to disk. */
  runtimeModel: Buffer;
  generation: number;
  composePath: string;
};

/**
 * Result of one service deploy step. `kind` is set by the runner — never by
 * matching child stderr — so a buildx line like "certificate not verified"
 * stays a hard `failed`, while only an unreadable running image is `not_verified`.
 */
export type DeployServiceResult = {
  kind: 'failed' | 'not_verified' | 'ok';
  message: string;
};

/** Resolved Compose model bytes + digest (env resolution on). */
export type RuntimeModel = { model: Buffer; digest: string };

/**
 * `docker compose config --format json` on the live checkout WITH env resolution.
 * Returns the exact stdout bytes and their digest — those bytes are what `up` must apply.
 */
export async function resolveRuntimeModel(
  repoDir: string,
  project: string,
  composePath: string,
  services: readonly string[],
): Promise<RuntimeModel | null> {
  try {
    const r = await getHost().execAsync(
      DOCKER_BIN,
      composeArgs(composePath, project, 'config', '--format', 'json', ...services),
      { cwd: repoDir, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env: deployChildEnv() },
    );
    if (r.code !== 0 || !r.stdout.trim()) return null;
    const model = Buffer.from(r.stdout, 'utf8');
    return { model, digest: sha256(model) };
  } catch {
    return null;
  }
}

/** Digest of `docker compose config --format json` on the live checkout WITH env resolution. */
export async function runtimeDigestOf(
  repoDir: string,
  project: string,
  composePath: string,
  services: readonly string[],
): Promise<string | null> {
  const resolved = await resolveRuntimeModel(repoDir, project, composePath, services);
  return resolved?.digest ?? null;
}

/** Per-service context digests from git objects, or null when any service fails. */
export async function contextDigestsOf(
  repoDir: string,
  sha: string,
  services: readonly string[],
): Promise<Record<string, string> | null> {
  const out: Record<string, string> = {};
  for (const service of services) {
    const ctx = REBUILD_PROFILE[service];
    if (!ctx) return null;
    const built = await contextTarFromGit(repoDir, sha, ctx);
    if (typeof built === 'string') return null;
    out[service] = built.digest;
  }
  return out;
}

/**
 * Compose project from trusted daemon settings (`TIMON_COMPOSE_PROJECT`).
 * Never guessed from the checkout directory name.
 */
export function trustedComposeProject(): string | null {
  const raw = String(settingStr('TIMON_COMPOSE_PROJECT') ?? '').trim();
  if (!raw) return null;
  const normalized = raw.toLowerCase();
  return /^[a-z0-9][a-z0-9_-]*$/.test(normalized) ? normalized : null;
}

/**
 * @deprecated Prefer `trustedComposeProject`. Kept for older call sites that
 * still need a non-empty shape in unit fixtures; production never uses this
 * as a directory-name guess.
 */
export function composeProjectName(_repoDir: string): string {
  return trustedComposeProject() ?? 'timon';
}

/**
 * Plan an approval covers, made before the card. A string says why there is
 * none (no card is shown then). Symlinks in the repo block the rebuild.
 * The Compose project must come from trusted daemon settings (or an explicit
 * argument in tests); an empty/unset project offers no card.
 */
export async function prepareDeployPlan(
  repoDir: string,
  sha: string,
  services: readonly string[],
  generation: number,
  project?: string,
): Promise<DeployPlan | string> {
  if (!SHA_RE.test(sha)) {
    return `git could not use merge ${sha.slice(0, 8)} (need a full 40-character commit id)`;
  }
  const composePath = composeFile(repoDir);
  if (!composePath) return 'the checkout has no compose file';
  const resolved = (project ?? trustedComposeProject() ?? '').trim().toLowerCase();
  if (!resolved) return 'compose project not configured';
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(resolved)) return 'Compose project name is not usable';
  const digests: Record<string, string> = {};
  for (const service of services) {
    const ctx = REBUILD_PROFILE[service];
    if (!ctx) return `service ${service} is not in the fixed rebuild profile`;
    const built = await contextTarFromGit(repoDir, sha, ctx);
    if (typeof built === 'string') return built;
    digests[service] = built.digest;
  }
  const runtime = await resolveRuntimeModel(repoDir, resolved, composePath, services);
  if (!runtime) return 'Compose could not resolve the live runtime model';
  return {
    sha,
    project: resolved,
    services,
    contextDigests: digests,
    runtimeDigest: runtime.digest,
    runtimeModel: runtime.model,
    generation,
    composePath,
  };
}

export function bumpMergeGeneration(repoDir: string): number {
  const next = (mergeGenerationByRepo.get(repoDir) ?? 0) + 1;
  mergeGenerationByRepo.set(repoDir, next);
  return next;
}

export function currentMergeGeneration(repoDir: string): number {
  return mergeGenerationByRepo.get(repoDir) ?? 0;
}

/** Test helper: clear in-flight, queued, and generation state between cases. */
export function resetDeployHookStateForTests(): void {
  repoInFlight.clear();
  pendingByRepo.clear();
  mergeGenerationByRepo.clear();
  handled.clear();
}

async function readIidFile(path: string): Promise<string | null> {
  try {
    const text = readFileSync(path, 'utf8').trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * Image ids of every running container for the service (`ps -q` may list several).
 * Returns null when the container list itself is unreadable. A confirmed image on
 * one replica is kept even when another inspect fails — the caller treats mismatch
 * first, then unreadable.
 */
async function containerImageIds(
  project: string,
  composePath: string,
  service: string,
  repoDir: string,
): Promise<{ images: string[]; anyUnreadable: boolean; anyStopped: boolean } | null> {
  try {
    // `docker compose ps` has no `--no-deps`; that flag exits before any id.
    const id = await getHost().execAsync(
      DOCKER_BIN,
      // `-a`: a replica that exited before verification is still one to check.
      composeArgs(composePath, project, 'ps', '-a', '-q', service),
      { cwd: repoDir, timeout: 60_000, env: deployChildEnv() },
    );
    const cids = id.stdout.trim().split(/\s+/).filter(Boolean);
    if (id.code !== 0 || cids.length === 0) return null;
    // `-a` lists exited replicas too: one that crashed right after `up` is not live.
    const live = await getHost().execAsync(
      DOCKER_BIN,
      composeArgs(composePath, project, 'ps', '-q', '--status', 'running', service),
      { cwd: repoDir, timeout: 60_000, env: deployChildEnv() },
    );
    if (live.code !== 0) return null;
    const liveIds = new Set(live.stdout.trim().split(/\s+/).filter(Boolean));
    const anyStopped = cids.some((cid) => !liveIds.has(cid));
    const images: string[] = [];
    let anyUnreadable = false;
    for (const cid of cids) {
      const insp = await getHost().execAsync(
        DOCKER_BIN,
        ['inspect', '-f', '{{.Image}}', cid],
        { timeout: 60_000, env: deployChildEnv() },
      );
      const img = insp.code === 0 ? insp.stdout.trim() : '';
      if (!img) {
        anyUnreadable = true;
        continue;
      }
      images.push(img);
    }
    return { images, anyUnreadable, anyStopped };
  } catch {
    return null;
  }
}

/**
 * Build one service from a git-object tar, bring it up with --no-build via an iid
 * override file, verify every running replica, then retag the compose image ref to
 * that verified iid (so a later plain compose up keeps the build). Never falls
 * back to a live build. Stale builds still must not retag before up.
 */
export async function deployServiceFromGit(
  repoDir: string,
  service: string,
  plan: DeployPlan,
): Promise<DeployServiceResult> {
  const fail = (message: string): DeployServiceResult => ({ kind: 'failed', message });
  const ctx = REBUILD_PROFILE[service];
  if (!ctx) return fail(`service ${service} is not in the fixed rebuild profile`);
  if (currentMergeGeneration(repoDir) !== plan.generation) {
    return fail(`a newer merge landed for ${repoDir}; this approved deploy was aborted`);
  }
  const built = await contextTarFromGit(repoDir, plan.sha, ctx);
  if (typeof built === 'string') return fail(built);
  if (built.digest !== plan.contextDigests[service]) {
    return fail(`the build context of ${service} no longer matches the approved digest`);
  }
  if (currentMergeGeneration(repoDir) !== plan.generation) {
    return fail(`a newer merge landed for ${repoDir}; this approved deploy was aborted`);
  }
  const iidDir = mkdtempSync(join(tmpdir(), 'timon-iid-'));
  const iidFile = join(iidDir, 'iid');
  const overrideDir = mkdtempSync(join(tmpdir(), 'timon-up-'));
  const overrideFile = join(overrideDir, 'image-override.yml');
  try {
    let dockerBin = DOCKER_BIN;
    try { dockerBin = getHost().bin('docker'); } catch { /* keep fallback */ }
    const tag = p24ImageTag(service, plan.sha);
    const build = await runBinary(
      dockerBin,
      ['buildx', 'build', '--load', '--network', 'host', '--iidfile', iidFile, '-t', tag, '-'],
      { input: built.tar, cwd: repoDir, timeoutMs: 15 * 60_000 },
    );
    if (build.code !== 0) {
      const detail = clean(build.stderr.toString('utf8')).slice(-1500) || `code ${build.code}`;
      return fail(`build of ${service} failed: ${detail}`);
    }
    const iid = await readIidFile(iidFile);
    if (!iid) return fail(`build of ${service} wrote no image id`);
    // Do not retag the compose default here: a stale or parallel build must not
    // reach a container through a shared stack tag. Pin the iid via override for up.
    if (currentMergeGeneration(repoDir) !== plan.generation) {
      return fail(`a newer merge landed for ${repoDir}; this approved deploy was aborted before up`);
    }
    const runtime = await runtimeDigestOf(repoDir, plan.project, plan.composePath, plan.services);
    if (runtime !== plan.runtimeDigest) {
      return fail('the live Compose runtime model no longer matches the approval');
    }
    if (sha256(plan.runtimeModel) !== plan.runtimeDigest) {
      return fail('the approved Compose runtime model no longer matches its digest');
    }
    if (!(await checkoutIsAt(repoDir, plan.sha))) {
      return fail(`the checkout is no longer merge ${plan.sha.slice(0, 8)}`);
    }
    // Last generation read before up: after runtime + checkout awaits.
    if (currentMergeGeneration(repoDir) !== plan.generation) {
      return fail(`a newer merge landed for ${repoDir}; this approved deploy was aborted before up`);
    }
    // Apply the exact approved model bytes (never re-read live compose / .env),
    // plus a generated override that sets image to this build's iid only.
    // COMPOSE_DISABLE_ENV_FILE after scrub: hashed model already has resolved
    // values; Compose v2 must not load the project .env on this up.
    writeFileSync(
      overrideFile,
      `services:\n  ${service}:\n    image: ${JSON.stringify(iid)}\n`,
    );
    const upEnv = deployChildEnv();
    upEnv.COMPOSE_DISABLE_ENV_FILE = '1';
    const up = await runBinary(
      dockerBin,
      [
        'compose', '-p', plan.project,
        '--project-directory', repoDir,
        '-f', '-',
        '-f', overrideFile,
        'up', '-d', '--no-build', '--pull', 'never', '--no-deps', service,
      ],
      { input: plan.runtimeModel, cwd: repoDir, env: upEnv, timeoutMs: 15 * 60_000 },
    );
    if (up.code !== 0) {
      const detail = clean(up.stderr.toString('utf8')).slice(-1500) || `code ${up.code}`;
      return fail(`up of ${service} failed: ${detail}`);
    }
    const running = await containerImageIds(plan.project, plan.composePath, service, repoDir);
    if (!running) {
      return {
        kind: 'not_verified',
        message: `image of ${service} was not verified (container id unreadable)`,
      };
    }
    // A confirmed mismatch on any readable replica wins over an unreadable one.
    if (running.images.some((img) => img !== iid)) {
      return fail(`container image of ${service} does not match the built image id`);
    }
    if (running.anyStopped) {
      return fail(`a container of ${service} is not running after up`);
    }
    if (running.anyUnreadable) {
      return {
        kind: 'not_verified',
        message: `image of ${service} was not verified (container id unreadable)`,
      };
    }
    // Retag only after every replica verified, while this generation is still current
    // and while the caller still holds the per-Compose-project lock.
    if (currentMergeGeneration(repoDir) !== plan.generation) {
      return fail(`a newer merge landed for ${repoDir}; this approved deploy was aborted`);
    }
    const imageRef = composeImageRef(plan.project, service, plan.runtimeModel);
    const retag = await runBinary(
      dockerBin,
      ['image', 'tag', iid, imageRef],
      { cwd: repoDir, timeoutMs: 60_000, env: deployChildEnv() },
    );
    if (retag.code !== 0) {
      const detail = clean(retag.stderr.toString('utf8')).slice(-800) || `code ${retag.code}`;
      return {
        kind: 'not_verified',
        message: `verified image of ${service} could not be tagged as ${imageRef}: ${detail}`,
      };
    }
    return { kind: 'ok', message: '' };
  } finally {
    rmSync(iidDir, { recursive: true, force: true });
    rmSync(overrideDir, { recursive: true, force: true });
  }
}

/**
 * Build + up each approved service. A `not_verified` image check continues with
 * the remaining services; a hard `failed` stops and names the services skipped.
 */
export function rebuildServices(
  repoDir: string,
  task: TaskRow,
  plan: DeployPlan,
  done: () => void,
): void {
  // The per-project lock is taken by handleMergeDeploy around this call.
  console.log(`[deploy] deploy of ${plan.services.join(', ')} after person approval (merge ${plan.sha.slice(0, 8)}, git objects of ${repoDir})`);
  void (async () => {
    for (let i = 0; i < plan.services.length; i++) {
      const service = plan.services[i]!;
      const result = await deployServiceFromGit(repoDir, service, plan);
      if (result.kind !== 'ok') {
        const why = clean(result.message);
        const remaining = plan.services.slice(i + 1);
        console.error(`[deploy] deploy of ${service} failed: ${why}`);
        if (result.kind === 'not_verified') {
          const continuing = remaining.length ? remaining.join(', ') : 'none';
          const skipNote = remaining.length
            ? ` Continuing with: ${remaining.join(', ')}.`
            : '';
          notifyUser(
            `Deploy not verified: ${service}`,
            `The Docker deploy of service \`${service}\` after merge ${plan.sha.slice(0, 8)} ` +
              `("${task.title}") completed up but the running image was not verified.\n\n${why}.${skipNote}\n\n` +
              manualHint(repoDir, plan.services, plan.project),
            {
              taskId: task.id,
              message: daemonMessage('deploy_rebuild_not_verified', {
                service, sha: plan.sha.slice(0, 8), title: task.title, output: why, dir: repoDir,
                project: plan.project, continuing,
              }),
            },
          );
          continue;
        }
        const skippedList = remaining.length ? remaining.join(', ') : 'none';
        const skipped = remaining.length
          ? `\n\nSkipped (not attempted): ${remaining.join(', ')}.`
          : '';
        if (remaining.length) {
          console.error(`[deploy] skipped after failure of ${service}: ${remaining.join(', ')}`);
        }
        notifyUser(
          `Deploy failed: ${service}`,
          `The Docker deploy of service \`${service}\` after merge ${plan.sha.slice(0, 8)} ` +
            `("${task.title}") failed.\n\n${why}${skipped}\n\n${manualHint(repoDir, plan.services, plan.project)}`,
          {
            taskId: task.id,
            message: daemonMessage('deploy_rebuild_failed', {
              service, sha: plan.sha.slice(0, 8), title: task.title, output: why, dir: repoDir,
              project: plan.project, skipped: skippedList,
            }),
          },
        );
        return;
      }
      console.log(`[deploy] service \`${service}\` built from git objects + restarted (merge ${plan.sha.slice(0, 8)})`);
      notifyUser(
        `Deploy: \`${service}\` rebuilt ✅`,
        `Merge ${plan.sha.slice(0, 8)} ("${task.title}") changed \`${service}\` → image ` +
          `built from committed context files and restarted after your approval. The change is live.`,
        { taskId: task.id, message: daemonMessage('deploy_rebuilt', { service, sha: plan.sha.slice(0, 8), title: task.title }) },
      );
    }
  })().catch((err: unknown) => {
    console.error(`[deploy] deploy could not run: ${clean((err as Error).message)}`);
  }).finally(() => {
    done();
  });
}

/**
 * Pure gate: a rebuild runs only when the hook is enabled AND a person
 * approved. Injectable so tests never start docker.
 */
export async function rebuildAfterApproval(opts: {
  enabled: boolean;
  services: readonly string[];
  askPerson: () => Promise<boolean>;
  rebuild: (service: string) => void;
}): Promise<void> {
  if (!opts.enabled) return;
  if (opts.services.length === 0) return;
  if (!(await opts.askPerson())) {
    console.log('[deploy] person refused or did not approve the rebuild — no build started');
    return;
  }
  for (const service of opts.services) opts.rebuild(service);
}

export type DeployHookPorts = {
  isEnabled: () => boolean;
  askPerson: (ctx: {
    missionId: string;
    task: TaskRow;
    sha: string;
    services: string[];
    repoDir: string;
    contextDigests: Readonly<Record<string, string>>;
    runtimeDigest: string;
    project: string;
  }) => Promise<boolean>;
  changedFiles: (repoDir: string, sha: string) => Promise<string[]>;
  checkoutIsAt: (repoDir: string, sha: string) => Promise<boolean>;
  preparePlan: (repoDir: string, sha: string, services: readonly string[], generation: number) => Promise<DeployPlan | string>;
  runtimeDigestOf: (repoDir: string, project: string, composePath: string, services: readonly string[]) => Promise<string | null>;
  contextDigestsOf: (repoDir: string, sha: string, services: readonly string[]) => Promise<Record<string, string> | null>;
  mergeGeneration: (repoDir: string) => number;
  deployServices: (repoDir: string, task: TaskRow, plan: DeployPlan, done: () => void) => void;
};

/** Production approval card. Exported so tests call this path, not a copy. */
export async function defaultAskPerson(ctx: {
  missionId: string;
  task: TaskRow;
  sha: string;
  services: string[];
  repoDir: string;
  contextDigests: Readonly<Record<string, string>>;
  runtimeDigest: string;
  project: string;
}): Promise<boolean> {
  const decision = await requestPermission({
    mission_id: ctx.missionId,
    agent: ctx.task.agent_name,
    tool_name: 'deploy_rebuild',
    input: {
      services: ctx.services,
      sha: ctx.sha,
      title: ctx.task.title,
      repo: ctx.repoDir,
      project: ctx.project,
      context_digests: Object.fromEntries(
        Object.entries(ctx.contextDigests).map(([k, v]) => [k, v.slice(0, 16)]),
      ),
      runtime_digest: ctx.runtimeDigest.slice(0, 16),
      message: `Rebuild ${ctx.services.join(', ')} in Compose project "${ctx.project}" after merge ${ctx.sha.slice(0, 8)} ("${ctx.task.title}")?`,
    },
    tool_use_id: `deploy-rebuild-${ctx.missionId}-${ctx.sha.slice(0, 12)}-${randomUUID().slice(0, 8)}`,
  });
  return decision.behavior === 'allow';
}

const defaultPorts: DeployHookPorts = {
  // A witness daemon (temporary home, test runner, TIMON_NO_CONTAINERS) has no
  // `containers` capability and must not rebuild the real installation's containers (#1169).
  isEnabled: () => Boolean(getHost().containers) && settingBool('TIMON_DEPLOY_HOOK_ENABLED'),
  askPerson: defaultAskPerson,
  changedFiles: gitChangedFiles,
  checkoutIsAt,
  // Production passes the trusted daemon setting; prepareDeployPlan refuses when unset.
  preparePlan: (repoDir, sha, services, generation) =>
    prepareDeployPlan(repoDir, sha, services, generation, trustedComposeProject() ?? ''),
  runtimeDigestOf,
  contextDigestsOf,
  mergeGeneration: currentMergeGeneration,
  deployServices: rebuildServices,
};

/**
 * Handle one completed merge mission. Exported for tests with an injected
 * runner — production goes through `startDeployHook` → these defaults.
 */
export async function handleMergeDeploy(
  missionId: string,
  ports: DeployHookPorts = defaultPorts,
): Promise<void> {
  if (handled.has(missionId)) return;
  const task = dbApi.getTaskByMission(missionId);
  if (!task || task.type !== 'merge' || task.status !== 'DONE') return;
  const sha = task.merged_commit_sha;
  if (!sha) return;
  if (Date.now() - (task.updated_at ?? 0) > 10 * 60_000) return;
  handled.add(missionId);

  const repoDir = loadConfig(task.agent_name).cwd;
  if (!repoDir || !existsSync(repoDir)) {
    console.warn(`[deploy] repo not found for task ${task.id} (cwd=${repoDir}) — skip`);
    return;
  }

  const changed = await ports.changedFiles(repoDir, sha);
  if (changed.length === 0) return;
  const { services, notifyDirs } = servicesForChanges(changed);
  const hasCompose = composeFile(repoDir) !== null;
  const rebuildable = hasCompose ? services : [];

  if (notifyDirs.length) {
    console.log(`[deploy] merge ${sha.slice(0, 8)} touched ${notifyDirs.join(', ')}/ → restart notice`);
    const notice = restartRequiredNotice(sha, task.title, notifyDirs);
    notifyUser(notice.title, notice.body, { taskId: task.id, message: notice.message });
  }

  // Claim a generation only for the merge the checkout is still at. A late older
  // mission (checkout already at a newer merge) returns without bumping and
  // without a card — so it cannot invalidate the newer approval (C10-2). A slow
  // older handler that resumes after a newer card opened also sees the newer
  // HEAD and returns without bumping (keeps the C9-2 guarantee).
  if (!(await ports.checkoutIsAt(repoDir, sha))) {
    console.warn(`[deploy] ${repoDir} is not at merge ${sha.slice(0, 8)} — no generation bump, no card`);
    return;
  }
  const generation = bumpMergeGeneration(repoDir);

  let plan: DeployPlan | null = null;
  await rebuildAfterApproval({
    enabled: ports.isEnabled(),
    // One logical rebuild for the whole plan; deployServices walks every service.
    services: rebuildable.length ? [rebuildable[0]!] : [],
    askPerson: async () => {
      if (currentMergeGeneration(repoDir) !== generation) return false;
      const prepared = await ports.preparePlan(repoDir, sha, rebuildable, generation);
      if (typeof prepared === 'string') {
        const why = clean(prepared);
        console.warn(`[deploy] no plan for merge ${sha.slice(0, 8)}: ${why} — no card, no build`);
        notifyUser(
          `Rebuild not offered: ${rebuildable.join(', ')}`,
          `Merge ${sha.slice(0, 8)} ("${task.title}") cannot be rebuilt from its commit: ${why}. ` +
            manualHint(repoDir, rebuildable, trustedComposeProject() ?? '<TIMON_COMPOSE_PROJECT>'),
          { taskId: task.id },
        );
        return false;
      }
      if (!(await ports.checkoutIsAt(repoDir, sha))) {
        console.warn(`[deploy] ${repoDir} is not at merge ${sha.slice(0, 8)} before the card — no card`);
        notifyUser(
          `Rebuild not offered: ${rebuildable.join(', ')}`,
          `The checkout in ${repoDir} is not merge ${sha.slice(0, 8)} ("${task.title}"), so no rebuild card was shown. ` +
            manualHint(repoDir, rebuildable, prepared.project),
          { taskId: task.id },
        );
        return false;
      }
      plan = prepared;
      let go = false;
      try {
        if (!(await ports.askPerson({
          missionId,
          task,
          sha,
          services: rebuildable,
          repoDir,
          contextDigests: prepared.contextDigests,
          runtimeDigest: prepared.runtimeDigest,
          project: prepared.project,
        }))) return false;

        if (ports.mergeGeneration(repoDir) !== prepared.generation) {
          console.warn(`[deploy] a newer merge landed for ${repoDir} — approved deploy aborted`);
          notifyUser(
            `Rebuild not started: ${rebuildable.join(', ')}`,
            `A newer merge landed for ${repoDir} before the approved rebuild of ${sha.slice(0, 8)} ("${task.title}") could start. ` +
              manualHint(repoDir, rebuildable, prepared.project),
            { taskId: task.id },
          );
          return false;
        }

        const runtimeNow = await ports.runtimeDigestOf(
          repoDir, prepared.project, prepared.composePath, prepared.services,
        );
        const contextsNow = await ports.contextDigestsOf(repoDir, sha, prepared.services);
        const sameRuntime = runtimeNow === prepared.runtimeDigest;
        const sameContexts = !!contextsNow
          && prepared.services.every((s) => contextsNow[s] === prepared.contextDigests[s]);
        go = sameRuntime && sameContexts && await ports.checkoutIsAt(repoDir, sha)
          && ports.mergeGeneration(repoDir) === prepared.generation;
        if (go) return true;
        console.warn(`[deploy] ${repoDir} is no longer at merge ${sha.slice(0, 8)} or its digests changed — no build started`);
        notifyUser(
          `Rebuild not started: ${rebuildable.join(', ')}`,
          `The checkout in ${repoDir} is no longer merge ${sha.slice(0, 8)} ("${task.title}"), or the runtime / ` +
            `context digests made for the card no longer match, so the approved rebuild did not start. ` +
            manualHint(repoDir, rebuildable, prepared.project),
          { taskId: task.id },
        );
        return false;
      } finally {
        if (!go) plan = null;
      }
    },
    rebuild: () => {
      if (!plan) return;
      // Lock by Compose project so two checkouts of the same stack serialize.
      const lockKey = plan.project;
      if (repoInFlight.has(lockKey)) {
        // Keep only the newest approval; it runs after the lock is released.
        pendingByRepo.set(lockKey, { task, plan, repoDir });
        console.log(`[deploy] a deploy for project ${lockKey} is already running — queued newest approval`);
        return;
      }
      repoInFlight.add(lockKey);
      const run = (nextTask: TaskRow, nextPlan: DeployPlan, nextRepo: string): void => {
        ports.deployServices(nextRepo, nextTask, nextPlan, () => {
          const queued = pendingByRepo.get(lockKey);
          pendingByRepo.delete(lockKey);
          if (queued) {
            run(queued.task, queued.plan, queued.repoDir);
            return;
          }
          repoInFlight.delete(lockKey);
        });
      };
      run(task, plan, repoDir);
    },
  });
}

/** The notice a merge that touched unmapped folders posts, with this machine's restart line. */
export function restartRequiredNotice(sha: string, title: string, dirs: readonly string[]): {
  title: string; body: string; message: ReturnType<typeof daemonMessage>;
} {
  const cmds = `  ${restartLine()}`;
  return {
    title: `Orchestrator restart required`,
    body: `Merge ${sha.slice(0, 8)} ("${title}") changed \`${dirs.join('/`, `')}/\` — ` +
      `not deployed until the orchestrator restarts.\n\n` +
      `When you can (it stops the missions in flight):\n${cmds}`,
    message: daemonMessage('orchestrator_restart_required', {
      sha: sha.slice(0, 8), title, dirs: dirs.join('/`, `'), commands: cmds,
    }),
  };
}

export function startDeployHook(): () => void {
  const onBusEvent = (ev: BusEvent) => {
    if (ev.kind !== 'mission_complete' || ev.status !== 'completed') return;
    handleMergeDeploy(ev.missionId).catch((err) =>
      console.error(`[deploy] handler error for ${ev.missionId}: ${clean((err as Error).message)}`),
    );
  };
  bus.on('event', onBusEvent);
  console.log(`[deploy] post-merge deploy-hook started (docker=${DOCKER_BIN}, off by default, person approval required when enabled)`);
  return () => void bus.off('event', onBusEvent);
}
