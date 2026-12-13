/**
 * A mission for an agent whose working directory the Windows worker fence closes
 * is refused at spawn (409 `mission_cwd_fenced`), not found out at the first
 * file operation. Refused only when the fence surely keeps the worker out; any
 * doubt (manifest, volume label, fence state, a grant) is a warning instead.
 *
 * The rule is the provisioned one: `scripts/winfence/winfence-rights.ps1`
 * `Get-FenceDenyDrives` denies every fixed drive except the system drive, a
 * whole-drive worker root and the NTFS volume labelled TimonWorkers; the system
 * drive keeps the Timon home and the manifest's protected paths closed
 * (`windows-slot-files.ts` `pathReachable`, the logic `slotCanRead` uses too).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-cwd-fence-test-'));

const { judgeAgentCwd, fencedCwdMessage } = await import('./mission-cwd-fence.js');

const drives = [
  { id: 'C:', type: 3, label: 'Windows', fs: 'NTFS' },
  { id: 'D:', type: 3, label: 'Data', fs: 'NTFS' },
  { id: 'E:', type: 3, label: 'TimonWorkers', fs: 'NTFS' },
  { id: 'F:', type: 3, label: 'TimonWorkers', fs: 'exFAT' },
  { id: 'G:', type: 5, label: '', fs: '' },
  { id: 'W:', type: 3, label: 'Slots', fs: 'NTFS' },
];
const manifest = () => ({
  slotFolders: ['W:\\w1', 'W:\\w1\\profile', 'W:\\w2', 'W:\\runtime'], slotRoots: ['W:\\w1', 'W:\\w2'],
  protectedPaths: ['C:\\timon-home', 'C:\\Secrets'],
});
const on = {
  platform: 'win32' as const, fence: () => 'active' as const, systemDrive: 'C:', timonHome: 'C:\\timon-home',
  userProfile: 'C:\\Users\\op', manifest, drives: () => drives, grants: () => [] as string[],
};
const judge = (cwd: string, extra: Record<string, unknown> = {}) => judgeAgentCwd('a', cwd, { ...on, ...extra } as never);

test('a fixed data drive without grant is refused, with the path named', () => {
  const v = judge('D:\\wt\\timon-locks');
  assert.ok(v.refusal);
  assert.equal(v.refusal.path, 'D:\\wt\\timon-locks');
  assert.match(fencedCwdMessage(v.refusal), /D:\\wt\\timon-locks/);
  assert.match(fencedCwdMessage(v.refusal), /plan/i);
  assert.deepEqual(v.warnings, []);
});

test('the system drive, the worker drive and the slot roots stay allowed', () => {
  for (const cwd of ['C:\\work\\proj', 'c:/work/proj', 'W:\\w2\\missions\\x\\work', 'W:\\runtime\\bin']) {
    const v = judge(cwd);
    assert.equal(v.refusal, null, cwd);
    assert.deepEqual(v.warnings, [], cwd);
  }
  // a folder of that drive outside the slots is denied while the roots are folders ...
  assert.ok(judge('W:\\elsewhere').refusal);
  // ... and open once a slot root is the whole drive
  const whole = () => ({ ...manifest(), slotRoots: ['W:\\'] });
  assert.equal(judge('W:\\elsewhere', { manifest: whole }).refusal, null);
});

test('an NTFS volume labelled TimonWorkers and a non-fixed drive are not denied', () => {
  assert.equal(judge('E:\\repos\\x').refusal, null);
  assert.deepEqual(judge('E:\\repos\\x').warnings, []);
  assert.equal(judge('G:\\disc').refusal, null);
  // the label alone is not enough: the exFAT volume is denied like any fixed drive
  assert.ok(judge('F:\\x').refusal);
});

test('a worker root below a drive does not spare the drive', () => {
  const legacy = () => ({ ...manifest(), slotFolders: ['D:\\TimonWorkers\\w1'], slotRoots: ['D:\\TimonWorkers\\w1'] });
  assert.ok(judge('D:\\wt\\x', { manifest: legacy }).refusal);
  assert.equal(judge('D:\\TimonWorkers\\w1\\missions\\x', { manifest: legacy }).refusal, null);
});

test('the Timon home, protected paths and the operator profile on the system drive are refused', () => {
  for (const cwd of ['C:\\timon-home\\agents\\x', 'C:\\Secrets\\a', 'C:\\Users\\op\\proj']) {
    const v = judge(cwd);
    assert.ok(v.refusal, cwd);
    assert.deepEqual(v.warnings, [], cwd);
  }
});

test('a folder under a grant is not refused, and the doubt is a warning', () => {
  const v = judge('D:\\shared\\lib', { grants: () => ['D:\\shared'] });
  assert.equal(v.refusal, null);
  assert.equal(v.warnings.length, 1);
  assert.match(v.warnings[0]!, /D:\\shared/);
  // a sibling folder is not covered by the grant
  assert.ok(judge('D:\\sharedother', { grants: () => ['D:\\shared'] }).refusal);
});

test('an unreadable manifest, unknown volumes or an unclear fence warn instead of refusing', () => {
  const noManifest = judge('D:\\wt\\x', { manifest: () => null });
  assert.equal(noManifest.refusal, null);
  assert.equal(noManifest.warnings.length, 1);
  assert.match(noManifest.warnings[0]!, /manifest/i);

  const noDrives = judge('D:\\wt\\x', { drives: () => null });
  assert.equal(noDrives.refusal, null);
  assert.match(noDrives.warnings[0]!, /volume|drive/i);

  const unknownDrive = judge('Q:\\x');
  assert.equal(unknownDrive.refusal, null);
  assert.equal(unknownDrive.warnings.length, 1);

  const unclear = judge('D:\\wt\\x', { fence: () => 'unclear' as const });
  assert.equal(unclear.refusal, null);
  assert.match(unclear.warnings[0]!, /fence/i);

  // a path the contract cannot judge (a short name) is a warning, not a refusal
  const short = judge('D:\\PROGRA~1\\x');
  assert.equal(short.refusal, null);
  assert.equal(short.warnings.length, 1);
});

test('no verdict without an active fence, off Windows, or without a drive path', () => {
  const none = { refusal: null, warnings: [] };
  assert.deepEqual(judge('D:\\wt\\x', { fence: () => 'off' as const }), none);
  assert.deepEqual(judge('D:\\wt\\x', { platform: 'linux' }), none);
  assert.deepEqual(judge('/home/me/x'), none);
  assert.deepEqual(judgeAgentCwd('a', undefined, on as never), none);
  assert.deepEqual(judge('\\\\server\\share'), none);
});

test('an unreadable manifest warns on every drive, the system drive and the Timon home included', () => {
  for (const cwd of ['C:\\Secrets\\x', 'C:\\timon-home\\x', 'D:\\wt\\x', 'C:\\Users\\other\\x']) {
    const v = judge(cwd, { manifest: () => null });
    assert.equal(v.refusal, null, cwd);
    assert.equal(v.warnings.length, 1, cwd);
    assert.match(v.warnings[0]!, /manifest/i, cwd);
  }
});

test('an unknown volume label warns, a known label that is not TimonWorkers still refuses', () => {
  const unknown = judge('D:\\wt\\x', { drives: () => [{ id: 'D:', type: 3, label: undefined, fs: 'NTFS' }] });
  assert.equal(unknown.refusal, null);
  assert.equal(unknown.warnings.length, 1);
  assert.match(unknown.warnings[0]!, /label/i);
  // a known empty label is a known label
  assert.ok(judge('D:\\wt\\x', { drives: () => [{ id: 'D:', type: 3, label: '', fs: 'NTFS' }] }).refusal);
  assert.ok(judge('D:\\wt\\x').refusal);
});

// Live test 12 (12/12/2026): the General was refused at start because the main agent's configured cwd
// lay on D:, though its conversation runs in the General's own slot (wg), which the fence opens.
const { spawnsGeneralSlotConversation } = await import('./mission-cwd-fence.js');
const general = { generalSlot: 'wg', mainAgent: 'Jarvis', fenceOn: true };

test('the main agent conversation with a General slot is not judged by its configured cwd', () => {
  assert.equal(spawnsGeneralSlotConversation('jarvis', { sourceChannel: null, carriesLineage: false }, general), true);
  assert.equal(spawnsGeneralSlotConversation('Jarvis', { sourceChannel: 'web', carriesLineage: false }, general), true);
});

test('work the main agent hands on, other agents and no General slot are judged as before', () => {
  assert.equal(spawnsGeneralSlotConversation('Jarvis', { sourceChannel: null, carriesLineage: true }, general), false);
  assert.equal(spawnsGeneralSlotConversation('Jarvis', { sourceChannel: 'dispatcher', carriesLineage: false }, general), false);
  assert.equal(spawnsGeneralSlotConversation('helper', { sourceChannel: null, carriesLineage: false }, general), false);
  assert.equal(spawnsGeneralSlotConversation('Jarvis', { sourceChannel: null, carriesLineage: false }, { ...general, generalSlot: null }), false);
  assert.equal(spawnsGeneralSlotConversation('Jarvis', { sourceChannel: null, carriesLineage: false }, { ...general, fenceOn: false }), false);
  assert.equal(spawnsGeneralSlotConversation('Jarvis', { sourceChannel: null, carriesLineage: false }, { ...general, mainAgent: null }), false);
});
