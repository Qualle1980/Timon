/**
 * Codex p22s0codex1 #1 — a rekey must not commit rows under a key file the
 * ACL check would then refuse.
 *
 * Before the fix the staged `secret-key.next` was only checked at promotion,
 * AFTER the rows were re-sealed and committed: a staged file that inherited a
 * wider ACL left every secret sealed under a key the vault refused to read.
 *
 * `npx tsx --test src/secrets/rekey-acl.test.ts`
 */
import '../test-home.js';
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { PENDING_SECRET_KEY_FILE, SECRET_KEY_FILE } from '../paths.js';
import { SecretKeyError, resetMasterKeyCache, setKeyAclCheckGate, setKeyAclProbeForTest, type KeyFileAcl } from './key.js';
import { createSecret, readSecretValue, rekeyVault } from './store.js';

const ME = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OWNER_ONLY = `D:AI(A;ID;FA;;;${ME})(A;ID;FA;;;SY)`;
const WIDER = `D:AI(A;ID;FA;;;${ME})(A;ID;FA;;;SY)(A;ID;0x1301bf;;;BU)`;

// The check is off by default (TIMON_SECRET_KEY_ACL_CHECK): switched on here.
setKeyAclCheckGate(() => true);

afterEach(() => setKeyAclProbeForTest(null));

test('a staged key the ACL check refuses aborts the rekey before the commit', () => {
  const secret = createSecret({ name: 'REKEY_ACL', value: 'v-rekey-acl' });
  const keyBefore = readFileSync(SECRET_KEY_FILE, 'utf8');
  // The live key is private, a freshly written file inherits a wider ACL.
  setKeyAclProbeForTest((file): KeyFileAcl => ({ sid: ME, sddl: file === PENDING_SECRET_KEY_FILE ? WIDER : OWNER_ONLY }), 'win32');

  assert.throws(() => rekeyVault(), (e: unknown) => e instanceof SecretKeyError && e.code === 'insecure-acl');

  // Nothing moved: same key file, no staged key left, the secret still opens.
  assert.equal(readFileSync(SECRET_KEY_FILE, 'utf8'), keyBefore);
  assert.equal(existsSync(PENDING_SECRET_KEY_FILE), false);
  resetMasterKeyCache();
  assert.equal(readSecretValue(secret.id), 'v-rekey-acl');
});

test('a staged key that passes the check is promoted as before', () => {
  const secret = createSecret({ name: 'REKEY_ACL_OK', value: 'v-ok' });
  const keyBefore = readFileSync(SECRET_KEY_FILE, 'utf8');
  setKeyAclProbeForTest(() => ({ sid: ME, sddl: OWNER_ONLY }), 'win32');
  rekeyVault();
  assert.notEqual(readFileSync(SECRET_KEY_FILE, 'utf8'), keyBefore);
  resetMasterKeyCache();
  assert.equal(readSecretValue(secret.id), 'v-ok');
});
