/**
 * A mission for an agent whose working directory the Windows worker fence closes
 * is refused at spawn (409 `mission_cwd_fenced`), not found out at the first
 * file operation. The rule is the one of `scripts/winfence/winfence-rights.ps1`
 * (`Get-FenceDenyDrives`): every fixed drive but the system drive and the
 * worker drive is denied to the worker group.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-cwd-fence-test-'));

const { fencedCwdRefusal, fencedCwdMessage } = await import('./mission-cwd-fence.js');

const on = { platform: 'win32' as const, fenceActive: () => true, systemDrive: 'C:', workerRoots: () => ['W:\\'] };

test('a data drive is refused, with the path named', () => {
  const refusal = fencedCwdRefusal('D:\\wt\\timon-locks', on);
  assert.ok(refusal);
  assert.equal(refusal.path, 'D:\\wt\\timon-locks');
  assert.match(fencedCwdMessage(refusal), /D:\\wt\\timon-locks/);
  assert.match(fencedCwdMessage(refusal), /plan/i);
});

test('the system drive and the worker drive stay allowed', () => {
  assert.equal(fencedCwdRefusal('C:\\Users\\me\\proj', on), null);
  assert.equal(fencedCwdRefusal('c:/Users/me/proj', on), null);
  assert.equal(fencedCwdRefusal('W:\\w2\\missions\\x\\work', on), null);
});

test('a worker root below a drive does not spare the drive', () => {
  const legacy = { ...on, workerRoots: () => ['D:\\TimonWorkers'] };
  assert.ok(fencedCwdRefusal('D:\\wt\\x', legacy));
  assert.equal(fencedCwdRefusal('D:\\TimonWorkers\\w1\\missions', legacy), null);
});

test('no refusal without an active fence, off Windows, or without a drive path', () => {
  assert.equal(fencedCwdRefusal('D:\\wt\\x', { ...on, fenceActive: () => false }), null);
  assert.equal(fencedCwdRefusal('D:\\wt\\x', { ...on, platform: 'linux' }), null);
  assert.equal(fencedCwdRefusal('/home/me/x', on), null);
  assert.equal(fencedCwdRefusal(undefined, on), null);
  assert.equal(fencedCwdRefusal('\\\\server\\share', on), null);
});

test('an unreadable manifest gives no refusal (the worker drive is not known)', () => {
  assert.equal(fencedCwdRefusal('D:\\wt\\x', { ...on, workerRoots: () => null }), null);
});
