/**
 * P16a 2c: what waits is said in one sentence with its reason and next step,
 * in `timon doctor` and in the report the Security card reads (F2); on
 * Windows the transition setting is said in either value; an unattended run
 * without a fence under `warn` writes UNFENCED in its own thread, once
 * per cause.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { db, dbApi } = await import('./db.js');
const { launchWaitLines, missionIsolationNow, formatDoctor, diagnose } = await import('./doctor.js');
const { recordLaunchDeferral, clearLaunchDeferral } = await import('./launch-deferrals.js');
const { noteUnprotectedLaunch, LAUNCH_UNPROTECTED_EVENT } = await import('./launch-unprotected.js');
const { setSetting } = await import('./settings.js');

const deferral = { subject_kind: 'mission' as const, subject_id: 'abcdef1234567890', reason: 'No fence is available on this machine.', next_step: 'Install the fence, then retry.' };

test('off Windows nothing is said about the transition; a deferral is one sentence with its next step', () => {
  const lines = launchWaitLines({ platform: 'linux', windows: 'warn', deferrals: [deferral] });
  assert.equal(lines.unattended, null);
  assert.deepEqual(lines.deferrals, ['A mission (abcdef12) waits because no fence is available on this machine. Next step: Install the fence, then retry.']);
});

test('on Windows warn says UNFENCED with the next step, block says the runs wait', () => {
  const warn = launchWaitLines({ platform: 'win32', windows: 'warn', deferrals: [] }).unattended ?? '';
  assert.match(warn, /^UNFENCED: unattended runs on Windows start without a fence, because .*\. Next step: set TIMON_WINDOWS_UNATTENDED=block/);
  const block = launchWaitLines({ platform: 'win32', windows: 'block', deferrals: [] }).unattended ?? '';
  assert.match(block, /^Unattended runs on Windows wait, because .*\. Next step: start them yourself from the app/);
});

test('stale binding → block sentence with reason and next step (wrong: drift opens the unprotected path)', () => {
  const lines = launchWaitLines({
    platform: 'win32',
    windows: 'block',
    deferrals: [],
    fenceStale: {
      reason: 'the Windows build changed (binding 26100, now 26200)',
      nextStep: 'Run `timon doctor --accept-winfence` after the self-test passes, or re-run provision-winfence.ps1 if accounts changed',
    },
  });
  assert.match(lines.unattended ?? '', /stale.*26100.*26200.*Next step: Run `timon doctor --accept-winfence`/s);
});

test('binding carried to a new build shows a doctor sentence', () => {
  const lines = launchWaitLines({
    platform: 'win32',
    windows: 'block',
    deferrals: [],
    bindingCarried: 'The Windows fence readiness binding was carried to Windows build 26200 after a green self-test (was 26100). Next step: none; unattended runs stay blocked until the fence is ready.',
  });
  assert.match(lines.fenceNote ?? '', /carried to Windows build 26200/);
});

test('timon doctor prints the transition and every deferral under UNATTENDED WORK', () => {
  recordLaunchDeferral({ subjectKind: 'script', subjectId: 'trigger-xyz#0', code: 'fence_unavailable', reason: 'No fence here.', nextStep: 'Set it up.' });
  try {
    const report = missionIsolationNow().report;
    assert.ok(report.deferrals?.some((line) => /^A script \(trigger-\) waits because no fence here\. Next step: Set it up\.$/.test(line)), JSON.stringify(report.deferrals));
    assert.equal(report.unattended === null, process.platform !== 'win32');
    const text = formatDoctor(diagnose());
    assert.match(text, /UNATTENDED WORK:\n(?:  - .*\n)*  - A script \(trigger-\) waits because no fence here\./);
    if (process.platform === 'win32') assert.match(text, /  - UNFENCED: unattended runs on Windows/);
  } finally {
    clearLaunchDeferral('script', 'trigger-xyz#0');
  }
  if (process.platform !== 'win32') assert.doesNotMatch(formatDoctor(diagnose()), /UNATTENDED WORK/);
});

test('the doctor follows the setting: block on Windows is said as waiting', { skip: process.platform !== 'win32' }, () => {
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'block'), { ok: true });
  try {
    assert.match(missionIsolationNow().report.unattended ?? '', /^Unattended runs on Windows wait/);
  } finally {
    setSetting('TIMON_WINDOWS_UNATTENDED', null);
  }
});

test('an unattended run without a fence writes UNFENCED in its thread once per cause', () => {
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'helper', 'test', undefined, null);
  const events = () => db.prepare('SELECT payload FROM events WHERE mission_id = ? AND type = ?').all(missionId, LAUNCH_UNPROTECTED_EVENT) as { payload: string }[];
  const labelled = { state: 'unfenced', warning: 'UNFENCED: this unattended run has no fence, because the Windows worker fence is not set up yet (TIMON_WINDOWS_UNATTENDED=warn).', label: 'UNFENCED' };
  assert.equal(noteUnprotectedLaunch(missionId, { state: 'fenced' }), false);
  assert.equal(noteUnprotectedLaunch(missionId, { state: 'unfenced', warning: 'attended, no label' }), false);
  assert.equal(noteUnprotectedLaunch(missionId, null), false);
  assert.equal(events().length, 0);
  assert.equal(noteUnprotectedLaunch(missionId, labelled), true);
  assert.equal(noteUnprotectedLaunch(missionId, labelled), false, 'a relaunch for the same cause adds nothing');
  assert.equal(noteUnprotectedLaunch(missionId, { ...labelled, warning: 'UNFENCED: another cause.' }), true);
  const payloads = events().map((row) => JSON.parse(row.payload) as { type: string; label: string; reason: string });
  assert.deepEqual(payloads.map((p) => [p.type, p.label]), [['launch_unprotected', 'UNFENCED'], ['launch_unprotected', 'UNFENCED']]);
  assert.match(payloads[0]!.reason, /Windows worker fence is not set up yet/);
});
