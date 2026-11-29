/**
 * The Windows fence contract (P16b slice 1): what Timon hands the Windows
 * launcher (`native/timon-winfence`, later slices), and the checks it passes
 * before any native call. One wire format, one spelling per path.
 *
 * Pure on purpose: no file system, no processes, no host state. Every path is
 * read with `win32` from node:path, so the answers are the same on Linux CI
 * and on Windows. The launcher checks again; this module makes sure Timon
 * never asks it for something that opens the fence.
 *
 * Paths are compared as strings. The caller hands in final paths (junctions,
 * symlinks and mount points already resolved); the launcher must resolve each
 * root again with the final-path API and refuse a root that is or crosses a
 * reparse point, since string checks here cannot see one.
 */
import { createHmac } from 'node:crypto';
import { win32 } from 'node:path';

export const WINFENCE_WIRE_HEADER = 'timon-winfence/1';
export const WINFENCE_MAX_REQUEST_BYTES = 64 * 1024;

export type WinfenceContractCode =
  | 'path_relative' | 'path_unc' | 'path_device' | 'path_stream' | 'path_dotdot' | 'path_trailing'
  | 'path_short_name' | 'path_nul' | 'protected_exposed' | 'env_forbidden' | 'limits_invalid'
  | 'sid_forbidden' | 'sid_malformed' | 'too_large' | 'wire_malformed' | 'ro_under_rw' | 'path_encoding';

export class WinfenceContractError extends Error {
  readonly code: WinfenceContractCode;
  readonly detail: string;
  constructor(code: WinfenceContractCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'WinfenceContractError';
    this.code = code;
    this.detail = detail;
  }
}

export type WinfenceJobLimits = {
  readonly jobMemoryBytes: number | null; // null = no memory limit
  readonly activeProcesses: number; // 1..1024
  readonly killOnClose: true; readonly allowBreakaway: false; readonly killAtMemoryLimit: true;
  readonly pollMs: number; // 500..10000
};

export type WinfenceRun = {
  readonly mode: 'job' | 'job+write-guard';
  readonly requestId: string; // [A-Za-z0-9:_-]{1,128}
  readonly program: string; readonly args: readonly string[]; readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly rw: readonly string[]; readonly ro: readonly string[];
  readonly capabilitySid: string | null; // required for 'job+write-guard', null for 'job'
  readonly limits: WinfenceJobLimits;
};

const fail = (code: WinfenceContractCode, detail: string): never => {
  throw new WinfenceContractError(code, detail);
};

// Paths ----------------------------------------------------------------------

const DRIVE_ROOT = /^[A-Za-z]:\\/;
// Windows also reserves COM/LPT with the superscript digits ¹ ² ³.
const RESERVED_DEVICE = /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(\s*\..*)?$/is; // s: an extension with U+2028 is still an extension
/** A lone UTF-16 surrogate: UTF-8 encoding would turn it into U+FFFD, so the
 *  bytes on the wire would name another path than the one checked. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** At most this many rw and this many ro roots: the overlap checks compare pairs. */
export const WINFENCE_MAX_ROOTS = 64;
const SHORT_NAME = /~\d/;

/** Backslashes, upper-case drive letter, no repeated or trailing separator except the root's. */
export function normalizeWinPath(path: string): string {
  let out = path.replace(/\//g, win32.sep).replace(/\\{2,}/g, win32.sep);
  if (/^[a-z]:/.test(out)) out = out[0]!.toUpperCase() + out.slice(1);
  if (out.length > 3 && out.endsWith(win32.sep)) out = out.slice(0, -1);
  return out;
}

/**
 * Why a path cannot cross the wire, or null. Only an absolute drive path
 * ("C:\...") is accepted; each other form has its own code, so the caller
 * can say what to fix.
 */
export function winfencePathProblem(path: string): WinfenceContractCode | null {
  if (path.includes('\0')) return 'path_nul';
  if (LONE_SURROGATE.test(path)) return 'path_encoding';
  const slashed = path.replace(/\//g, win32.sep);
  if (/^\\\\[?.]\\/.test(slashed) || slashed.startsWith('\\??\\')) return 'path_device';
  if (slashed.startsWith('\\\\')) return 'path_unc';
  if (!DRIVE_ROOT.test(slashed) || !win32.isAbsolute(slashed)) return 'path_relative';
  if (slashed.indexOf(':', 2) !== -1) return 'path_stream';
  const segments = normalizeWinPath(slashed).slice(3).split(win32.sep).filter((s) => s !== '');
  for (const segment of segments) {
    if (segment === '..') return 'path_dotdot';
    if (RESERVED_DEVICE.test(segment)) return 'path_device';
    if (segment.endsWith('.') || segment.endsWith(' ')) return 'path_trailing';
    if (SHORT_NAME.test(segment)) return 'path_short_name';
  }
  return null;
}

/**
 * Windows compares names case-insensitively, one UTF-16 unit at a time with
 * its upcase table (paths on NTFS, environment names alike). A character whose
 * JavaScript upper case is longer (ß -> SS, ᾀ -> ἈΙ) gets its own key, NUL
 * fenced, from that upper case: ᾀ and ᾈ (which NTFS maps together) match each
 * other, but never the plain letters, so C:\Straße and C:\STRASSE, or SEßION
 * and SESSION, stay apart. NUL never occurs in a valid name.
 */
export function winFold(text: string): string {
  return [...text].map((c) => { const u = c.toUpperCase(); return u.length === c.length ? u : `\0${u}\0`; }).join('');
}

const winKey = (path: string): string => winFold(normalizeWinPath(path));

/** True when `child` is `parent` or beneath it. A path with a problem is beneath nothing. */
export function isUnderWinPath(child: string, parent: string): boolean {
  if (winfencePathProblem(child) !== null || winfencePathProblem(parent) !== null) return false;
  const c = winKey(child);
  const p = winKey(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith(win32.sep) ? p : p + win32.sep);
}

/**
 * The writable roots that would let a mission write a protected path: equal
 * to one, inside one, or containing one. Fails closed: a root or protected
 * path that cannot be judged (any path problem) counts as exposed.
 */
export function protectedPathsExposed(rw: readonly string[], protectedPaths: readonly string[]): string[] {
  const unjudgeable = protectedPaths.some((p) => winfencePathProblem(p) !== null);
  return rw.filter((root) => unjudgeable || winfencePathProblem(root) !== null
    || protectedPaths.some((p) => isUnderWinPath(root, p) || isUnderWinPath(p, root)));
}

// Environment ----------------------------------------------------------------

/** Never passed to a fenced child; an entry ending in `*` is a prefix. The launcher sets TEMP/TMP itself. */
export const WINFENCE_ENV_NEVER: readonly string[] = Object.freeze([
  'TIMON_HOME', 'TIMON_DAEMON_TOKEN', 'TIMON_VAULT_*', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP',
]);

function isNeverEnv(name: string): boolean {
  const upper = winFold(name);
  return WINFENCE_ENV_NEVER.some((entry) => (entry.endsWith('*') ? upper.startsWith(entry.slice(0, -1)) : upper === entry));
}

const ENV_NAME = /^[^=\0]+$/;
/** An env name as an error may show it: a plain short name, else only its
 *  length. A misused key ("NAME=secret") must never reach a log. */
const shownEnvName = (name: string): string =>
  (/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) ? name : `a variable name of ${name.length} characters`);

/** `__proto__` would be lost on a plain object, so decode could not give it back. */
const envNameOk = (name: string): boolean => ENV_NAME.test(name) && name !== '__proto__';

/**
 * The child's environment: allowlisted names and prefixes from `env`, then
 * `forced` on top. Names compare case-insensitively. A NEVER name, an invalid
 * name or a value with a NUL is dropped and reported in `dropped` when the
 * allowlist or `forced` asked for it.
 */
export function winfenceEnv(
  env: Readonly<Record<string, string | undefined>>,
  allow: { names: readonly string[]; prefixes: readonly string[] },
  forced: Readonly<Record<string, string>>,
): { env: Record<string, string>; dropped: string[] } {
  const names = new Set(allow.names.map((n) => winFold(n)));
  const prefixes = allow.prefixes.map((p) => winFold(p));
  const out = new Map<string, [string, string]>(); // upper-cased name -> [spelling, value]
  const dropped: string[] = [];
  const offer = (name: string, value: string): void => {
    if (isNeverEnv(name) || !envNameOk(name) || value.includes('\0') || LONE_SURROGATE.test(name) || LONE_SURROGATE.test(value)) {
      dropped.push(name);
      return;
    }
    out.set(winFold(name), [name, value]);
  };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = winFold(name);
    if (!names.has(upper) && !prefixes.some((p) => upper.startsWith(p))) continue;
    if (out.has(upper)) {
      dropped.push(name); // a second spelling of one Windows name: the first one stays
      continue;
    }
    offer(name, value);
  }
  for (const [name, value] of Object.entries(forced)) {
    out.delete(winFold(name));
    offer(name, value);
  }
  return { env: Object.fromEntries([...out.values()]), dropped };
}

// SIDs -----------------------------------------------------------------------

/** Only the shape capabilitySidFor writes: S-1-5-21 and four sub-authorities.
 *  Any other SID (INTERACTIVE S-1-5-4, a service or logon SID, a well-known
 *  group) is an existing principal whose ACEs would satisfy the write check. */
const SID_SHAPE = /^S-1-5-21(-(0|[1-9]\d{0,9})){4}$/;

function sidProblem(sid: string): WinfenceContractCode | null {
  if (isForbiddenRestrictingSid(sid)) return 'sid_forbidden';
  if (!SID_SHAPE.test(sid)) return 'sid_malformed';
  if (sid.split('-').slice(3).some((p) => Number(p) > 0xffffffff)) return 'sid_malformed';
  return null;
}

/**
 * SIDs that nearly every token holds (Everyone, Authenticated Users, Users,
 * any logon session, SYSTEM, Administrators): as a restricting SID they would
 * let the child write wherever that group can, so the write guard would be void.
 */
export function isForbiddenRestrictingSid(sid: string): boolean {
  const s = sid.toUpperCase();
  return ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-18', 'S-1-5-32-544'].includes(s) || s.startsWith('S-1-5-5-');
}

/**
 * A capability SID per install and scope: HMAC-SHA256 of the scope under the
 * install secret, first 16 bytes as four sub-authorities. Deterministic, so
 * ACL entries written at setup still match at launch.
 */
export function capabilitySidFor(installSecretHex: string, scope: string): string {
  if (!/^(?:[0-9a-fA-F]{2}){16,}$/.test(installSecretHex)) fail('sid_malformed', 'the install secret must be at least 16 bytes of hex');
  // Two scopes that UTF-8 encodes alike would share one SID and each other's ACEs.
  if (LONE_SURROGATE.test(scope)) fail('sid_malformed', 'the scope holds a lone UTF-16 surrogate');
  const digest = createHmac('sha256', Buffer.from(installSecretHex, 'hex')).update(`timon-winfence/capability\0${scope}`).digest();
  const subs = [0, 4, 8, 12].map((offset) => digest.readUInt32BE(offset));
  return `S-1-5-21-${subs.join('-')}`;
}

// Request checks -------------------------------------------------------------

const REQUEST_ID = /^[A-Za-z0-9:_-]{1,128}$/;
const isInt = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max;

function checkLimits(limits: WinfenceJobLimits): void {
  const l = limits as unknown as Record<string, unknown>;
  if (l['killOnClose'] !== true || l['allowBreakaway'] !== false || l['killAtMemoryLimit'] !== true) {
    fail('limits_invalid', 'killOnClose, killAtMemoryLimit must be true and allowBreakaway false');
  }
  if (l['jobMemoryBytes'] !== null && !isInt(l['jobMemoryBytes'], 1, Number.MAX_SAFE_INTEGER)) {
    fail('limits_invalid', 'jobMemoryBytes must be null or a positive integer');
  }
  if (!isInt(l['activeProcesses'], 1, 1024)) fail('limits_invalid', 'activeProcesses must be 1..1024');
  if (!isInt(l['pollMs'], 500, 10000)) fail('limits_invalid', 'pollMs must be 500..10000');
}

function checkPath(what: string, path: string): void {
  const problem = winfencePathProblem(path);
  if (problem !== null) fail(problem, `${what}: ${JSON.stringify(path)}`);
}

/** Everything but the protected paths and the size; shared by encode and decode. */
function checkRun(run: WinfenceRun): void {
  if (run.mode !== 'job' && run.mode !== 'job+write-guard') fail('wire_malformed', 'unknown mode');
  if (!REQUEST_ID.test(run.requestId)) fail('wire_malformed', 'requestId must match [A-Za-z0-9:_-]{1,128}');
  checkLimits(run.limits);
  if (run.mode === 'job+write-guard') {
    if (run.capabilitySid === null) fail('sid_malformed', "mode 'job+write-guard' needs a capability SID");
    if (run.rw.length === 0) fail('wire_malformed', "mode 'job+write-guard' needs at least one writable root");
  } else if (run.capabilitySid !== null) {
    fail('sid_malformed', "mode 'job' takes no capability SID");
  }
  if (run.capabilitySid !== null) {
    const problem = sidProblem(run.capabilitySid);
    // The field is never repeated: whatever a caller put there stays out of logs.
    if (problem !== null) {
      fail(problem, problem === 'sid_forbidden'
        ? 'the capability SID is a group nearly every token holds'
        : 'the capability SID is not of the form S-1-5-21-a-b-c-d');
    }
  }
  if (run.rw.length > WINFENCE_MAX_ROOTS || run.ro.length > WINFENCE_MAX_ROOTS) {
    fail('too_large', `at most ${WINFENCE_MAX_ROOTS} rw and ${WINFENCE_MAX_ROOTS} ro roots`);
  }
  checkPath('program', run.program);
  checkPath('cwd', run.cwd);
  for (const p of run.rw) checkPath('rw', p);
  for (const p of run.ro) checkPath('ro', p);
  // A read-only root must stay read-only even beneath a writable one. On Windows
  // a child folder inherits the parent's write ACE. Mode 'job' guards no file
  // and refuses this shape; under 'job+write-guard' the launcher starts it only
  // when the ro root holds the deny-write ACE `timon-winfence acl --apply` sets
  // for the capability SID (native/timon-winfence/src/job.rs).
  if (run.mode === 'job') {
    for (const ro of run.ro) {
      const parent = run.rw.find((rw) => isUnderWinPath(ro, rw));
      if (parent !== undefined) fail('ro_under_rw', `read-only root ${ro} lies under writable root ${parent}`);
    }
  }
  if (![...run.rw, ...run.ro].some((root) => isUnderWinPath(run.cwd, root))) {
    fail('wire_malformed', 'cwd lies under no rw or ro root');
  }
  for (const arg of run.args) if (arg.includes('\0')) fail('wire_malformed', 'an argument holds a NUL character');
  for (const arg of run.args) if (LONE_SURROGATE.test(arg)) fail('wire_malformed', 'an argument holds a lone UTF-16 surrogate');
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(run.env)) {
    if (isNeverEnv(name)) fail('env_forbidden', `${shownEnvName(name)} is never passed to a fenced child`);
    if (!envNameOk(name) || typeof value !== 'string' || value.includes('\0') || LONE_SURROGATE.test(name) || LONE_SURROGATE.test(value)) {
      fail('env_forbidden', `invalid variable ${shownEnvName(name)}`);
    }
    if (seen.has(winFold(name))) fail('env_forbidden', `${shownEnvName(name)} appears twice (Windows names ignore case)`);
    seen.add(winFold(name));
  }
}

/** The same protected-path rule on both sides of the wire. */
function checkExposure(run: WinfenceRun, protectedPaths: readonly string[]): void {
  const exposed = protectedPathsExposed(run.rw, protectedPaths);
  if (exposed.length > 0) fail('protected_exposed', `writable roots expose a protected path: ${exposed.join(', ')}`);
}

const envSorted =(env: Readonly<Record<string, string>>): Array<[string, string]> =>
  Object.entries(env).sort(([a], [b]) => {
    const ka = winFold(a);
    const kb = winFold(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

// Wire format ----------------------------------------------------------------

/**
 * UTF-8, every field NUL-terminated: the header, then directive/value pairs in
 * a fixed order (mode, request, program, cwd, arg*, env*, rw*, ro*, cap,
 * job-memory, job-procs, poll-ms). Paths are written normalized.
 */
export function encodeWinfenceRun(run: WinfenceRun, protectedPaths: readonly string[]): Buffer {
  checkRun(run);
  checkExposure(run, protectedPaths);
  const fields: string[] = [WINFENCE_WIRE_HEADER,
    'mode', run.mode, 'request', run.requestId, 'program', normalizeWinPath(run.program), 'cwd', normalizeWinPath(run.cwd)];
  for (const arg of run.args) fields.push('arg', arg);
  for (const [name, value] of envSorted(run.env)) fields.push('env', `${name}=${value}`);
  for (const p of run.rw) fields.push('rw', normalizeWinPath(p));
  for (const p of run.ro) fields.push('ro', normalizeWinPath(p));
  fields.push('cap', run.capabilitySid ?? '',
    'job-memory', String(run.limits.jobMemoryBytes ?? 0),
    'job-procs', String(run.limits.activeProcesses),
    'poll-ms', String(run.limits.pollMs));
  const bytes = Buffer.from(fields.map((field) => `${field}\0`).join(''), 'utf8');
  if (bytes.length > WINFENCE_MAX_REQUEST_BYTES) fail('too_large', `${bytes.length} bytes, limit ${WINFENCE_MAX_REQUEST_BYTES}`);
  return bytes;
}

const WIRE_ORDER: ReadonlyArray<readonly [string, 'one' | 'many']> = [
  ['mode', 'one'], ['request', 'one'], ['program', 'one'], ['cwd', 'one'],
  ['arg', 'many'], ['env', 'many'], ['rw', 'many'], ['ro', 'many'],
  ['cap', 'one'], ['job-memory', 'one'], ['job-procs', 'one'], ['poll-ms', 'one'],
];

const DECIMAL = /^(0|[1-9]\d{0,15})$/;

/** The inverse of encodeWinfenceRun; refuses any byte sequence encode would not write. */
export function decodeWinfenceRun(bytes: Uint8Array, protectedPaths: readonly string[]): WinfenceRun {
  if (bytes.length > WINFENCE_MAX_REQUEST_BYTES) fail('too_large', `${bytes.length} bytes, limit ${WINFENCE_MAX_REQUEST_BYTES}`);
  if (bytes.length === 0 || bytes[bytes.length - 1] !== 0) fail('wire_malformed', 'the last field has no terminator');
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail('wire_malformed', 'not valid UTF-8');
  }
  const fields = text.slice(0, -1).split('\0');
  if (fields[0] !== WINFENCE_WIRE_HEADER) fail('wire_malformed', `the header is not ${WINFENCE_WIRE_HEADER}`);
  if ((fields.length - 1) % 2 !== 0) fail('wire_malformed', 'a directive without a value');
  const values = new Map<string, string[]>();
  let i = 1;
  for (const [directive, count] of WIRE_ORDER) {
    const got: string[] = [];
    while (i < fields.length && fields[i] === directive && (count === 'many' || got.length === 0)) {
      got.push(fields[i + 1]!);
      i += 2;
    }
    if (count === 'one' && got.length !== 1) fail('wire_malformed', `expected ${directive} at field ${i}`);
    values.set(directive, got);
  }
  if (i !== fields.length) fail('wire_malformed', `unexpected field ${i}`);
  const one = (d: string): string => values.get(d)![0]!;
  const many = (d: string): string[] => values.get(d)!;

  const modeText = one('mode');
  const mode: WinfenceRun['mode'] = modeText === 'job' || modeText === 'job+write-guard'
    ? modeText : fail('wire_malformed', 'unknown mode');
  const paths = [one('program'), one('cwd'), ...many('rw'), ...many('ro')];
  for (const p of paths) if (winfencePathProblem(p) === null && normalizeWinPath(p) !== p) fail('wire_malformed', `path not normalized: ${p}`);
  const env: Record<string, string> = {};
  const envNames: string[] = [];
  for (const [envIndex, pair] of many('env').entries()) {
    const eq = pair.indexOf('=');
    // Never the field itself: its value may be a credential.
    if (eq <= 0) fail('wire_malformed', `env field ${envIndex} has no name`);
    const name = pair.slice(0, eq);
    if (!envNameOk(name)) fail('env_forbidden', `invalid variable ${shownEnvName(name)}`);
    if (Object.hasOwn(env, name)) fail('wire_malformed', `env ${shownEnvName(name)} twice`);
    env[name] = pair.slice(eq + 1);
    envNames.push(name);
  }
  const upper = envNames.map((n) => winFold(n));
  for (let k = 1; k < upper.length; k++) if (!(upper[k - 1]! < upper[k]!)) fail('wire_malformed', 'env not sorted by upper-cased name');
  const num = (d: string): number => {
    const v = one(d);
    if (!DECIMAL.test(v)) fail('wire_malformed', `${d} is not a canonical number`);
    return Number(v);
  };
  const memory = num('job-memory');
  const cap = one('cap');
  const run: WinfenceRun = {
    mode, requestId: one('request'), program: one('program'), args: many('arg'), cwd: one('cwd'), env,
    rw: many('rw'), ro: many('ro'), capabilitySid: cap === '' ? null : cap,
    limits: { jobMemoryBytes: memory === 0 ? null : memory, activeProcesses: num('job-procs'),
      killOnClose: true, allowBreakaway: false, killAtMemoryLimit: true, pollMs: num('poll-ms') },
  };
  checkRun(run);
  checkExposure(run, protectedPaths);
  return run;
}
