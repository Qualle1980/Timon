/**
 * P22 S7 — on Windows the master key file's ACL is checked, not skipped
 * (VISION-084, `briefs/p22-entwurf.md` Kap. 5).
 *
 * Before S7, `assertOwnerOnly` returned at once on win32: a key file any other
 * account could read was used without a word. The SDDL is injected here, no
 * real `icacls` / PowerShell runs.
 *
 * `npx tsx --test src/secrets/key-acl.test.ts`
 */
import '../test-home.js';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SECRET_KEY_FILE } from '../paths.js';
import { MASTER_KEY_BYTES } from './box.js';
import {
  SecretKeyError, checkSecretKeyFile, readMasterKey, resetMasterKeyCache, setKeyAclCheckGate, setKeyAclProbeForTest,
  type KeyFileAcl,
} from './key.js';
import { formatSecretKeyLine } from '../doctor.js';

const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const ME = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER = 'S-1-5-21-1111111111-2222222222-3333333333-1004';
/** What a key file inherits from a home `restrictHomeAclToOwner` locked down. */
const OWNER_ONLY = `O:${ME}G:${ME}D:AI(A;ID;FA;;;${ME})(A;ID;FA;;;SY)`;

// The check is off by default (TIMON_SECRET_KEY_ACL_CHECK): these cases switch it on.
setKeyAclCheckGate(() => true);

let probed: string[] = [];
const probe = (acl: KeyFileAcl) => (file: string): KeyFileAcl => { probed.push(file); return acl; };

function freshKey(): string {
  resetMasterKeyCache();
  rmSync(SECRET_KEY_FILE, { force: true });
  const raw = randomBytes(MASTER_KEY_BYTES).toString('base64');
  writeFileSync(SECRET_KEY_FILE, raw, { mode: 0o600 });
  return raw;
}

function captureWarn(fn: () => void): string[] {
  const seen: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { seen.push(args.map(String).join(' ')); };
  try { fn(); } finally { console.warn = original; }
  return seen;
}

afterEach(() => {
  setKeyAclProbeForTest(null);
  probed = [];
  resetMasterKeyCache();
});

test('a key file another account can read is refused with insecure-acl, and left untouched', () => {
  // Red before S7: win32 returned before any check, the key was used.
  const raw = freshKey();
  setKeyAclProbeForTest(probe({ sid: ME, sddl: `D:AI(A;ID;FA;;;${ME})(A;ID;FA;;;SY)(A;ID;0x1301bf;;;${OTHER})` }), 'win32');
  let err: unknown;
  try { readMasterKey(); } catch (e) { err = e; }
  assert.ok(err instanceof SecretKeyError, `expected a SecretKeyError, got ${String(err)}`);
  assert.equal(err.code, 'insecure-acl');
  assert.match(err.message, new RegExp(OTHER));
  assert.match(err.message, /icacls/);
  assert.match(err.message, /timon secret rekey/);
  // Refusal, not repair: the operator has to see the exposure.
  assert.equal(readFileSync(SECRET_KEY_FILE, 'utf8'), raw);
  assert.deepEqual(probed, [SECRET_KEY_FILE]);
  assert.equal(checkSecretKeyFile().state, 'insecure');
});

test('Everyone, Users or Administrators count as foreign too', () => {
  for (const trustee of ['WD', 'BU', 'BA', 'AU']) {
    freshKey();
    setKeyAclProbeForTest(probe({ sid: ME, sddl: `D:(A;;FA;;;${ME})(A;;FR;;;${trustee})` }), 'win32');
    assert.throws(() => readMasterKey(), (e: unknown) => e instanceof SecretKeyError && e.code === 'insecure-acl', trustee);
  }
});

test('owner and SYSTEM only: the key is read', () => {
  const raw = freshKey();
  setKeyAclProbeForTest(probe({ sid: ME, sddl: OWNER_ONLY }), 'win32');
  assert.deepEqual(readMasterKey(), Buffer.from(raw, 'base64'));
  assert.equal(checkSecretKeyFile().state, 'ok');
});

test('an ACL that cannot be read is said out loud, but never seals the vault', () => {
  // Catches the silent ok (the old skip) AND the lockout (a PowerShell
  // hiccup or a FAT drive must not make every secret unreadable).
  for (const acl of [{ error: 'reading the ACLs timed out' }, { sid: ME, sddl: null }] as KeyFileAcl[]) {
    const raw = freshKey();
    setKeyAclProbeForTest(probe(acl), 'win32');
    let key: Buffer | null = null;
    const warnings = captureWarn(() => { key = readMasterKey(); });
    assert.deepEqual(key, Buffer.from(raw, 'base64'));
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    assert.match(warnings[0]!, /cannot verify who can read/);
    const report = checkSecretKeyFile();
    assert.equal(report.state, 'unverified');
    assert.match(report.detail, /cannot verify/);
  }
});

test('a daemon running as a service account cannot judge the owner: unverified, not refused', () => {
  const raw = freshKey();
  setKeyAclProbeForTest(probe({ sid: 'S-1-5-18', sddl: `D:(A;;FA;;;${ME})(A;;FA;;;SY)` }), 'win32');
  let key: Buffer | null = null;
  const warnings = captureWarn(() => { key = readMasterKey(); });
  assert.deepEqual(key, Buffer.from(raw, 'base64'));
  assert.match(warnings.join('\n'), /service account/);
  assert.equal(checkSecretKeyFile().state, 'unverified');
});

test('an ACL the parser cannot read is unverified (warned), not refused', () => {
  // Codex p22s0codex1 #2: a conditional ACE (nested parentheses) made the
  // parser fail closed, and S7 then refused a key its owner can read.
  const conditional = `D:(A;;FA;;;${ME})(XD;;FR;;;WD;(@User.Project == "x"))`;
  const raw = freshKey();
  setKeyAclProbeForTest(probe({ sid: ME, sddl: conditional }), 'win32');
  let key: Buffer | null = null;
  const warnings = captureWarn(() => { key = readMasterKey(); });
  assert.deepEqual(key, Buffer.from(raw, 'base64'));
  assert.match(warnings.join('\n'), /cannot verify/);
  assert.equal(checkSecretKeyFile().state, 'unverified');
});

test('a NULL DACL is reported as open to everyone, distinct from unverified, and warned', () => {
  const raw = freshKey();
  setKeyAclProbeForTest(probe({ sid: ME, sddl: `O:${ME}D:NO_ACCESS_CONTROL` }), 'win32');
  let key: Buffer | null = null;
  const warnings = captureWarn(() => { key = readMasterKey(); });
  assert.deepEqual(key, Buffer.from(raw, 'base64'));
  assert.match(warnings.join('\n'), /NULL DACL/);
  const report = checkSecretKeyFile();
  assert.equal(report.state, 'insecure');
  assert.equal(report.refused, false);
  assert.match(report.detail, /NULL DACL/);
});

test('a deny entry for another account exposes nothing: the key is read', () => {
  const raw = freshKey();
  setKeyAclProbeForTest(probe({ sid: ME, sddl: `D:P(A;;FA;;;${ME})(A;;FA;;;SY)(D;;FA;;;WD)` }), 'win32');
  assert.deepEqual(readMasterKey(), Buffer.from(raw, 'base64'));
  assert.equal(checkSecretKeyFile().state, 'ok');
});

test('the real probe runs under a plain NODE_TEST_CONTEXT (no env bypass)', {
  skip: process.platform === 'win32' ? false : 'real Windows ACLs only',
}, () => {
  // Codex p22s0codex1 #3: an inherited NODE_TEST_CONTEXT used to skip the
  // probe in a real daemon. A child without the test bootstrap, that env set,
  // a key file inheriting %TEMP%'s ACL (other accounts + Administrators).
  const dir = mkdtempSync(join(tmpdir(), 'p22-acl-child-'));
  const file = join(dir, 'secret-key');
  writeFileSync(file, randomBytes(MASTER_KEY_BYTES).toString('base64'));
  const script = `const { checkSecretKeyFile, setKeyAclCheckGate } = await import(${JSON.stringify(pathToFileURL(join(SRC, 'secrets', 'key.ts')).href)});`
    + 'setKeyAclCheckGate(() => true);'
    + `process.stdout.write(JSON.stringify(checkSecretKeyFile(${JSON.stringify(file)})));`;
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8', TIMON_HOME: dir }, encoding: 'utf8', timeout: 60_000,
  });
  const state = (JSON.parse(res.stdout.trim().split('\n').at(-1) || '{}') as { state?: string }).state;
  assert.ok(state === 'insecure' || state === 'ok', `probe skipped or failed: ${res.stdout} ${res.stderr}`);
  assert.notEqual(state, 'not-checked');
});

test('the POSIX path is unchanged: no ACL probe off Windows', () => {
  freshKey();
  setKeyAclProbeForTest(probe({ sid: ME, sddl: `D:(A;;FA;;;WD)` }), 'linux');
  try {
    readMasterKey();
  } catch (e) {
    // A Windows host running this case reports 0666 for any file: the POSIX
    // check answers, as it would on Linux, with its own code.
    assert.ok(e instanceof SecretKeyError && e.code === 'insecure-mode', String(e));
  }
  assert.deepEqual(probed, []);
});

test('doctor: absent key file, and one line per state', () => {
  resetMasterKeyCache();
  rmSync(SECRET_KEY_FILE, { force: true });
  setKeyAclProbeForTest(probe({ sid: ME, sddl: OWNER_ONLY }), 'win32');
  assert.equal(checkSecretKeyFile().state, 'absent');
  assert.deepEqual(probed, []);
  assert.match(formatSecretKeyLine({ state: 'ok', path: SECRET_KEY_FILE, detail: 'owner and SYSTEM only' }), /^secret key file +ok/);
  assert.match(formatSecretKeyLine({ state: 'insecure', path: SECRET_KEY_FILE, detail: 'x' }), /INSECURE/);
  assert.match(formatSecretKeyLine({ state: 'unverified', path: SECRET_KEY_FILE, detail: 'x' }), /unverified/);
});

test('off (the default): Windows skips the check as before, no probe, doctor says not-checked', () => {
  freshKey();
  setKeyAclCheckGate(() => false);
  try {
    setKeyAclProbeForTest(probe({ sid: ME, sddl: `D:(A;;FA;;;${ME})(A;;FR;;;WD)` }), 'win32');
    assert.equal(readMasterKey().length, MASTER_KEY_BYTES, 'a key another account could read is still used');
    const report = checkSecretKeyFile();
    assert.equal(report.state, 'not-checked');
    assert.match(report.detail, /TIMON_SECRET_KEY_ACL_CHECK/);
    assert.deepEqual(probed, [], 'no PowerShell read while the check is off');
  } finally {
    setKeyAclCheckGate(() => true);
  }
});
