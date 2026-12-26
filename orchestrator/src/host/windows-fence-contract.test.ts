/**
 * The Windows fence contract (P16b slice 1): everything Timon hands the
 * Windows launcher is checked here, in TypeScript, before any native call.
 * Pure logic: every path below is made up ("C:\TimonTest\...") and only read
 * through path.win32, so the answers are the same on Linux and on Windows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  capabilitySidFor, decodeWinfenceRun, encodeWinfenceRun, isForbiddenRestrictingSid, isUnderWinPath, normalizeWinPath,
  protectedPathsExposed, winFold, winfenceEnv, winfencePathProblem, WinfenceContractError, WINFENCE_ENV_NEVER,
  WINFENCE_MAX_REQUEST_BYTES, WINFENCE_MAX_ROOTS, WINFENCE_WIRE_HEADER, type WinfenceContractCode, type WinfenceRun,
  decodeWinfenceFrameBody, encodeWinfenceFrame, winfenceStatusLow,
} from './windows-fence-contract.js';

const GOLDEN = fileURLToPath(new URL('./__fixtures__/winfence-run-v1.bin', import.meta.url));
const MODULE = fileURLToPath(new URL('./windows-fence-contract.ts', import.meta.url));

function refusal(fn: () => unknown, code: WinfenceContractCode): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof WinfenceContractError, `expected WinfenceContractError, got ${String(err)}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.detail}`);
    return true;
  });
}

const PROTECTED = ['C:\\TimonTest\\main\\.git'] as const;
const decodeP = (bytes: Uint8Array): WinfenceRun => decodeWinfenceRun(bytes, PROTECTED);

/** The full request of the golden file. */
function fullRun(): WinfenceRun {
  return {
    mode: 'job+write-guard',
    requestId: 'm-42:nonce_1',
    program: 'C:\\TimonTest\\bin\\cli.exe',
    args: ['--print', 'a b'],
    cwd: 'C:\\TimonTest\\w1\\repo',
    env: { TIMON_MISSION_ID: 'm-42', PATH: 'C:\\TimonTest\\bin', LANG: 'C.UTF-8' },
    rw: ['C:\\TimonTest\\w1\\repo', 'C:\\TimonTest\\w1\\tmp'],
    ro: ['C:\\TimonTest\\bin'],
    capabilitySid: 'S-1-5-21-1-2-3-4',
    limits: { jobMemoryBytes: 536870912, activeProcesses: 64, killOnClose: true, allowBreakaway: false, killAtMemoryLimit: true, pollMs: 2000 },
  };
}

/** The golden fields, written out by hand: the file must hold exactly these. */
const GOLDEN_FIELDS = [
  WINFENCE_WIRE_HEADER,
  'mode', 'job+write-guard',
  'request', 'm-42:nonce_1',
  'program', 'C:\\TimonTest\\bin\\cli.exe',
  'cwd', 'C:\\TimonTest\\w1\\repo',
  'arg', '--print', 'arg', 'a b',
  'env', 'LANG=C.UTF-8', 'env', 'PATH=C:\\TimonTest\\bin', 'env', 'TIMON_MISSION_ID=m-42',
  'rw', 'C:\\TimonTest\\w1\\repo', 'rw', 'C:\\TimonTest\\w1\\tmp',
  'ro', 'C:\\TimonTest\\bin',
  'cap', 'S-1-5-21-1-2-3-4',
  'job-memory', '536870912',
  'job-procs', '64',
  'poll-ms', '2000',
];

function wire(fields: readonly string[]): Buffer {
  return Buffer.from(fields.map((f) => `${f}\0`).join(''), 'utf8');
}

// 1. Path table -------------------------------------------------------------

test('path table: an absolute drive path passes, every refusal has its own code (wrong: a path that opens the fence reaches the launcher)', () => {
  assert.equal(winfencePathProblem('C:\\TimonTest\\w1\\repo'), null);
  assert.equal(winfencePathProblem('C:\\'), null);
  const cases: Array<[string, WinfenceContractCode]> = [
    ['TimonTest\\repo', 'path_relative'], // wrong: resolved against the launcher's cwd
    ['C:TimonTest', 'path_relative'], // wrong: drive-relative, depends on the drive's current folder
    ['\\TimonTest', 'path_relative'], // wrong: rooted on whatever drive is current
    ['\\\\server\\share\\x', 'path_unc'], // wrong: a network share inside the fence
    ['//server/share/x', 'path_unc'], // wrong: forward-slash UNC slips past a backslash check
    ['\\\\?\\C:\\TimonTest', 'path_device'], // wrong: the \\?\ prefix skips Win32 normalization
    ['\\\\.\\PhysicalDrive0', 'path_device'], // wrong: a raw device namespace
    ['C:\\TimonTest\\CON', 'path_device'], // wrong: a reserved name opens the console, not a file
    ['C:\\TimonTest\\nul.txt', 'path_device'], // wrong: a reserved name with an extension is still the device
    ['C:\\TimonTest\\COM1\\x', 'path_device'], // wrong: a reserved name as a middle segment
    ['C:\\TimonTest\\lpt9.log', 'path_device'], // wrong: LPT1-9, case-insensitive
    ['C:\\TimonTest\\file.txt:secret', 'path_stream'], // wrong: an alternate data stream
    ['C:\\TimonTest\\..\\Secret', 'path_dotdot'], // wrong: leaves the granted root
    ['C:\\TimonTest\\dir.', 'path_trailing'], // wrong: Win32 strips the dot, two spellings of one file
    ['C:\\TimonTest\\dir \\x', 'path_trailing'], // wrong: Win32 strips the space
    ['C:\\TimonTest\\.\\x', 'path_trailing'], // wrong: a "." segment is another spelling
    ['C:\\TIMONT~1\\repo', 'path_short_name'], // wrong: an 8.3 alias of a protected folder
    ['C:\\TimonTest\\a\0b', 'path_nul'], // wrong: the C reader stops at the NUL and grants a prefix
  ];
  for (const [path, code] of cases) assert.equal(winfencePathProblem(path), code, path);
});

test('path table: forward slashes and a lower-case drive normalize to the same accepted path (wrong: two spellings, two decisions)', () => {
  // portability: Windows path, checked with path.win32
  for (const spelling of ['c:/TimonTest/w1/repo', 'C:\\TimonTest\\w1\\repo\\', 'c:\\TimonTest//w1\\repo']) {
    assert.equal(winfencePathProblem(spelling), null, spelling);
    assert.equal(normalizeWinPath(spelling), 'C:\\TimonTest\\w1\\repo', spelling);
  }
  assert.equal(normalizeWinPath('c:/'), 'C:\\'); // the root keeps its separator
});

// 2. isUnderWinPath ---------------------------------------------------------

test('isUnderWinPath: case-insensitive, the parent counts, a prefix without separator does not (wrong: C:\\Workshop counted as inside C:\\Work)', () => {
  assert.equal(isUnderWinPath('c:\\work\\a', 'C:\\Work'), true);
  assert.equal(isUnderWinPath('C:\\Work', 'C:\\Work'), true);
  assert.equal(isUnderWinPath('C:\\Workshop', 'C:\\Work'), false);
  assert.equal(isUnderWinPath('C:\\Work\\a', 'C:\\'), true);
  assert.equal(isUnderWinPath('C:\\Work\\..\\Secret', 'C:\\Work'), false); // wrong: '..' climbs out of the parent
});

// 3. protectedPathsExposed --------------------------------------------------

test('protectedPathsExposed: equal, inside and containing are exposed, case is ignored, a sibling is not (wrong: rw D:\\wt hands out D:\\wt\\repo\\.git)', () => {
  const prot = ['D:\\wt\\repo\\.git', 'C:\\TimonTest\\Home'];
  assert.deepEqual(protectedPathsExposed(['C:\\TimonTest\\Home'], prot), ['C:\\TimonTest\\Home']); // equal
  assert.deepEqual(protectedPathsExposed(['C:\\TimonTest\\Home\\x'], prot), ['C:\\TimonTest\\Home\\x']); // inside
  assert.deepEqual(protectedPathsExposed(['D:\\wt'], prot), ['D:\\wt']); // containing
  assert.deepEqual(protectedPathsExposed(['d:\\WT\\REPO\\.GIT'], prot), ['d:\\WT\\REPO\\.GIT']); // case differs
  assert.deepEqual(protectedPathsExposed(['C:\\TimonTest\\HomeOther', 'D:\\wt\\other'], prot), []); // siblings
});

test('protectedPathsExposed fails closed on a writable root it cannot judge (wrong: a ".." root read as unrelated)', () => {
  assert.deepEqual(protectedPathsExposed(['C:\\TimonTest\\x\\..\\Home'], ['C:\\TimonTest\\Home']), ['C:\\TimonTest\\x\\..\\Home']);
});

// 4. winfenceEnv ------------------------------------------------------------

test('winfenceEnv: a NEVER name is dropped even when allowlisted (wrong: timon_home reaches the child in lower case)', () => {
  const out = winfenceEnv({ timon_home: 'C:\\TimonTest\\Home', LANG: 'C' }, { names: ['TIMON_HOME', 'LANG'], prefixes: [] }, {});
  assert.deepEqual(out.env, { LANG: 'C' });
  assert.deepEqual(out.dropped, ['timon_home']);
});

test('winfenceEnv: names compare case-insensitively (wrong: Path is lost because the allowlist says PATH)', () => {
  const out = winfenceEnv({ Path: 'C:\\TimonTest\\bin', Secret: 'x' }, { names: ['PATH'], prefixes: [] }, {});
  assert.deepEqual(out.env, { Path: 'C:\\TimonTest\\bin' });
});

test('winfenceEnv: a forced TEMP is dropped and listed like any NEVER name (wrong: TEMP points into the maintainer\'s profile; the launcher sets it)', () => {
  const out = winfenceEnv({}, { names: [], prefixes: [] }, { TEMP: 'C:\\TimonTest\\tmp', TIMON_MISSION_ID: 'm1' });
  assert.deepEqual(out.env, { TIMON_MISSION_ID: 'm1' });
  assert.deepEqual(out.dropped, ['TEMP']);
});

test('winfenceEnv: a prefix passes, a forced value wins, a NUL value and a vault prefix are dropped (wrong: CLAUDE_X lost, or the source beats the forced value)', () => {
  const out = winfenceEnv(
    { CLAUDE_X: '1', path: 'C:\\Evil', BAD: 'a\0b', TIMON_VAULT_KEY: 'k', OTHER: 'o', UNSET: undefined },
    { names: ['PATH', 'BAD', 'UNSET', 'TIMON_VAULT_KEY'], prefixes: ['CLAUDE_'] },
    { PATH: 'C:\\TimonTest\\bin' },
  );
  assert.deepEqual(out.env, { CLAUDE_X: '1', PATH: 'C:\\TimonTest\\bin' });
  assert.deepEqual([...out.dropped].sort(), ['BAD', 'TIMON_VAULT_KEY']);
});

test('WINFENCE_ENV_NEVER names the daemon, vault and profile variables (wrong: one of them silently allowed)', () => {
  for (const name of ['TIMON_HOME', 'TIMON_DAEMON_TOKEN', 'TIMON_VAULT_*', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP']) {
    assert.ok(WINFENCE_ENV_NEVER.includes(name), name);
  }
});

// 5. SIDs -------------------------------------------------------------------

test('SIDs: every widely held SID is refused as a restricting SID (wrong: Everyone as restricting SID lets the child write everywhere Everyone can)', () => {
  for (const sid of ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-5-0-123456', 'S-1-5-18', 'S-1-5-32-544', 's-1-1-0']) {
    assert.equal(isForbiddenRestrictingSid(sid), true, sid);
  }
  assert.equal(isForbiddenRestrictingSid('S-1-5-21-1-2-3-4'), false);
});

test('capabilitySidFor: stable, per scope, S-1-5-21-<4 numbers>, never forbidden over 1000 scopes (wrong: a random or shared SID per launch)', () => {
  const secret = 'ab'.repeat(32);
  assert.equal(capabilitySidFor(secret, 'w1'), capabilitySidFor(secret, 'w1'));
  assert.notEqual(capabilitySidFor(secret, 'w1'), capabilitySidFor(secret, 'w2'));
  assert.notEqual(capabilitySidFor(secret, 'w1'), capabilitySidFor('cd'.repeat(32), 'w1'));
  const seen = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const sid = capabilitySidFor(secret, `scope-${i}`);
    assert.match(sid, /^S-1-5-21-\d+-\d+-\d+-\d+$/);
    for (const part of sid.split('-').slice(4)) assert.ok(Number(part) <= 0xffffffff);
    assert.equal(isForbiddenRestrictingSid(sid), false, sid);
    seen.add(sid);
  }
  assert.equal(seen.size, 1000);
});

test('capabilitySidFor refuses a secret that is not hex or too short (wrong: an empty secret gives every install the same SID)', () => {
  refusal(() => capabilitySidFor('', 'w1'), 'sid_malformed');
  refusal(() => capabilitySidFor('zz'.repeat(32), 'w1'), 'sid_malformed');
  refusal(() => capabilitySidFor('ab'.repeat(4), 'w1'), 'sid_malformed');
});

// 6. Round trip and golden bytes --------------------------------------------

test('encode/decode round trip of a full request (wrong: a field lost or reordered across the wire)', () => {
  const run = fullRun();
  const back = decodeP(encodeWinfenceRun(run, PROTECTED));
  assert.deepEqual(back, { ...run, env: { LANG: 'C.UTF-8', PATH: 'C:\\TimonTest\\bin', TIMON_MISSION_ID: 'm-42' } });
  const job: WinfenceRun = { ...run, mode: 'job', capabilitySid: null, limits: { ...run.limits, jobMemoryBytes: null } };
  assert.deepEqual(decodeP(encodeWinfenceRun(job, PROTECTED)), { ...job, env: back.env });
});

test('the encoded bytes equal the golden file byte for byte (wrong: TypeScript writer and Rust reader drift apart)', () => {
  const golden = readFileSync(GOLDEN);
  assert.deepEqual(golden, wire(GOLDEN_FIELDS)); // the file is what the hand-written field list says
  assert.deepEqual(encodeWinfenceRun(fullRun(), PROTECTED), golden);
});

test('encode writes normalized paths (wrong: the launcher compares c:/x against C:\\x)', () => {
  const run = { ...fullRun(), cwd: 'c:/TimonTest/w1/repo/', rw: ['c:/TimonTest/w1/repo', 'C:\\TimonTest\\w1\\tmp'] };
  assert.deepEqual(encodeWinfenceRun(run, PROTECTED), readFileSync(GOLDEN));
});

// 7. Encode refusals --------------------------------------------------------
// Each one: wrong = the launcher receives it and has to catch it alone.

test('encode refuses a path problem in program, cwd, rw and ro', () => {
  refusal(() => encodeWinfenceRun({ ...fullRun(), program: 'cli.exe' }, PROTECTED), 'path_relative');
  refusal(() => encodeWinfenceRun({ ...fullRun(), cwd: 'C:\\TimonTest\\w1\\repo\\..\\x' }, PROTECTED), 'path_dotdot');
  refusal(() => encodeWinfenceRun({ ...fullRun(), rw: ['\\\\server\\share'] }, PROTECTED), 'path_unc');
  refusal(() => encodeWinfenceRun({ ...fullRun(), ro: ['C:\\TimonTest\\bin:ads'] }, PROTECTED), 'path_stream');
});

test('encode refuses a writable root that exposes a protected path', () => {
  refusal(() => encodeWinfenceRun({ ...fullRun(), rw: ['C:\\TimonTest'], ro: [] }, PROTECTED), 'protected_exposed');
});

test('encode refuses an env name from WINFENCE_ENV_NEVER, case-insensitively and by prefix', () => {
  refusal(() => encodeWinfenceRun({ ...fullRun(), env: { timon_home: 'x' } }, PROTECTED), 'env_forbidden');
  refusal(() => encodeWinfenceRun({ ...fullRun(), env: { TIMON_VAULT_X: 'x' } }, PROTECTED), 'env_forbidden');
  refusal(() => encodeWinfenceRun({ ...fullRun(), env: { Tmp: 'x' } }, PROTECTED), 'env_forbidden');
});

test('encode refuses limits outside their ranges', () => {
  const lim = fullRun().limits;
  for (const limits of [
    { ...lim, activeProcesses: 0 }, { ...lim, activeProcesses: 1025 }, { ...lim, activeProcesses: 1.5 },
    { ...lim, pollMs: 499 }, { ...lim, pollMs: 10001 }, { ...lim, jobMemoryBytes: 0 }, { ...lim, jobMemoryBytes: -1 },
    { ...lim, jobMemoryBytes: Number.NaN },
  ]) refusal(() => encodeWinfenceRun({ ...fullRun(), limits }, PROTECTED), 'limits_invalid');
});

test('encode refuses a forbidden or malformed capability SID', () => {
  refusal(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: 'S-1-1-0' }, PROTECTED), 'sid_forbidden');
  refusal(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: 'S-1-5-5-0-99' }, PROTECTED), 'sid_forbidden');
  refusal(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: 'not-a-sid' }, PROTECTED), 'sid_malformed');
  refusal(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: 'S-1-5-21-1-2-3-4294967296' }, PROTECTED), 'sid_malformed');
});

test('encode refuses job+write-guard without a capability SID, or with no writable root', () => {
  refusal(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: null }, PROTECTED), 'sid_malformed');
  refusal(() => encodeWinfenceRun({ ...fullRun(), rw: [], cwd: 'C:\\TimonTest\\bin' }, PROTECTED), 'wire_malformed');
});

test('mode job+low round-trips with a null capability SID and refuses one', () => {
  const low: WinfenceRun = { ...fullRun(), mode: 'job+low', capabilitySid: null };
  assert.deepEqual(decodeP(encodeWinfenceRun(low, PROTECTED)), low);
  refusal(() => encodeWinfenceRun({ ...low, capabilitySid: 'S-1-5-21-1-2-3-4' }, PROTECTED), 'sid_malformed');
  refusal(() => encodeWinfenceRun({ ...fullRun(), mode: 'job+low' }, PROTECTED), 'sid_malformed');
});

test('status without low reads as off; with low=on reads on', () => {
  const plain = { kind: 'status' as const, fields: [['state', 'ready'], ['running', '0'], ['known', '0'], ['write-guard', 'off']] as const, data: null };
  assert.equal(winfenceStatusLow(plain), 'off');
  const withLow = {
    kind: 'status' as const,
    fields: [['state', 'ready'], ['running', '0'], ['known', '0'], ['write-guard', 'off'], ['low', 'on']] as const,
    data: null,
  };
  assert.deepEqual(decodeWinfenceFrameBody(encodeWinfenceFrame(withLow).subarray(4)), withLow);
  assert.equal(winfenceStatusLow(withLow), 'on');
  assert.equal(winfenceStatusLow(decodeWinfenceFrameBody(encodeWinfenceFrame(plain).subarray(4))), 'off');
});

test('encode refuses a request above WINFENCE_MAX_REQUEST_BYTES', () => {
  refusal(() => encodeWinfenceRun({ ...fullRun(), args: ['x'.repeat(WINFENCE_MAX_REQUEST_BYTES)] }, PROTECTED), 'too_large');
});

test('encode refuses a cwd under no rw or ro root', () => {
  refusal(() => encodeWinfenceRun({ ...fullRun(), cwd: 'C:\\TimonTest\\elsewhere' }, PROTECTED), 'wire_malformed');
});

test('mode job refuses a ro root equal to or under a rw root (wrong: the ro folder inherits the write ACE and is writable)', () => {
  const job = { ...fullRun(), mode: 'job' as const, capabilitySid: null };
  refusal(() => encodeWinfenceRun({ ...job, ro: ['C:\\TimonTest\\w1\\repo\\docs'] }, PROTECTED), 'ro_under_rw');
  refusal(() => encodeWinfenceRun({ ...job, ro: ['c:/timontest/W1/tmp'] }, PROTECTED), 'ro_under_rw');
  // Under the write guard the shape crosses the wire: the launcher demands the
  // deny-write ACE on the ro root before it starts anything (native tests/token.rs).
  const guarded = { ...fullRun(), ro: ['C:\\TimonTest\\w1\\repo\\docs'] };
  assert.deepEqual(decodeP(encodeWinfenceRun(guarded, PROTECTED)).ro, ['C:\\TimonTest\\w1\\repo\\docs']);
  // the other way round stays allowed: a rw root inside a ro root is writable by design
  const nested = { ...fullRun(), ro: ['C:\\TimonTest\\w1'] };
  assert.deepEqual(decodeP(encodeWinfenceRun(nested, PROTECTED)).ro, ['C:\\TimonTest\\w1']);
});

test('encode refuses a lone surrogate anywhere (wrong: UTF-8 turns it into U+FFFD and a protected root crosses the wire as writable)', () => {
  const lone = 'C:\\TimonTest\\w1\\repo\\\uD800x';
  assert.equal(winfencePathProblem(lone), 'path_encoding');
  refusal(() => encodeWinfenceRun({ ...fullRun(), rw: [...fullRun().rw, lone] }, ['C:\\TimonTest\\w1\\repo\\\uFFFDx']), 'path_encoding');
  refusal(() => encodeWinfenceRun({ ...fullRun(), args: ['a\uDC00'] }, PROTECTED), 'wire_malformed');
  refusal(() => encodeWinfenceRun({ ...fullRun(), env: { LANG: 'x\uD83D' } }, PROTECTED), 'env_forbidden');
  assert.equal(winfencePathProblem('C:\\TimonTest\\\uD83D\uDE00'), null, 'a proper pair (emoji) stays a valid path');
});

test('capability SID: only the S-1-5-21 four-part shape capabilitySidFor writes (wrong: INTERACTIVE S-1-5-4 satisfies the write check through existing ACEs)', () => {
  for (const sid of ['S-1-5-4', 'S-1-5-6', 'S-1-5-19', 'S-1-5-80-1-2-3-4-5', 'S-1-5-21-1-2-3', 'S-1-5-21-1-2-3-4-5', 'S-1-15-3-1']) {
    refusal(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: sid }, PROTECTED), 'sid_malformed');
  }
  refusal(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: 'S-1-5-21-1-2-3-4294967296' }, PROTECTED), 'sid_malformed');
  const derived = capabilitySidFor('00'.repeat(16), 'scope');
  assert.equal(decodeP(encodeWinfenceRun({ ...fullRun(), capabilitySid: derived }, PROTECTED)).capabilitySid, derived);
});

test('env "__proto__" is refused by encode, decode and winfenceEnv (wrong: decode drops it silently and re-encoding changes the bytes)', () => {
  const env = JSON.parse('{"__proto__":"x","LANG":"C"}') as Record<string, string>;
  refusal(() => encodeWinfenceRun({ ...fullRun(), env }, PROTECTED), 'env_forbidden');
  const fields = [...GOLDEN_FIELDS];
  fields.splice(fields.indexOf('env'), 0, 'env', '__proto__=x');
  refusal(() => decodeP(wire(fields)), 'env_forbidden');
  const out = winfenceEnv(env, { names: ['__proto__', 'LANG'], prefixes: [] }, {});
  assert.deepEqual(Object.keys(out.env), ['LANG']);
  assert.deepEqual(out.dropped, ['__proto__']);
});

test('COM and LPT with superscript digits are devices (wrong: C:\\x\\COM¹ crosses as an ordinary path)', () => {
  for (const seg of ['COM\u00B9', 'com\u00B2.txt', 'LPT\u00B3', 'LPT\u00B9 .log']) {
    assert.equal(winfencePathProblem(`C:\\TimonTest\\${seg}`), 'path_device', seg);
  }
  assert.equal(winfencePathProblem('C:\\TimonTest\\COM10'), null);
});

test('more than WINFENCE_MAX_ROOTS rw or ro roots is too_large in encode and decode (wrong: millions of pair checks inside the 64 KiB cap)', () => {
  const many = (base: string, n: number) => Array.from({ length: n }, (_, k) => `${base}\\d${k}`);
  const rwAt = (n: number) => ({ ...fullRun(), rw: ['C:\\TimonTest\\w1\\repo', ...many('C:\\TimonTest\\w1\\tmp', n - 1)] });
  encodeWinfenceRun(rwAt(WINFENCE_MAX_ROOTS), PROTECTED); // exactly the cap passes
  refusal(() => encodeWinfenceRun(rwAt(WINFENCE_MAX_ROOTS + 1), PROTECTED), 'too_large');
  refusal(() => encodeWinfenceRun({ ...fullRun(), ro: many('C:\\TimonTest\\bin', WINFENCE_MAX_ROOTS + 1) }, PROTECTED), 'too_large');
  const roFields = [...GOLDEN_FIELDS];
  roFields.splice(roFields.indexOf('cap'), 0, ...many('C:\\TimonTest\\bin', WINFENCE_MAX_ROOTS).flatMap((p) => ['ro', p]));
  refusal(() => decodeP(wire(roFields)), 'too_large');
  const rwFields = [...GOLDEN_FIELDS];
  rwFields.splice(rwFields.indexOf('ro'), 0, ...many('C:\\TimonTest\\w1\\tmp', WINFENCE_MAX_ROOTS - 1).flatMap((p) => ['rw', p]));
  refusal(() => decodeP(wire(rwFields)), 'too_large');
});

test('decode applies the protected paths too (wrong: bytes the encoder refuses for rw C:\\TimonTest are accepted)', () => {
  const bytes = encodeWinfenceRun({ ...fullRun(), rw: ['C:\\TimonTest'], ro: [] }, []);
  refusal(() => decodeP(bytes), 'protected_exposed');
  assert.equal(decodeWinfenceRun(bytes, []).rw[0], 'C:\\TimonTest', 'without that policy the same bytes decode');
});

test('case folding is one character at a time (wrong: C:\\Straße counts as inside rw C:\\STRASSE)', () => {
  assert.equal(isUnderWinPath('C:\\Straße\\x', 'C:\\STRASSE'), false);
  assert.equal(isUnderWinPath('C:\\straße\\x', 'C:\\STRAßE'), true);
  refusal(() => encodeWinfenceRun({ ...fullRun(), rw: ['C:\\STRASSE'], ro: [], cwd: 'C:\\Straße' }, PROTECTED), 'wire_malformed');
});

test('case folding: characters NTFS maps together match (wrong: rw C:\\Work\\ᾀ misses protected C:\\Work\\ᾈ\\.git)', () => {
  assert.deepEqual(protectedPathsExposed(['C:\\Work\\\u1F80'], ['C:\\Work\\\u1F88\\.git']), ['C:\\Work\\\u1F80']);
  refusal(() => encodeWinfenceRun({ ...fullRun(), rw: ['C:\\Work\\\u1F80'], ro: [], cwd: 'C:\\Work\\\u1F80' }, ['C:\\Work\\\u1F88\\.git']), 'protected_exposed');
  assert.equal(winFold('a\u00DF'), 'A\0SS\0');
});

test('env allowlist folds like Windows (wrong: SEßION passes an allowlist of SESSION)', () => {
  const out = winfenceEnv({ 'SE\u00DFION': 'x', SESSION: 'y' }, { names: ['SESSION'], prefixes: [] }, {});
  assert.deepEqual(out.env, { SESSION: 'y' });
  const pre = winfenceEnv({ 'CLAUDE_\u00DF': 'x' }, { names: [], prefixes: ['CLAUDE_SS'] }, {});
  assert.deepEqual(pre.env, {});
});

test('a device stem with an extension holding U+2028 is still a device (wrong: NUL.x\\u2028y crosses as a file)', () => {
  assert.equal(winfencePathProblem('C:\\TimonTest\\NUL.x\u2028y'), 'path_device');
  assert.equal(winfencePathProblem('C:\\TimonTest\\com1.\ny'), 'path_device');
});

test('a malformed env field never puts its value into the error (wrong: a token lands in a log)', () => {
  const fields = [...GOLDEN_FIELDS];
  fields.splice(fields.indexOf('env'), 0, 'env', '=sk-secret-token-value');
  const err = (() => { try { decodeP(wire(fields)); } catch (e) { return e as WinfenceContractError; } return null; })();
  assert.equal(err?.code, 'wire_malformed');
  assert.doesNotMatch(`${err?.message} ${err?.detail}`, /sk-secret-token-value/);
});

test('no error carries wire text or a misused env key (wrong: an argument or "NAME=secret" lands in a log)', () => {
  const SECRET = 'sk-secret-xyz';
  const caught = (fn: () => unknown): string => { try { fn(); } catch (e) { const err = e as WinfenceContractError; return `${err.message} ${err.detail}`; } return 'no error'; };
  const texts = [
    caught(() => decodeP(Buffer.concat([readFileSync(GOLDEN), Buffer.from(`--token=${SECRET}\0arg\0`)]))),
    caught(() => decodeP(wire([`x${SECRET}`, ...GOLDEN_FIELDS.slice(1)]))),
    caught(() => decodeP(wire(GOLDEN_FIELDS.map((f) => (f === 'job+write-guard' ? SECRET : f))))),
    caught(() => decodeP(wire(GOLDEN_FIELDS.map((f) => (f === '2000' ? `0${SECRET}` : f))))),
    caught(() => encodeWinfenceRun({ ...fullRun(), env: { [`TIMON_VAULT_KEY=${SECRET}`]: '' } }, PROTECTED)),
    caught(() => encodeWinfenceRun({ ...fullRun(), env: { [`API_TOKEN=${SECRET}`]: '' } }, PROTECTED)),
    caught(() => encodeWinfenceRun({ ...fullRun(), mode: SECRET as WinfenceRun['mode'] }, PROTECTED)),
    caught(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: SECRET }, PROTECTED)),
    caught(() => encodeWinfenceRun({ ...fullRun(), capabilitySid: `S-1-5-5-${SECRET}` }, PROTECTED)),
    caught(() => decodeP(wire(GOLDEN_FIELDS.map((f) => (f === 'S-1-5-21-1-2-3-4' ? SECRET : f))))),
  ];
  for (const t of texts) {
    assert.notEqual(t, 'no error');
    assert.doesNotMatch(t, new RegExp(SECRET));
  }
});

test('capabilitySidFor refuses a scope with a lone surrogate (wrong: work-\\uD800 and work-\\uFFFD share one SID)', () => {
  refusal(() => capabilitySidFor('00'.repeat(16), 'work-\uD800'), 'sid_malformed');
  assert.notEqual(capabilitySidFor('00'.repeat(16), 'work-\uFFFD'), capabilitySidFor('00'.repeat(16), 'work-x'));
});

// 8. Decode refusals --------------------------------------------------------

test('decode refuses a ro root under a rw root in mode job, and reads it under the write guard', () => {
  const fields = GOLDEN_FIELDS.map((f) => (f === 'C:\\TimonTest\\bin' ? 'C:\\TimonTest\\w1\\repo\\docs' : f));
  const job = fields.map((f) => (f === 'job+write-guard' ? 'job' : f === 'S-1-5-21-1-2-3-4' ? '' : f));
  refusal(() => decodeP(wire(job)), 'ro_under_rw');
  assert.deepEqual(decodeP(wire(fields)).ro, ['C:\\TimonTest\\w1\\repo\\docs']);
});

test('decode refuses a truncated buffer (wrong: a cut-off request read as a shorter valid one)', () => {
  const bytes = encodeWinfenceRun(fullRun(), PROTECTED);
  refusal(() => decodeP(bytes.subarray(0, bytes.length - 1)), 'wire_malformed'); // missing terminator
  refusal(() => decodeP(wire(GOLDEN_FIELDS.slice(0, -2))), 'wire_malformed'); // missing poll-ms
});

test('decode refuses an unknown directive (wrong: a field the reader ignores but a later reader honours)', () => {
  const fields = [...GOLDEN_FIELDS];
  fields.splice(fields.indexOf('ro'), 0, 'deny', 'C:\\TimonTest\\x');
  refusal(() => decodeP(wire(fields)), 'wire_malformed');
});

test('decode refuses a repeated "mode" (wrong: first and last value read by different readers)', () => {
  const fields = [...GOLDEN_FIELDS];
  fields.splice(3, 0, 'mode', 'job');
  refusal(() => decodeP(wire(fields)), 'wire_malformed');
});

test('decode refuses bytes after the last field (wrong: a smuggled second request)', () => {
  refusal(() => decodeP(Buffer.concat([readFileSync(GOLDEN), Buffer.from('rw\0C:\\\0')])), 'wire_malformed');
  refusal(() => decodeP(Buffer.concat([readFileSync(GOLDEN), Buffer.from('x')])), 'wire_malformed');
});

test('decode refuses a header of version 2 (wrong: a newer format read with old rules)', () => {
  refusal(() => decodeP(wire(['timon-winfence/2', ...GOLDEN_FIELDS.slice(1)])), 'wire_malformed');
});

test('decode refuses a buffer of WINFENCE_MAX_REQUEST_BYTES + 1 (wrong: unbounded read before any check)', () => {
  refusal(() => decodeP(new Uint8Array(WINFENCE_MAX_REQUEST_BYTES + 1)), 'too_large');
});

test('decode refuses a value the encoder would never write (wrong: two encodings of one request)', () => {
  const swap = (from: string, to: string) => GOLDEN_FIELDS.map((f) => (f === from ? to : f));
  refusal(() => decodeP(wire(swap('C:\\TimonTest\\bin', 'c:\\TimonTest\\bin'))), 'wire_malformed'); // not normalized
  refusal(() => decodeP(wire(swap('64', '064'))), 'wire_malformed'); // not canonical decimal
  const env = [...GOLDEN_FIELDS];
  [env[14], env[16]] = [env[16]!, env[14]!]; // env out of sorted order
  refusal(() => decodeP(wire(env)), 'wire_malformed');
  refusal(() => decodeP(wire(swap('2000', '1'))), 'limits_invalid'); // decoded limits checked too
});

// 9. Limits through a cast --------------------------------------------------

test('limits: allowBreakaway forced to true through a cast is refused (wrong: an older default slips in)', () => {
  const run = fullRun();
  const cast = (patch: object) => ({ ...run, limits: { ...run.limits, ...patch } }) as unknown as WinfenceRun;
  refusal(() => encodeWinfenceRun(cast({ allowBreakaway: true }), PROTECTED), 'limits_invalid');
  refusal(() => encodeWinfenceRun(cast({ killOnClose: false }), PROTECTED), 'limits_invalid');
  refusal(() => encodeWinfenceRun(cast({ killAtMemoryLimit: 1 }), PROTECTED), 'limits_invalid');
});

// 10. Purity ----------------------------------------------------------------

test('purity: the module imports no fs, child_process or os and reads no process.* (wrong: the contract starts touching the machine, launch-inventory needs an entry)', () => {
  const src = readFileSync(MODULE, 'utf8');
  // Every module specifier the file names, side-effect imports included.
  const specifiers = [...src.matchAll(/^\s*(?:import|export)\b[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(specifiers.length > 0);
  for (const s of specifiers) assert.doesNotMatch(s!, /^(node:)?(fs|fs\/promises|child_process|os)$/, `imports ${s}`);
  assert.doesNotMatch(src, /require\(|import\(/);
  assert.doesNotMatch(src, /\bprocess\./);
  assert.match(src, /import\s*\{\s*win32\s*\}\s*from\s+'node:path'/); // win32 explicitly, not the host's path flavour
});
