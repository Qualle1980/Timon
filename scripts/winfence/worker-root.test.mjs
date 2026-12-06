/**
 * Guards for the worker drive (P16d-11): the workers root of the provision
 * plan, the drives the workers are denied on, the protected DACLs and the
 * script that moves an existing fence (`move-winfence-slot-root.ps1`).
 *
 * The static ones run anywhere. The others need Windows PowerShell; they call
 * the shared functions of `winfence-rights.ps1` on folders this test made
 * itself (their owner may always change their DACL: no administrator needed)
 * and on a made-up manifest. No account, no drive, no real slot is touched,
 * and `-Apply` is never run here: it is the operator's, in an elevated console.
 *
 * Run with: node --test scripts/winfence/worker-root.test.mjs
 * Each test names the wrong variant it catches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RIGHTS = join(HERE, 'winfence-rights.ps1');
const MOVE = join(HERE, 'move-winfence-slot-root.ps1');
const PROVISION = join(HERE, 'provision-winfence.ps1');
const UNINSTALL = join(HERE, 'uninstall-winfence.ps1');
const PLAN = JSON.parse(readFileSync(join(HERE, 'plan-steps.json'), 'utf8'));
const WINDOWS = { skip: process.platform !== 'win32' };

const OPERATOR = 'S-1-5-21-1-2-3-1000';
const GROUP = 'S-1-5-21-1-2-3-2000';
const W1 = 'S-1-5-21-1-2-3-1001';
const W2 = 'S-1-5-21-1-2-3-1002';
const SYSTEM = 'S-1-5-18';
const ADMINS = 'S-1-5-32-544';
const AUTHENTICATED = 'S-1-5-11';
const USERS = 'S-1-5-32-545';

const scratch = () => mkdtempSync(join(tmpdir(), 'winfence-worker-root-'));

/** Runs PowerShell statements after dot-sourcing the shared functions; `$A` holds the arguments. Returns its JSON. */
function ps(body, args = {}) {
  const dir = scratch();
  const script = join(dir, 'run.ps1');
  const argsFile = join(dir, 'args.json');
  writeFileSync(argsFile, JSON.stringify(args));
  writeFileSync(script, [
    'param([string]$Rights, [string]$ArgsFile)',
    'Set-StrictMode -Version Latest',
    "$ErrorActionPreference = 'Stop'",
    '. $Rights',
    '$A = (Get-Content -LiteralPath $ArgsFile -Raw -Encoding UTF8) | ConvertFrom-Json',
    body,
  ].join('\r\n'));
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, RIGHTS, argsFile], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, `PowerShell failed:\n${run.stdout}\n${run.stderr}`);
  return JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
}

/** The entries of an SDDL's DACL: `{ type, flags, rights, sid }`, and whether the DACL is protected. */
function dacl(sddl) {
  const match = /D:([A-Z]*)((?:\([^)]*\))*)/.exec(sddl);
  assert.ok(match, `no DACL in ${sddl}`);
  const aces = [...match[2].matchAll(/\(([^)]*)\)/g)].map(([, body]) => {
    const [type, flags, rights, , , sid] = body.split(';');
    return { type, flags, rights, sid };
  });
  return { protected: match[1].includes('P'), aces };
}
const ALIAS = { SY: SYSTEM, BA: ADMINS, AU: AUTHENTICATED, BU: USERS };
const sidOf = (ace) => ALIAS[ace.sid] ?? ace.sid;
const FULL = new Set(['FA', '0x1f01ff']);

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

test('the real plan names the workers root by a marker, and its ACL steps keep the worker accounts out of everything but their slot (wrong: the plan hard-codes D:\\TimonWorkers again, or a worker account may write the runtime folder)', () => {
  assert.equal(PLAN.default.config.workersRoot, '__WORKER_ROOT__');
  assert.equal(JSON.stringify(PLAN.default).includes('TimonWorkers'), false, 'no folder of the data drive in the real plan');
  for (const bundle of [PLAN.default, PLAN.throwaway]) {
    const rootOf = bundle.config.workersRoot;
    const step = (id) => bundle.steps.find((s) => s.id === id);
    // The workers root: nobody but SYSTEM and the administrators writes, the operator reads, the group only stats.
    const root = step('acl-workers-root');
    assert.deepEqual([root.path, root.writeAces, root.readAces, root.statAces, root.denyAces], [rootOf, [], [{ sid: '$operator' }], [{ sid: '$group' }], []]);
    // The runtime folder: the operator writes, the group reads; no slot and no capability SID is named.
    const runtime = step('acl-runtime');
    assert.deepEqual([runtime.path, runtime.writeAces, runtime.readAces, runtime.denyAces], [`${rootOf}\\runtime`, [{ sid: '$operator' }], [{ sid: '$group' }], []]);
    assert.equal('statAces' in runtime, false);
    assert.equal(JSON.stringify(runtime).includes('$slot') || JSON.stringify(runtime).includes('$capability'), false);
    assert.deepEqual(step('folder-runtime'), { id: 'folder-runtime', kind: 'create-folder', path: `${rootOf}\\runtime`, owner: 'operator' });
    // A slot root is as before: its account and the operator.
    assert.deepEqual(step('acl-w1-root').writeAces, [{ sid: '$slot:w1' }, { sid: '$capability:w1' }, { sid: '$operator' }]);
    // The root's DACL is set before anything below it, the folders are made before any DACL.
    const order = bundle.steps.map((s) => s.id);
    assert.ok(order.indexOf('folder-runtime') < order.indexOf('acl-workers-root'));
    assert.ok(order.indexOf('acl-workers-root') < order.indexOf('acl-w1-root') && order.indexOf('acl-w2-root') < order.indexOf('acl-runtime'));
    // No step makes the workers root itself: an uninstall, which removes every folder it made, must never remove a drive.
    assert.equal(bundle.steps.some((s) => s.kind === 'create-folder' && s.path === rootOf), false);
  }
});

test('the scripts pass the workers root on wherever a drive is denied or a path expanded (wrong: provisioning sets the deny on the worker drive, or uninstall expands the plan to a root the fence never had)', () => {
  const provision = readFileSync(PROVISION, 'utf8');
  const uninstall = readFileSync(UNINSTALL, 'utf8');
  const move = readFileSync(MOVE, 'utf8');
  assert.match(provision, /\[string\]\$WorkerRoot = ''/);
  assert.match(provision, /Resolve-FenceWorkerRoot -WorkerRoot \$WorkerRoot/);
  // Every call that sets or removes the deny names the workers root; none is left bare.
  for (const [name, text] of [['provision', provision], ['uninstall', uninstall]]) {
    const calls = text.split(/\r?\n/).filter((line) => /^\s*Set-FenceDriveDeny\b/.test(line));
    assert.ok(calls.length >= 1, `${name} calls Set-FenceDriveDeny`);
    for (const call of calls) assert.match(call, /-WorkerRoots @\(\$script:ResolvedWorkerRoot\)/, `${name}: ${call.trim()}`);
  }
  // Uninstall goes by the manifest's slot roots, not by what a provisioning of today would choose.
  assert.match(uninstall, /Split-Path -Parent \(\[string\]@\(\$manifest\.slots\)\[0\]\.root\)/);
  assert.match(uninstall, /Restore-FenceDacl/);
  // The move never sets a deny and never falls back to a folder of the data drive.
  assert.equal(/Set-FenceDriveDeny/.test(move), false);
  assert.match(move, /Resolve-FenceWorkerRoot -WorkerRoot \$WorkerRoot -Fallback ''/);
  for (const never of [/\bNew-LocalUser\b/, /\bSet-LocalUser\b/, /\bRegister-ScheduledTask\b/, /\bSet-ScheduledTask\b/, /\bRemove-Item\b/, /\bNew-LocalGroup\b/, /\bAdd-LocalGroupMember\b/]) {
    assert.equal(never.test(move), false, `the move changes no account, task or old folder: ${never}`);
  }
});

// ---------------------------------------------------------------------------
// Which drive is the workers', which drives are denied
// ---------------------------------------------------------------------------

/** A made-up set of disks in place of the machine's. */
const DISKS = [
  'function Get-FenceFixedDisks {',
  '  $fixed = @(',
  "  [pscustomobject]@{ DeviceID = $env:SystemDrive.TrimEnd('\\'); VolumeName = 'Windows'; FileSystem = 'NTFS' },",
  "  [pscustomobject]@{ DeviceID = 'D:'; VolumeName = 'Data'; FileSystem = 'NTFS' },",
  "  [pscustomobject]@{ DeviceID = 'E:'; VolumeName = 'TimonWorkers'; FileSystem = 'exFAT' })",
  '  $more = @($A.extra | ForEach-Object { [pscustomobject]@{ DeviceID = $_.id; VolumeName = $_.label; FileSystem = $_.fs } })',
  '  @($fixed + $more)',
  '}',
].join('\r\n');
const pick = (calls) => `${DISKS}\r\n$out = [ordered]@{}\r\n${calls}\r\n$out | ConvertTo-Json -Compress -Depth 5`;
const tryRoot = (name, call) => `try { $out.${name} = ${call} } catch { $out.${name} = 'refused: ' + $_.Exception.Message }`;

test('the deny never lands on the worker drive, and a whole drive is taken only when it is the labelled worker volume (wrong: W:\\ gets the deny and no MCP server starts; or -WorkerRoot D:\\ strips the data drive\'s own DACL)', WINDOWS, () => {
  const calls = [
    '$out.deny = @(Get-FenceDenyDrives)',
    "$out.denyNamed = @(Get-FenceDenyDrives -WorkerRoots @('D:\\TimonWorkers'))",
    "$out.denyWholeDrive = @(Get-FenceDenyDrives -WorkerRoots @('d:'))",
    '$out.volumes = @(Get-FenceWorkerVolumes)',
    tryRoot('auto', "Resolve-FenceWorkerRoot -WorkerRoot ''"),
    tryRoot('folder', "Resolve-FenceWorkerRoot -WorkerRoot 'D:\\TimonWorkers\\'"),
    tryRoot('dataDrive', "Resolve-FenceWorkerRoot -WorkerRoot 'D:\\'"),
    tryRoot('wrongFs', "Resolve-FenceWorkerRoot -WorkerRoot 'E:\\'"),
    tryRoot('relative', "Resolve-FenceWorkerRoot -WorkerRoot 'workers'"),
    tryRoot('unc', "Resolve-FenceWorkerRoot -WorkerRoot '\\\\server\\share'"),
    tryRoot('noFallback', "Resolve-FenceWorkerRoot -WorkerRoot '' -Fallback ''"),
    "$out.expandRoot = Expand-FenceWorkerRoot '__WORKER_ROOT__' 'W:\\'",
    "$out.expandSlot = Expand-FenceWorkerRoot '__WORKER_ROOT__\\w1\\repo' 'W:\\'",
    "$out.expandFolder = Expand-FenceWorkerRoot '__WORKER_ROOT__\\runtime' 'D:\\TimonWorkers'",
    "$out.expandOther = Expand-FenceWorkerRoot 'C:\\Users\\x' 'W:\\'",
  ].join('\r\n');

  // The machine as it is today: the worker drive mounted as W:.
  const withW = ps(pick(calls), { extra: [{ id: 'W:', label: 'TimonWorkers', fs: 'NTFS' }, { id: 'X:', label: 'TimonWorkers', fs: 'NTFS' }] });
  assert.deepEqual(withW.deny, ['D:\\', 'E:\\'], 'W: and X: carry the label: never denied; an exFAT volume with the label is no worker drive');
  assert.deepEqual(withW.volumes, ['W:\\', 'X:\\']);
  assert.equal(withW.auto, 'W:\\', 'W: first');
  assert.equal(withW.folder, 'D:\\TimonWorkers', 'a folder is always accepted, without its trailing backslash');
  assert.deepEqual(withW.denyNamed, ['D:\\', 'E:\\'], 'a folder as workers root spares no drive: D: stays denied');
  assert.match(withW.dataDrive, /^refused: D:\\ is not a worker drive/);
  assert.match(withW.wrongFs, /^refused: E:\\ is not a worker drive/);
  assert.match(withW.relative, /^refused: the workers root must be a local absolute path/);
  assert.match(withW.unc, /^refused: the workers root must be a local absolute path/);
  assert.equal(withW.noFallback, 'W:\\');
  assert.deepEqual([withW.expandRoot, withW.expandSlot, withW.expandFolder, withW.expandOther], ['W:\\', 'W:\\w1\\repo', 'D:\\TimonWorkers\\runtime', 'C:\\Users\\x']);
  // Even a caller that names a whole drive as the workers' gets it spared: the deny must never land there.
  assert.deepEqual(withW.denyWholeDrive, ['E:\\']);

  // A machine without a worker drive: as before P16d-11, and the move has nowhere to go.
  const without = ps(pick(calls), { extra: [] });
  assert.deepEqual(without.deny, ['D:\\', 'E:\\']);
  assert.equal(without.auto, 'D:\\TimonWorkers');
  assert.match(without.noFallback, /^refused: no worker drive found/);
});

// ---------------------------------------------------------------------------
// The protected DACLs, on folders of this test's own
// ---------------------------------------------------------------------------

test('the workers root, a slot root and the runtime folder get exactly the plan\'s entries, and a second run changes nothing (wrong: the root keeps its defaults for every signed-in account; the group lists the root or writes the runtime; a repeated run rewrites every DACL)', WINDOWS, () => {
  const base = scratch();
  const dirs = { root: join(base, 'root'), slot: join(base, 'root', 'w1'), runtime: join(base, 'root', 'runtime') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dirs.runtime, 'old.mjs'), '// a file made before the DACL');
  // A drive root comes with entries for every signed-in account: put the same on the folder first.
  const seeded = spawnSync('icacls.exe', [dirs.root, '/grant', `*${AUTHENTICATED}:(OI)(CI)M`, `*${USERS}:(OI)(CI)RX`], { encoding: 'utf8', windowsHide: true });
  assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);

  const body = [
    '$section = [Security.AccessControl.AccessControlSections]::Access',
    'function Read-Dacl([string]$Path) { (Get-Item -LiteralPath $Path -Force).GetAccessControl($section).GetSecurityDescriptorSddlForm($section) }',
    '$out = [ordered]@{}',
    // The operator of this made-up fence is the account that runs the test: it must still reach its own folders.
    '$mine = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$out.me = $mine',
    '$out.before = Read-Dacl $A.root',
    '$plan = @(',
    '  @{ name = "root"; path = $A.root; entries = (Get-FenceAclEntries -Read @($mine) -Stat @($A.group)) },',
    '  @{ name = "slot"; path = $A.slot; entries = (Get-FenceAclEntries -Write @($A.w1, $mine)) },',
    '  @{ name = "runtime"; path = $A.runtime; entries = (Get-FenceAclEntries -Write @($mine) -Read @($A.group)) })',
    '$out.first = @($plan | ForEach-Object { Set-FenceProtectedAcl -Path $_.path -Entries $_.entries })',
    '$out.second = @($plan | ForEach-Object { Set-FenceProtectedAcl -Path $_.path -Entries $_.entries })',
    'foreach ($p in $plan) { $out[$p.name] = Read-Dacl $p.path }',
    '$out.child = Read-Dacl (Join-Path $A.runtime "old.mjs")',
    // A mission's own folder, made by the daemon (the operator) after provisioning, as `fenced-landing.ts` does.
    '$work = Join-Path $A.slot "missions\\m-1\\work\\in"',
    '[void](New-Item -ItemType Directory -Path $work -Force)',
    '$out.mission = Read-Dacl $work',
    // The owner of these folders takes them back, so the test can remove them.
    'foreach ($p in $plan) { [void](Set-FenceProtectedAcl -Path $p.path -Entries (Get-FenceAclEntries -Write @($mine))) }',
    '$out | ConvertTo-Json -Compress -Depth 5',
  ].join('\r\n');
  const out = ps(body, { ...dirs, group: GROUP, w1: W1 });
  const ME = out.me;

  assert.ok(dacl(out.before).aces.some((ace) => sidOf(ace) === AUTHENTICATED), 'the folder started with an entry for every signed-in account');
  assert.deepEqual(out.first, ['set', 'set', 'set']);
  assert.deepEqual(out.second, ['unchanged', 'unchanged', 'unchanged'], 'a second run finds every DACL right');

  const entries = (sddl) => dacl(sddl).aces.map((ace) => `${ace.type};${ace.flags};${FULL.has(ace.rights) ? 'FULL' : ace.rights.toLowerCase()};${sidOf(ace)}`).sort();
  for (const name of ['root', 'slot', 'runtime']) {
    assert.equal(dacl(out[name]).protected, true, `${name}: nothing is inherited from above`);
    for (const broad of [AUTHENTICATED, USERS, 'S-1-1-0']) assert.equal(dacl(out[name]).aces.some((ace) => sidOf(ace) === broad), false, `${name}: no entry for ${broad}`);
    assert.equal(dacl(out[name]).aces.every((ace) => ace.type === 'A'), true, `${name}: no deny entry`);
  }
  // 0x1200a9 read and run, 0x1301bf modify, 0x100080 read attributes + synchronize.
  assert.deepEqual(entries(out.root), [
    `A;;0x100080;${GROUP}`, `A;OICI;0x1200a9;${ME}`, `A;OICI;FULL;${SYSTEM}`, `A;OICI;FULL;${ADMINS}`,
  ].sort(), 'the worker group may ask the root for its attributes and nothing else, on the root alone');
  assert.deepEqual(entries(out.slot), [
    `A;OICI;0x1301bf;${ME}`, `A;OICI;0x1301bf;${W1}`, `A;OICI;FULL;${SYSTEM}`, `A;OICI;FULL;${ADMINS}`,
  ].sort());
  assert.deepEqual(entries(out.runtime), [
    `A;OICI;0x1200a9;${GROUP}`, `A;OICI;0x1301bf;${ME}`, `A;OICI;FULL;${SYSTEM}`, `A;OICI;FULL;${ADMINS}`,
  ].sort(), 'the worker group reads and runs the runtime folder; only the operator changes it');
  // A file that was there before inherits the new entries: the group reads it, and cannot delete or rename it.
  const child = dacl(out.child).aces.find((ace) => sidOf(ace) === GROUP);
  assert.equal(child?.rights.toLowerCase(), '0x1200a9', out.child);
  // A6: each mission works in `<slot>\missions\<mission>\work`. The slot account has there, inherited,
  // the same modify right it has on the slot root, and no one else gains a right.
  const inherited = dacl(out.mission).aces.filter((ace) => ace.flags.includes('ID'));
  assert.equal(dacl(out.mission).protected, false, out.mission);
  assert.equal(inherited.find((ace) => sidOf(ace) === W1)?.rights.toLowerCase(), '0x1301bf', out.mission);
  assert.deepEqual([...new Set(dacl(out.mission).aces.map(sidOf))].sort(), [ME, W1, SYSTEM, ADMINS].sort(), out.mission);
});

// ---------------------------------------------------------------------------
// The manifest of a moved fence
// ---------------------------------------------------------------------------

function oldManifest(home) {
  return {
    version: 1, windowsBuild: '26300', group: { name: 'timon-workers', sid: GROUP },
    slots: [
      { id: 'w1', account: 'timon-w1', sid: W1, root: 'D:\\TimonWorkers\\w1', profile: 'C:\\Users\\timon-w1', task: { name: 'TimonWinfence-w1', guid: '\\TimonWinfence-w1' }, capabilitySid: W1 },
      { id: 'w2', account: 'timon-w2', sid: W2, root: 'D:\\TimonWorkers\\w2', profile: 'C:\\Users\\timon-w2', task: { name: 'TimonWinfence-w2', guid: '\\TimonWinfence-w2' }, capabilitySid: W2 },
    ],
    launcher: { path: 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe', sha256: 'a'.repeat(64) },
    policy: { path: 'C:\\ProgramData\\Timon\\winfence\\policy', sha256: 'b'.repeat(64) },
    protectedPaths: [home],
    acls: [
      { path: 'D:\\TimonWorkers\\w1', sddlBefore: 'D:AI(old-w1)', sddlAfter: 'D:P(slot-w1)' },
      { path: 'D:\\TimonWorkers\\w2', sddlBefore: 'D:AI(old-w2)', sddlAfter: 'D:P(slot-w2)' },
      { path: home, sddlBefore: 'D:AI(home-before)', sddlAfter: 'D:AI(home-after)' },
    ],
    createdAt: '2026-11-29T10:00:00.0000000Z',
  };
}

test('a moved manifest names the new slot roots, the runtime folder and their ACLs, and nothing else changes (wrong: an account or a task is rewritten; the old roots\' records stay and uninstall restores a DACL on D:\\; a second run records the fence\'s own DACL as the one to go back to)', WINDOWS, () => {
  const home = 'D:\\timon-live-home';
  const records = (after) => ['W:\\', 'W:\\w1', 'W:\\w2', 'W:\\runtime'].map((path) => ({ path, sddlBefore: `D:AI(before ${path})`, sddlAfter: `D:P(${after} ${path})` }));
  const body = [
    '$first = Get-FenceMovedManifest -Manifest $A.manifest -WorkerRoot "w:" -AclRecords @($A.records)',
    '$json = $first.manifest | ConvertTo-Json -Depth 8',
    // The second run reads what the first wrote, and sees the DACLs the first one set as "before".
    '$again = Get-FenceMovedManifest -Manifest ($json | ConvertFrom-Json) -WorkerRoot "W:\\" -AclRecords @($A.rerun)',
    '$drift = Get-FenceMovedManifest -Manifest ($json | ConvertFrom-Json) -WorkerRoot "W:\\" -AclRecords @($A.drift)',
    '[ordered]@{ manifest = $first.manifest; changed = $first.changed; oldRoots = @($first.oldRoots); againChanged = $again.changed; againJson = (($again.manifest | ConvertTo-Json -Depth 8) -eq $json); againOld = @($again.oldRoots).Count; driftChanged = $drift.changed; driftAcls = $drift.manifest.acls } | ConvertTo-Json -Compress -Depth 9',
  ].join('\r\n');
  const before = oldManifest(home);
  const rerun = records('first').map((r) => ({ ...r, sddlBefore: r.sddlAfter }));
  const out = ps(body, { manifest: before, records: records('first'), rerun, drift: rerun.map((r) => ({ ...r, sddlAfter: `D:P(repaired ${r.path})` })) });

  assert.equal(out.changed, true);
  assert.deepEqual(out.oldRoots, ['D:\\TimonWorkers\\w1', 'D:\\TimonWorkers\\w2']);
  const after = out.manifest;
  assert.deepEqual(after.slots.map((s) => s.root), ['W:\\w1', 'W:\\w2']);
  assert.equal(after.runtime, 'W:\\runtime');
  // Everything but the roots, the runtime folder and the ACL records is what it was.
  const same = (m) => ({ ...m, slots: m.slots.map(({ root: _root, ...slot }) => slot), acls: null, runtime: null });
  assert.deepEqual(same(after), same(before));
  assert.deepEqual(after.acls.map((r) => r.path), [home, 'W:\\', 'W:\\w1', 'W:\\w2', 'W:\\runtime'], 'the old slot roots\' records are gone, the Timon home\'s stays');
  assert.deepEqual(after.acls[0], before.acls[2]);
  assert.deepEqual(after.acls[1], { path: 'W:\\', sddlBefore: 'D:AI(before W:\\)', sddlAfter: 'D:P(first W:\\)' });
  // A second run: nothing changes, and the manifest is byte for byte the same.
  assert.deepEqual([out.againChanged, out.againJson, out.againOld], [false, true, 0]);
  // A DACL repaired since: its record follows, but the state to go back to stays the one before the fence.
  assert.equal(out.driftChanged, true);
  assert.deepEqual(out.driftAcls.find((r) => r.path === 'W:\\w1'), { path: 'W:\\w1', sddlBefore: 'D:AI(before W:\\w1)', sddlAfter: 'D:P(repaired W:\\w1)' });
});

test('the move previews by default and changes nothing (wrong: a preview creates the folders, sets a DACL or rewrites the manifest)', WINDOWS, () => {
  const base = scratch();
  const home = join(base, 'home');
  const target = join(base, 'workers');
  mkdirSync(join(home, 'winfence'), { recursive: true });
  const manifestPath = join(home, 'winfence', 'manifest.json');
  const text = JSON.stringify(oldManifest(home), null, 2);
  writeFileSync(manifestPath, text);
  const run = (...args) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', MOVE, '-TimonHome', home, ...args], { encoding: 'utf8', windowsHide: true });

  const preview = run('-WorkerRoot', target, '-OperatorSid', OPERATOR);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /PREVIEW \(pass -Apply to change the machine\)/);
  assert.match(preview.stdout, /Preview only: no folder, ACL or manifest was changed\./);
  assert.ok(preview.stdout.includes(`w1  timon-w1  ->  ${target}\\w1  (from D:\\TimonWorkers\\w1)`), preview.stdout);
  assert.ok(preview.stdout.includes(`Runtime folder: ${target}\\runtime (new in the manifest)`), preview.stdout);
  // What each account gets is shown: the worker group only stats the root, reads the runtime folder.
  assert.ok(preview.stdout.includes(`${GROUP}: ReadAttributes, Synchronize, this folder only`), preview.stdout);
  assert.ok(preview.stdout.includes(`${GROUP}: ReadAndExecute, and all below`), preview.stdout);
  assert.ok(preview.stdout.includes(`${W1}: Modify, and all below`), preview.stdout);
  assert.equal(new RegExp(`${GROUP}: (Modify|FullControl|Write)`).test(preview.stdout), false, 'the worker group never gets a right to change');
  assert.equal(existsSync(target), false, 'no folder was made');
  assert.equal(readFileSync(manifestPath, 'utf8'), text, 'the manifest is untouched');
  assert.deepEqual(readdirSync(join(home, 'winfence')), ['manifest.json'], 'no backup, no other file');

  // A whole drive that is no worker volume, and a home without a fence: refused before anything is shown as a plan.
  const drive = run('-WorkerRoot', `${process.env.SystemDrive ?? 'C:'}\\`);
  assert.notEqual(drive.status, 0);
  assert.match(drive.stdout + drive.stderr, /is not a worker drive/);
  const empty = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', MOVE, '-TimonHome', join(base, 'nowhere'), '-WorkerRoot', target], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stdout + empty.stderr, /no manifest at/);
});

// ---------------------------------------------------------------------------
// The broker restart (Lauf C: a task started right after Stop-ScheduledTask exits 71)
// ---------------------------------------------------------------------------

/** Replaces the task cmdlets with fakes: the old broker ends after `$A.endsAfter` polls. Every call lands in $log. */
const FAKE_TASK = [
  '$script:log = New-Object System.Collections.ArrayList',
  '$script:polls = 0',
  "function Stop-ScheduledTask { param($TaskName, $ErrorAction) [void]$script:log.Add(\"stop $TaskName\") }",
  "function Start-ScheduledTask { param($TaskName) [void]$script:log.Add(\"start $TaskName\") }",
  "function Get-ScheduledTask { param($TaskName, $ErrorAction) [pscustomobject]@{ State = $(if ($script:polls -lt $A.endsAfter) { 'Running' } else { 'Ready' }); Actions = @([pscustomobject]@{ Arguments = 'broker --policy \"C:/p/w1.policy\"' }) } }",
  "function Get-FenceBrokerProcess { param($TaskName) $script:polls++; [void]$script:log.Add(\"poll $script:polls\"); if ($script:polls -le $A.endsAfter) { @([pscustomobject]@{ ProcessId = 4711 }) } else { @() } }",
].join('\r\n');

test('Restart-FenceBroker starts the task only after the old broker has ended (wrong: Start-ScheduledTask follows Stop at once and the new broker exits 71)', WINDOWS, () => {
  const out = ps([
    FAKE_TASK,
    'Restart-FenceBroker -TaskName TimonWinfence-w1 -TimeoutSeconds 10 -PollMilliseconds 1',
    '@{ log = @($script:log) } | ConvertTo-Json -Compress',
  ].join('\r\n'), { endsAfter: 3 });
  assert.deepEqual(out.log, ['stop TimonWinfence-w1', 'poll 1', 'poll 2', 'poll 3', 'poll 4', 'start TimonWinfence-w1']);
});

test('Restart-FenceBroker refuses to start beside a broker that never ends (wrong: it starts anyway, or waits forever)', WINDOWS, () => {
  const out = ps([
    FAKE_TASK,
    '$err = $null',
    'try { Restart-FenceBroker -TaskName TimonWinfence-w2 -TimeoutSeconds 1 -PollMilliseconds 50 } catch { $err = $_.Exception.Message }',
    '@{ log = @($script:log); err = $err } | ConvertTo-Json -Compress',
  ].join('\r\n'), { endsAfter: 1000000 });
  assert.ok(!out.log.some((l) => l.startsWith('start')), `started anyway: ${out.log.join(', ')}`);
  assert.match(out.err, /TimonWinfence-w2 still running 1 s after Stop-ScheduledTask .*pid 4711.*exit 71/);
});

test('Get-FenceBrokerProcess names only the slot\'s own broker, and an unreadable command line as its own (wrong: the other slot\'s broker blocks the restart, or an unreadable one is ignored)', WINDOWS, () => {
  const out = ps([
    "function Get-ScheduledTask { param($TaskName, $ErrorAction) [pscustomobject]@{ Actions = @([pscustomobject]@{ Arguments = 'broker --policy \"C:/p/w1.policy\"' }) } }",
    'function Get-CimInstance { param($ClassName, $Filter) @(',
    "  [pscustomobject]@{ ProcessId = 1; CommandLine = '\"C:/x/timon-winfence.exe\" broker --policy \"C:/p/w1.policy\"' },",
    "  [pscustomobject]@{ ProcessId = 2; CommandLine = '\"C:/x/timon-winfence.exe\" broker --policy \"C:/p/w2.policy\"' },",
    '  [pscustomobject]@{ ProcessId = 3; CommandLine = $null }) }',
    '@{ ids = @(Get-FenceBrokerProcess -TaskName TimonWinfence-w1 | ForEach-Object { $_.ProcessId }) } | ConvertTo-Json -Compress',
  ].join('\r\n'));
  assert.deepEqual(out.ids, [1, 3]);
});

test('provision restarts the brokers through Restart-FenceBroker (wrong: Stop-ScheduledTask and Start-ScheduledTask back to back again)', () => {
  const provision = readFileSync(PROVISION, 'utf8');
  assert.match(provision, /Restart-FenceBroker -TaskName \$taskName/);
  assert.doesNotMatch(provision, /Start-ScheduledTask/);
});
