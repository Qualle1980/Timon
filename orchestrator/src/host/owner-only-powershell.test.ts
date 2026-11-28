/**
 * Codex p22s0codex1 #4 — the ACL probe and the ACL rewrite start Windows
 * PowerShell by its absolute System32 path, never through the PATH search: an
 * earlier `powershell.exe` on the PATH would otherwise decide what the key
 * file's ACL "is".
 *
 * `npx tsx --test src/host/owner-only-powershell.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readPathAcl, restrictHomeAclToOwner, systemPowershell, type SyncExec } from './owner-only.js';

const SYSTEM_ROOT = 'C:\\Windows';
const EXPECTED = join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

function recordingExec(seen: string[]): SyncExec {
  return (file) => { seen.push(file); return { code: 1, stdout: '', stderr: 'stub' }; };
}

test('systemPowershell resolves under SystemRoot (or windir), never a bare name when either is set', () => {
  assert.equal(systemPowershell({ SystemRoot: SYSTEM_ROOT }), EXPECTED);
  assert.equal(systemPowershell({ windir: SYSTEM_ROOT }), EXPECTED);
});

test('the key-file probe and the home rewrite spawn the System32 PowerShell', () => {
  const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir };
  process.env.SystemRoot = SYSTEM_ROOT;
  try {
    const seen: string[] = [];
    readPathAcl('C:\\nowhere\\secret-key', { exec: recordingExec(seen) });
    restrictHomeAclToOwner('C:\\nowhere', [], { exec: recordingExec(seen), warn: () => {} });
    assert.ok(seen.length >= 2, `${seen.length} spawn(s)`);
    for (const file of seen) assert.equal(file, EXPECTED);
  } finally {
    if (saved.SystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved.SystemRoot;
    if (saved.windir === undefined) delete process.env.windir; else process.env.windir = saved.windir;
  }
});
