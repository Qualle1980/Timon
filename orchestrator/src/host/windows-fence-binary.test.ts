/**
 * timon-winfence, the Windows mission launcher (P16b slice 2): where the
 * daemon finds it, what its probe says, and how a release that ships it tells
 * an altered launcher (`tampered`) from a machine without one (`unsupported`).
 *
 * Pure logic on made-up files in a fresh temp folder: the platform is passed
 * in, so these run the same on Linux CI. The real launcher's behaviour is in
 * windows-fence-run.win.test.ts (Windows only).
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseWinfenceProbe, winfenceBinaryCandidates, winfenceDeclaredByRelease, winfenceStatus, WINFENCE_EXIT,
  WINFENCE_PROBE_WIRE, WINFENCE_RELEASE_FILE, type WinfenceProbe,
} from './windows-fence-binary.js';
import { WINFENCE_WIRE_HEADER } from './windows-fence-contract.js';

const READY_PROBE: WinfenceProbe = { available: true, answered: true, wire: 1, outerJob: false };

/** A fresh orchestrator root and Program Files folder, with nothing in them. */
function scratch(): { root: string; programFiles: string } {
  const dir = mkdtempSync(join(tmpdir(), 'timon-winfence-bin-'));
  const root = join(dir, 'checkout', 'orchestrator');
  const programFiles = join(dir, 'Program Files');
  mkdirSync(root, { recursive: true });
  mkdirSync(programFiles, { recursive: true });
  return { root, programFiles };
}

function put(file: string, bytes: string): string {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, bytes);
  return createHash('sha256').update(bytes).digest('hex');
}

// Probe ----------------------------------------------------------------------

test('a probe that names the wire, a job object and no outer job is ready (wrong: a working launcher reads as broken)', () => {
  assert.deepEqual(parseWinfenceProbe('timon-winfence/1 job-object=yes outer-job=no\n', 0), READY_PROBE);
});

test('a probe inside an outer job is still ready and says so (wrong: the outer job goes unreported, N-J5)', () => {
  assert.deepEqual(parseWinfenceProbe('timon-winfence/1 job-object=yes outer-job=yes\r\n', 0),
    { available: true, answered: true, wire: 1, outerJob: true });
});

test('a probe without a job object is an answer, not a broken launcher (wrong: a refusing OS reads as tampering)', () => {
  const probe = parseWinfenceProbe('timon-winfence/1 job-object=no outer-job=no\n', WINFENCE_EXIT.unavailable);
  assert.equal(probe.available, false);
  assert.equal(probe.answered, true);
  assert.match(probe.reason ?? '', /job object/);
});

test('a probe of another wire version is no answer (wrong: Timon writes requests the launcher misreads)', () => {
  const probe = parseWinfenceProbe('timon-winfence/2 job-object=yes outer-job=no\n', 0);
  assert.equal(probe.available, false);
  assert.equal(probe.answered, false);
  assert.match(probe.reason ?? '', /wire/);
});

test('garbage, silence or a success status without the line are no answer (wrong: any exit 0 counts as a launcher)', () => {
  for (const [out, status] of [['', 0], ['hello\n', 0], ['landlock-abi=6 seccomp=yes\n', 0], ['timon-winfence/1 job-object=maybe outer-job=no', 0]] as const) {
    const probe = parseWinfenceProbe(out, status);
    assert.equal(probe.answered, false, out);
    assert.equal(probe.available, false, out);
  }
});

test('a ready line with a failing status is not ready (wrong: the status is ignored)', () => {
  const probe = parseWinfenceProbe('timon-winfence/1 job-object=yes outer-job=no\n', 71);
  assert.equal(probe.available, false);
});

test('the probe wire is the request header (wrong: the probe and the request format drift apart)', () => {
  assert.equal(`timon-winfence/${WINFENCE_PROBE_WIRE}`, WINFENCE_WIRE_HEADER);
});

// Where it lies --------------------------------------------------------------

test('the admin-owned install comes before the build folder of a checkout', () => {
  const { root, programFiles } = scratch();
  assert.deepEqual(winfenceBinaryCandidates(root, 'x64', programFiles), [
    join(programFiles, 'Timon', 'winfence', 'timon-winfence.exe'),
    join(root, '..', 'native', 'timon-winfence', 'build', 'win32-x64', 'timon-winfence.exe'),
  ]);
});

// Status ---------------------------------------------------------------------

test('off Windows the status is unsupported, whatever lies on disk (wrong: a Linux daemon probes an .exe)', () => {
  const { root, programFiles } = scratch();
  put(winfenceBinaryCandidates(root, 'x64', programFiles)[1]!, 'exe');
  const status = winfenceStatus({ platform: 'linux', orchestratorRoot: root, programFiles, arch: 'x64', release: null, probe: () => READY_PROBE });
  assert.equal(status.state, 'unsupported');
});

test('a checkout without a built launcher is unsupported, not tampered (wrong: a missing cargo reads as an attack)', () => {
  const { root, programFiles } = scratch();
  let probed = false;
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release: null, probe: () => { probed = true; return READY_PROBE; } });
  assert.equal(status.state, 'unsupported');
  assert.match(status.state === 'unsupported' ? status.reason : '', /no Windows fence launcher/);
  assert.equal(probed, false);
});

test('a built launcher in a checkout that answers its probe is ready', () => {
  const { root, programFiles } = scratch();
  const built = winfenceBinaryCandidates(root, 'x64', programFiles)[1]!;
  put(built, 'exe');
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release: null, probe: () => READY_PROBE });
  assert.deepEqual(status, { state: 'ready', binary: built, outerJob: false });
});

test('a checkout launcher that does not answer is unsupported (wrong: a half-built checkout reads as tampered)', () => {
  const { root, programFiles } = scratch();
  put(winfenceBinaryCandidates(root, 'x64', programFiles)[1]!, 'exe');
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release: null,
    probe: () => ({ available: false, answered: false, wire: 0, outerJob: false, reason: 'no answer' }) });
  assert.equal(status.state, 'unsupported');
});

test('a release that lists the launcher but lacks the installed copy is tampered (wrong: a deleted launcher reads as an old OS)', () => {
  const { root, programFiles } = scratch();
  const release = { files: { [WINFENCE_RELEASE_FILE]: 'a'.repeat(64) } };
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release, probe: () => READY_PROBE });
  assert.equal(status.state, 'tampered');
  assert.match(status.state === 'tampered' ? status.reason : '', /missing/);
});

test('an installed launcher with another hash than the release signed is tampered (wrong: a replaced launcher runs missions)', () => {
  const { root, programFiles } = scratch();
  put(winfenceBinaryCandidates(root, 'x64', programFiles)[0]!, 'replaced');
  const release = { files: { [WINFENCE_RELEASE_FILE]: createHash('sha256').update('signed').digest('hex') } };
  let probed = false;
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release, probe: () => { probed = true; return READY_PROBE; } });
  assert.equal(status.state, 'tampered');
  assert.match(status.state === 'tampered' ? status.reason : '', /signed/);
  assert.equal(probed, false, 'a file with the wrong hash must never run');
});

test('in a release, a built copy in the checkout never stands in for the installed one (wrong: a user-writable build folder gains trust)', () => {
  const { root, programFiles } = scratch();
  const digest = put(winfenceBinaryCandidates(root, 'x64', programFiles)[1]!, 'signed');
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64',
    release: { files: { [WINFENCE_RELEASE_FILE]: digest } }, probe: () => READY_PROBE });
  assert.equal(status.state, 'tampered');
});

test('the signed installed launcher that answers is ready; one that does not answer is tampered', () => {
  const { root, programFiles } = scratch();
  const installed = winfenceBinaryCandidates(root, 'x64', programFiles)[0]!;
  const release = { files: { [WINFENCE_RELEASE_FILE]: put(installed, 'signed') } };
  assert.deepEqual(winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release, probe: () => READY_PROBE }),
    { state: 'ready', binary: installed, outerJob: false });
  const silent = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release,
    probe: () => ({ available: false, answered: false, wire: 0, outerJob: false, reason: 'no answer' }) });
  assert.equal(silent.state, 'tampered');
});

test('a signed launcher whose OS refuses a job object is unsupported (wrong: an OS limit reads as tampering)', () => {
  const { root, programFiles } = scratch();
  const installed = winfenceBinaryCandidates(root, 'x64', programFiles)[0]!;
  const release = { files: { [WINFENCE_RELEASE_FILE]: put(installed, 'signed') } };
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release,
    probe: () => ({ available: false, answered: true, wire: 1, outerJob: false, reason: 'this Windows refuses a job object' }) });
  assert.equal(status.state, 'unsupported');
});

test('an unverified manifest that lists the launcher makes the status stricter, never ready from the build folder', () => {
  const { root, programFiles } = scratch();
  put(winfenceBinaryCandidates(root, 'x64', programFiles)[1]!, 'exe');
  writeFileSync(join(root, 'release-manifest.json'), JSON.stringify({ files: { [WINFENCE_RELEASE_FILE]: 'x' } }));
  assert.deepEqual(winfenceDeclaredByRelease(root, null), { declared: true, digest: null });
  const status = winfenceStatus({ platform: 'win32', orchestratorRoot: root, programFiles, arch: 'x64', release: null, probe: () => READY_PROBE });
  assert.equal(status.state, 'tampered');
});

test('a verified inventory without the launcher keeps the checkout rule (wrong: an older release reads as tampered)', () => {
  const { root } = scratch();
  assert.deepEqual(winfenceDeclaredByRelease(root, { files: { 'native/timon-fence': 'x' } }), { declared: false, digest: null });
});

// One golden file for both sides ---------------------------------------------

test('the Rust reader tests the same golden file as the TypeScript writer (wrong: each side checks a private copy that drifts)', () => {
  const wire = readFileSync(fileURLToPath(new URL('../../../native/timon-winfence/src/wire_tests.rs', import.meta.url)), 'utf8');
  assert.match(wire, /orchestrator\/src\/host\/__fixtures__\/winfence-run-v1\.bin/);
});

test('the launcher has no crate dependency (wrong: a supply chain enters the fence)', () => {
  const manifest = readFileSync(fileURLToPath(new URL('../../../native/timon-winfence/Cargo.toml', import.meta.url)), 'utf8');
  const deps = /^\[(?:[a-z.-]*\.)?(?:dependencies|dev-dependencies|build-dependencies)\]\s*\n([^[]*)/gm;
  for (const match of manifest.matchAll(deps)) assert.equal(match[1]!.replace(/#.*$/gm, '').trim(), '', match[0]);
});
