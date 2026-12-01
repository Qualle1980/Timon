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
  | 'sid_forbidden' | 'sid_malformed' | 'too_large' | 'wire_malformed' | 'ro_under_rw' | 'path_encoding'
  | 'frame_truncated';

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
  readonly mode: 'job' | 'job+write-guard' | 'job+low';
  readonly requestId: string; // [A-Za-z0-9:_-]{1,128}
  readonly program: string; readonly args: readonly string[]; readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly rw: readonly string[]; readonly ro: readonly string[];
  readonly capabilitySid: string | null; // required for 'job+write-guard', null for 'job' and 'job+low'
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
  if (run.mode !== 'job' && run.mode !== 'job+write-guard' && run.mode !== 'job+low') {
    fail('wire_malformed', 'unknown mode');
  }
  if (!REQUEST_ID.test(run.requestId)) fail('wire_malformed', 'requestId must match [A-Za-z0-9:_-]{1,128}');
  checkLimits(run.limits);
  if (run.mode === 'job+write-guard') {
    if (run.capabilitySid === null) fail('sid_malformed', "mode 'job+write-guard' needs a capability SID");
    if (run.rw.length === 0) fail('wire_malformed', "mode 'job+write-guard' needs at least one writable root");
  } else if (run.capabilitySid !== null) {
    fail('sid_malformed', run.mode === 'job+low'
      ? "mode 'job+low' takes no capability SID"
      : "mode 'job' takes no capability SID");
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
  // a child folder inherits the parent's write ACE. Mode 'job' and 'job+low'
  // guard no file and refuse this shape; under 'job+write-guard' the launcher
  // starts it only when the ro root holds the deny-write ACE
  // `timon-winfence acl --apply` sets for the capability SID
  // (native/timon-winfence/src/job.rs).
  if (run.mode === 'job' || run.mode === 'job+low') {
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
  const mode: WinfenceRun['mode'] = modeText === 'job' || modeText === 'job+write-guard' || modeText === 'job+low'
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

// Broker wire (P16b slice 5) ---------------------------------------------------

/**
 * What the hull (`timon-winfence client`) and the broker say over the pipe;
 * the same codec is native/timon-winfence/src/frame.rs, and both read
 * `__fixtures__/winfence-broker-frames-v1.bin`.
 *
 *   frame = u32 little-endian body length (1..65536), then the body
 *   body  = header NUL kind NUL (key NUL value NUL)* [ "data" NUL raw-bytes ]
 *
 * Each kind has a fixed key order and says whether raw data follows (a
 * `timon-winfence/1` run for `launch`, stdio bytes for stdin/stdout/stderr).
 * Nothing here is wired to a mission launch yet.
 */
export const WINFENCE_BROKER_HEADER = 'timon-winfence-broker/1';
export const WINFENCE_MAX_FRAME_BYTES = 64 * 1024;
/** Stdio bytes per frame the broker and the hull send. */
export const WINFENCE_MAX_CHUNK_BYTES = 32 * 1024;
const MAX_DETAIL_BYTES = 512;

export type WinfenceFrameKind =
  | 'probe' | 'launch' | 'resolve' | 'kill' | 'query' | 'reset' | 'stdin' | 'stdin-eof'
  | 'status' | 'job' | 'jobs' | 'error' | 'stdout' | 'stderr' | 'exit';

export type WinfenceFrame = {
  readonly kind: WinfenceFrameKind;
  readonly fields: ReadonlyArray<readonly [string, string]>;
  readonly data: Buffer | null;
};

type FrameSpec = { readonly keys: ReadonlyArray<readonly [string, 'one' | 'many' | 'optional']>; readonly data: boolean };

const FRAME_SPECS: Readonly<Record<WinfenceFrameKind, FrameSpec>> = {
  probe: { keys: [], data: false },
  launch: { keys: [['request', 'one']], data: true },
  resolve: { keys: [['request', 'one']], data: false },
  kill: { keys: [['request', 'one']], data: false },
  query: { keys: [], data: false },
  reset: { keys: [], data: false },
  stdin: { keys: [], data: true },
  'stdin-eof': { keys: [], data: false },
  // `low` (S10): absent on older brokers (= off). `outside` (P16d-11): the last
  // line of the broker's out-of-job log; absent on older brokers and while ready.
  status: { keys: [['state', 'one'], ['running', 'one'], ['known', 'one'], ['write-guard', 'one'], ['low', 'optional'], ['outside', 'optional']], data: false },
  // `empty` is optional so older brokers and the golden fixture still decode.
  job: { keys: [['request', 'one'], ['state', 'one'], ['code', 'one'], ['fresh', 'one'], ['empty', 'optional']], data: false },
  jobs: { keys: [['job', 'many']], data: false },
  error: { keys: [['code', 'one'], ['detail', 'one']], data: false },
  stdout: { keys: [], data: true },
  stderr: { keys: [], data: true },
  exit: { keys: [['code', 'one']], data: false },
};

/** The codes an `error` frame may carry: the contract's own, then the broker's. */
export const WINFENCE_BROKER_ERROR_CODES = Object.freeze([
  'path_relative', 'path_unc', 'path_device', 'path_stream', 'path_dotdot', 'path_trailing', 'path_short_name', 'path_nul',
  'protected_exposed', 'env_forbidden', 'limits_invalid', 'sid_forbidden', 'sid_malformed', 'too_large', 'wire_malformed',
  'ro_under_rw', 'path_encoding', 'frame_truncated', 'peer_refused', 'out_of_job', 'busy', 'write_guard_off', 'low_off',
  'launch_failed', 'not_attached', 'os_error',
] as const);
export type WinfenceBrokerErrorCode = (typeof WINFENCE_BROKER_ERROR_CODES)[number];

/** `low` on a status frame: absent on older brokers means off. */
export function winfenceStatusLow(frame: WinfenceFrame): 'on' | 'off' {
  const value = frame.fields.find(([key]) => key === 'low')?.[1];
  return value === 'on' ? 'on' : 'off';
}

/** Exit codes of the hull itself (native/timon-winfence/src/client.rs); any other code is the child's. */
export const WINFENCE_CLIENT_EXIT = Object.freeze({
  usage: 64, unavailable: 69, alreadyLaunched: 70, osError: 71, outcomeUnknown: 74, protocol: 76, refused: 77,
  invalidRequest: 78, launchFailed: 127,
});

const JOB_STATES: readonly string[] = ['unknown', 'running', 'exited', 'killed', 'failed'];
const U32_MAX = 0xffffffff;
const decimalOk = (v: string, max: number): boolean => /^(0|[1-9]\d{0,9})$/.test(v) && Number(v) <= max;
const CONTROL = /\p{Cc}/u;

function jobLineOk(line: string): boolean {
  const parts = line.split(' ');
  return parts.length === 3 && REQUEST_ID.test(parts[0]!) && JOB_STATES.includes(parts[1]!) && parts[1] !== 'unknown'
    && (parts[2] === '' || decimalOk(parts[2]!, U32_MAX));
}

function frameValueOk(kind: WinfenceFrameKind, key: string, v: string): boolean {
  if (key === 'request') return REQUEST_ID.test(v);
  switch (`${kind} ${key}`) {
    case 'status state': return v === 'ready' || v === 'out_of_job';
    case 'job state': return JOB_STATES.includes(v);
    case 'status running': case 'status known': return decimalOk(v, 65535);
    case 'status write-guard': case 'status low': return v === 'on' || v === 'off';
    case 'job fresh': case 'job empty': return v === 'yes' || v === 'no';
    case 'job code': return v === '' || decimalOk(v, U32_MAX);
    case 'exit code': return decimalOk(v, U32_MAX);
    case 'error code': return (WINFENCE_BROKER_ERROR_CODES as readonly string[]).includes(v);
    case 'error detail': case 'status outside': return Buffer.byteLength(v, 'utf8') <= MAX_DETAIL_BYTES && !CONTROL.test(v);
    case 'jobs job': return jobLineOk(v);
    default: return false;
  }
}

const isFrameKind = (k: string): k is WinfenceFrameKind => Object.hasOwn(FRAME_SPECS, k);

/** The rules decode applies, for encode too. */
function checkFrame(frame: WinfenceFrame): void {
  if (!isFrameKind(frame.kind)) fail('wire_malformed', 'unknown kind');
  const spec = FRAME_SPECS[frame.kind];
  let i = 0;
  for (const [key, count] of spec.keys) {
    let got = 0;
    while (i < frame.fields.length && frame.fields[i]![0] === key && (count === 'many' || got === 0)) {
      if (!frameValueOk(frame.kind, key, frame.fields[i]![1])) fail('wire_malformed', `${frame.kind} ${key}: value refused`);
      got++;
      i++;
    }
    if (count === 'one' && got !== 1) fail('wire_malformed', `${frame.kind}: expected ${key}`);
    if (count === 'optional' && got > 1) fail('wire_malformed', `${frame.kind}: repeated ${key}`);
  }
  if (i !== frame.fields.length) fail('wire_malformed', `${frame.kind}: unexpected field ${i}`);
  if (spec.data && (frame.data === null || frame.data.length === 0)) fail('wire_malformed', `${frame.kind} needs data`);
  if (!spec.data && frame.data !== null) fail('wire_malformed', `${frame.kind} takes no data`);
}

/** Length prefix and body, as the pipe carries it. */
export function encodeWinfenceFrame(frame: WinfenceFrame): Buffer {
  checkFrame(frame);
  const head = [WINFENCE_BROKER_HEADER, frame.kind, ...frame.fields.flat()].map((x) => `${x}\0`).join('');
  const parts: Uint8Array[] = [Buffer.from(head, 'utf8')];
  if (frame.data !== null) parts.push(Buffer.from('data\0'), frame.data);
  const bodyBytes = Buffer.concat(parts);
  if (bodyBytes.length > WINFENCE_MAX_FRAME_BYTES) fail('too_large', `${bodyBytes.length} bytes, limit ${WINFENCE_MAX_FRAME_BYTES}`);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(bodyBytes.length);
  return Buffer.concat([prefix, bodyBytes]);
}

/** The inverse of encode for one body; refuses any byte sequence encode would not write. */
export function decodeWinfenceFrameBody(bodyBytes: Uint8Array): WinfenceFrame {
  if (bodyBytes.length > WINFENCE_MAX_FRAME_BYTES) fail('too_large', `${bodyBytes.length} bytes, limit ${WINFENCE_MAX_FRAME_BYTES}`);
  const bytes = Buffer.from(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength);
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pos = 0;
  const nextField = (): string => {
    const end = bytes.indexOf(0, pos);
    if (end === -1) fail('wire_malformed', 'a field has no terminator');
    let text = '';
    try {
      text = utf8.decode(bytes.subarray(pos, end));
    } catch {
      fail('wire_malformed', 'not valid UTF-8');
    }
    pos = end + 1;
    return text;
  };
  if (nextField() !== WINFENCE_BROKER_HEADER) fail('wire_malformed', `the header is not ${WINFENCE_BROKER_HEADER}`);
  const kindText = nextField();
  const kind: WinfenceFrameKind = isFrameKind(kindText) ? kindText : fail('wire_malformed', 'unknown kind');
  const spec = FRAME_SPECS[kind];
  const fields: Array<[string, string]> = [];
  outer: for (const [key, count] of spec.keys) {
    for (;;) {
      if (pos >= bytes.length) break outer;
      const save = pos;
      const k = nextField();
      if (k !== key || ((count === 'one' || count === 'optional') && fields.some(([fk]) => fk === key))) {
        pos = save;
        break;
      }
      fields.push([k, nextField()]);
      if (count === 'one' || count === 'optional') break;
    }
  }
  let data: Buffer | null = null;
  if (spec.data) {
    if (nextField() !== 'data') fail('wire_malformed', `${kind} needs data`);
    data = Buffer.from(bytes.subarray(pos));
    pos = bytes.length;
  }
  if (pos !== bytes.length) fail('wire_malformed', 'bytes after the last field');
  const frame: WinfenceFrame = { kind, fields, data };
  checkFrame(frame);
  return frame;
}

/** Whole frames from a stream; `used` bytes were consumed, the rest is an incomplete tail. */
export function splitWinfenceFrames(stream: Uint8Array): { frames: WinfenceFrame[]; used: number } {
  const bytes = Buffer.from(stream.buffer, stream.byteOffset, stream.byteLength);
  const frames: WinfenceFrame[] = [];
  let at = 0;
  while (bytes.length - at >= 4) {
    const n = bytes.readUInt32LE(at);
    if (n === 0) fail('wire_malformed', 'an empty frame');
    if (n > WINFENCE_MAX_FRAME_BYTES) fail('too_large', `${n} bytes announced, limit ${WINFENCE_MAX_FRAME_BYTES}`);
    if (bytes.length - at - 4 < n) break;
    frames.push(decodeWinfenceFrameBody(bytes.subarray(at + 4, at + 4 + n)));
    at += 4 + n;
  }
  return { frames, used: at };
}

/** A whole stream that ended: a non-empty tail is frame_truncated. */
export function splitAllWinfenceFrames(stream: Uint8Array): WinfenceFrame[] {
  const { frames, used } = splitWinfenceFrames(stream);
  if (used !== stream.length) fail('frame_truncated', `${stream.length - used} bytes after the last whole frame`);
  return frames;
}

// The broker's ledger, mirrored (native/timon-winfence/src/ledger.rs) ----------

export const WINFENCE_LEDGER_CAPACITY = 256;

export type WinfenceJobState = 'running' | 'exited' | 'killed' | 'failed';
export type WinfenceJobEntry = {
  readonly state: WinfenceJobState;
  readonly code: number | null;
  /** Present when the broker reports job emptiness (`empty=yes|no` on the hull line). */
  readonly empty?: boolean;
};
export type WinfenceLedgerBegin =
  | { readonly kind: 'fresh' } | { readonly kind: 'known'; readonly entry: WinfenceJobEntry } | { readonly kind: 'busy' };

/**
 * What the broker remembers per request id: the reason `launch` is
 * idempotent. An id seen before is never started again; a lost answer is
 * resolved, never retried as a launch. A finished state never changes; when
 * full, the oldest finished entry goes; when all still run, `busy`.
 */
export class WinfenceBrokerLedger {
  private readonly entries = new Map<string, WinfenceJobEntry>(); // insertion order = oldest first

  begin(id: string): WinfenceLedgerBegin {
    const seen = this.entries.get(id);
    if (seen !== undefined) return { kind: 'known', entry: seen };
    if (this.entries.size >= WINFENCE_LEDGER_CAPACITY) {
      const finished = [...this.entries].find(([, e]) => e.state !== 'running');
      if (finished === undefined) return { kind: 'busy' };
      this.entries.delete(finished[0]);
    }
    this.entries.set(id, { state: 'running', code: null });
    return { kind: 'fresh' };
  }

  private finish(id: string, state: WinfenceJobState, code: number): void {
    if (this.entries.get(id)?.state === 'running') this.entries.set(id, { state, code });
  }

  exited(id: string, code: number): void { this.finish(id, 'exited', code); }
  killed(id: string, code: number): void { this.finish(id, 'killed', code); }
  failed(id: string, code: number): void { this.finish(id, 'failed', code); }

  /** null: the broker never saw the id (the launch never arrived; starting it is safe). */
  resolve(id: string): WinfenceJobEntry | null { return this.entries.get(id) ?? null; }

  get running(): number { return [...this.entries.values()].filter((e) => e.state === 'running').length; }
  get known(): number { return this.entries.size; }
}

/** The hull's launch answer was lost, or is not an answer to this launch: ask `resolve(requestId)`. */
export class LaunchOutcomeUnknownError extends Error {
  readonly requestId: string;
  constructor(requestId: string, detail: string) {
    super(`the outcome of launch ${requestId} is unknown (${detail}): resolve it, never launch it again blindly`);
    this.name = 'LaunchOutcomeUnknownError';
    this.requestId = requestId;
  }
}

export type WinfenceLaunchAnswer =
  | { readonly kind: 'attached' }
  | { readonly kind: 'known'; readonly entry: WinfenceJobEntry }
  | { readonly kind: 'refused'; readonly code: WinfenceBrokerErrorCode; readonly detail: string };

const fieldOf = (frame: WinfenceFrame, key: string): string => frame.fields.find(([k]) => k === key)?.[1] ?? '';

/** Reads the broker's answer to `launch requestId`; no answer, or another one, is an unknown outcome. */
export function readWinfenceLaunchAnswer(answer: WinfenceFrame | undefined, requestId: string): WinfenceLaunchAnswer {
  if (answer === undefined) throw new LaunchOutcomeUnknownError(requestId, 'no answer');
  if (answer.kind === 'error') {
    return { kind: 'refused', code: fieldOf(answer, 'code') as WinfenceBrokerErrorCode, detail: fieldOf(answer, 'detail') };
  }
  if (answer.kind !== 'job' || fieldOf(answer, 'request') !== requestId) {
    throw new LaunchOutcomeUnknownError(requestId, `answer ${answer.kind} for ${fieldOf(answer, 'request') || 'no request'}`);
  }
  if (fieldOf(answer, 'fresh') === 'yes') return { kind: 'attached' };
  const state = fieldOf(answer, 'state');
  if (state === 'unknown') throw new LaunchOutcomeUnknownError(requestId, 'the broker names no job');
  const code = fieldOf(answer, 'code');
  return { kind: 'known', entry: { state: state as WinfenceJobState, code: code === '' ? null : Number(code) } };
}
