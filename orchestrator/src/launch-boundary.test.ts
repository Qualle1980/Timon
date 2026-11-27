/**
 * P16a slice 1: pure decideLaunch precedence (§4 rows 1–7) and Windows
 * TIMON_WINDOWS_UNATTENDED transition. No spawn, no real provider CLI.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideLaunch,
  LaunchRefusedError,
  type AdmissionResult,
  type LaunchProvenance,
  type WindowsFenceStatus,
} from './launch-boundary.js';
import type { FenceStatus } from './host/fence.js';

const attended: LaunchProvenance = {
  attended: true,
  userId: 'u1',
  via: 'ui-session',
  requestId: 'r1',
};
const unattended: LaunchProvenance = { attended: false, cause: 'dispatcher' };

const fenceReadyLinux: FenceStatus = {
  state: 'ready',
  binary: '/opt/timon/timon-fence',
  abi: 6,
  seccomp: true,
};
const fenceUnsupported: FenceStatus = {
  state: 'unsupported',
  reason: 'no mission fence on this OS',
  abi: 0,
};
const fenceReadyWin: WindowsFenceStatus = { state: 'ready', mechanism: 'windows-account' };
const admissionOk: AdmissionResult = { ok: true };

function base(over: Partial<Parameters<typeof decideLaunch>[0]> = {}) {
  return decideLaunch({
    provenance: unattended,
    fence: fenceReadyLinux,
    filesystem: 'auto',
    admission: admissionOk,
    apiAuth: { required: true, users: 1 },
    remote: false,
    platform: 'linux',
    windowsUnattended: 'warn',
    ...over,
  });
}

// ── Row 1: API setup open ───────────────────────────────────────────────

test('row1 unattended: api setup open defers with api_setup_open', () => {
  // Catches: treating first-run as allowed for dispatcher/wake.
  const d = base({ apiAuth: { required: false, users: 0 }, provenance: unattended });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'api_setup_open');
  assert.equal(d.retryable, true);
  assert.match(d.reason, /first-run|setup|no user/i);
  assert.ok(d.nextStep.length > 0);
});

test('row1 attended: api setup open allows UNGESCHUETZT', () => {
  // Catches: refusing the operator during setup, or returning fenced:true.
  const d = base({ apiAuth: { required: false, users: 0 }, provenance: attended });
  assert.deepEqual(d, { ok: true, fenced: false, label: 'UNGESCHUETZT' });
});

// ── Row 2: fence not ready ──────────────────────────────────────────────

test('row2 unattended linux: fence unavailable defers', () => {
  // Catches: silent unfenced fallback for unattended on Linux.
  const d = base({ fence: fenceUnsupported, provenance: unattended, platform: 'linux' });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
  assert.equal(d.retryable, true);
});

test('row2 unattended darwin: fence unavailable defers', () => {
  // Catches: applying the Windows warn shortcut on macOS.
  const d = base({
    fence: fenceUnsupported,
    provenance: unattended,
    platform: 'darwin',
    windowsUnattended: 'warn',
  });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
});

test('row2 attended auto: fence unavailable → UNGESCHUETZT', () => {
  // Catches: refusing attended auto when the fence is merely missing.
  const d = base({ fence: fenceUnsupported, provenance: attended, filesystem: 'auto' });
  assert.deepEqual(d, { ok: true, fenced: false, label: 'UNGESCHUETZT' });
});

test('row2 attended enforce: fence unavailable → refuse', () => {
  // Catches: attended enforce falling through to UNGESCHUETZT.
  const d = base({ fence: fenceUnsupported, provenance: attended, filesystem: 'enforce' });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
  assert.equal(d.retryable, false);
});

test('row2 unattended win32 warn: fence unavailable → UNGESCHUETZT', () => {
  // Catches: blocking unattended Windows under the default warn transition.
  const d = base({
    fence: fenceUnsupported,
    provenance: unattended,
    platform: 'win32',
    windowsUnattended: 'warn',
  });
  assert.deepEqual(d, { ok: true, fenced: false, label: 'UNGESCHUETZT' });
});

test('row2 unattended win32 block: fence unavailable → refuse retryable', () => {
  // Catches: warn and block behaving the same on Windows.
  const d = base({
    fence: fenceUnsupported,
    provenance: unattended,
    platform: 'win32',
    windowsUnattended: 'block',
  });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
  assert.equal(d.retryable, true);
});

test('row2 linux ignores windowsUnattended=block', () => {
  // Catches: leaking the Windows setting onto Linux deferrals (wrong code/path).
  const d = base({
    fence: fenceUnsupported,
    provenance: unattended,
    platform: 'linux',
    windowsUnattended: 'block',
  });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
  assert.equal(d.retryable, true);
});

// ── Row 3: filesystem off ───────────────────────────────────────────────

test('row3 unattended linux: filesystem off defers', () => {
  // Catches: treating filesystem:off as fenced for unattended.
  const d = base({
    fence: fenceReadyLinux,
    filesystem: 'off',
    provenance: unattended,
    platform: 'linux',
  });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
  assert.equal(d.retryable, true);
});

test('row3 attended: filesystem off → UNGESCHUETZT', () => {
  // Catches: refusing attended when the operator turned the fence off.
  const d = base({ fence: fenceReadyLinux, filesystem: 'off', provenance: attended });
  assert.deepEqual(d, { ok: true, fenced: false, label: 'UNGESCHUETZT' });
});

test('row3 unattended win32 warn: filesystem off → UNGESCHUETZT', () => {
  // Catches: still deferring on Windows warn when filesystem is off.
  const d = base({
    fence: fenceReadyWin,
    filesystem: 'off',
    provenance: unattended,
    platform: 'win32',
    windowsUnattended: 'warn',
  });
  assert.deepEqual(d, { ok: true, fenced: false, label: 'UNGESCHUETZT' });
});

test('row3 unattended win32 block: filesystem off → refuse', () => {
  // Catches: Windows block only covering row 2 and missing row 3.
  const d = base({
    fence: fenceReadyWin,
    filesystem: 'off',
    provenance: unattended,
    platform: 'win32',
    windowsUnattended: 'block',
  });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
  assert.equal(d.retryable, true);
});

// ── Row 4: wrap failed after ready ──────────────────────────────────────

test('row4 unattended: fence_wrap_failed refuses (not UNGESCHUETZT)', () => {
  // Catches: unattended wrap failure falling back to unfenced.
  const d = base({
    provenance: unattended,
    admission: { ok: false, code: 'fence_wrap_failed' },
  });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_wrap_failed');
  assert.equal(d.retryable, false);
});

test('row4 attended: fence_wrap_failed → UNGESCHUETZT', () => {
  // Catches: attended wrap failure refusing the operator.
  const d = base({
    provenance: attended,
    admission: { ok: false, code: 'fence_wrap_failed' },
  });
  assert.deepEqual(d, { ok: true, fenced: false, label: 'UNGESCHUETZT' });
});

test('row4 attended + enforce: fence_wrap_failed refuses like the wrapper does', () => {
  // Catches: the table allowing an unfenced attended launch that
  // fenceMissionCommand refuses under filesystem=enforce (Codex p16a1 M).
  const d = base({
    provenance: attended,
    filesystem: 'enforce',
    admission: { ok: false, code: 'fence_wrap_failed' },
  });
  assert.equal(d.ok, false);
  assert.equal(!d.ok && d.code, 'fence_wrap_failed');
});

// ── Row 5: protected path ───────────────────────────────────────────────

test('row5 both: main_checkout_exposed refuses', () => {
  // Catches: allowing a launch when the main checkout is writable.
  for (const provenance of [attended, unattended]) {
    const d = base({
      provenance,
      admission: { ok: false, code: 'main_checkout_exposed' },
    });
    assert.equal(d.ok, false);
    if (d.ok) continue;
    assert.equal(d.code, 'main_checkout_exposed');
    assert.equal(d.retryable, false);
  }
});

// ── Row 6: memory / slot ────────────────────────────────────────────────

test('row6 low_memory defers retryable for attended and unattended', () => {
  // Catches: hard-refusing memory pressure (retryable must stay true).
  for (const provenance of [attended, unattended]) {
    const d = base({
      provenance,
      admission: { ok: false, code: 'low_memory' },
    });
    assert.equal(d.ok, false);
    if (d.ok) continue;
    assert.equal(d.code, 'low_memory');
    assert.equal(d.retryable, true);
  }
});

test('row6 slot_busy defers retryable', () => {
  // Catches: mapping slot_busy onto fence_unavailable.
  const d = base({ admission: { ok: false, code: 'slot_busy' } });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'slot_busy');
  assert.equal(d.retryable, true);
});

// ── Row 7: otherwise fenced ─────────────────────────────────────────────

test('row7 linux: ready fence → landlock', () => {
  // Catches: labelling a healthy Linux launch as UNGESCHUETZT.
  const d = base({ platform: 'linux', fence: fenceReadyLinux });
  assert.deepEqual(d, { ok: true, fenced: true, mechanism: 'landlock' });
});

test('row7 darwin: ready fence → seatbelt', () => {
  // Catches: hard-coding landlock on macOS.
  const d = base({
    platform: 'darwin',
    fence: { state: 'ready', binary: 'sandbox-exec', abi: 0, seccomp: false },
  });
  assert.deepEqual(d, { ok: true, fenced: true, mechanism: 'seatbelt' });
});

test('row7 win32: ready windows fence → windows-account', () => {
  // Catches: returning remote/landlock for a ready Windows slot.
  const d = base({ platform: 'win32', fence: fenceReadyWin });
  assert.deepEqual(d, { ok: true, fenced: true, mechanism: 'windows-account' });
});

test('row7 remote: mechanism remote even when local fence is unsupported', () => {
  // Catches: applying local fence deferral to a remote backend.
  const d = base({
    remote: true,
    fence: fenceUnsupported,
    provenance: unattended,
    platform: 'win32',
    windowsUnattended: 'block',
  });
  assert.deepEqual(d, { ok: true, fenced: true, mechanism: 'remote' });
});

test('row7 remote still honours api_setup_open and low_memory', () => {
  // Catches: remote short-circuit skipping admission and setup rows.
  const setup = base({
    remote: true,
    apiAuth: { required: false, users: 0 },
    provenance: unattended,
  });
  assert.equal(setup.ok, false);
  if (!setup.ok) assert.equal(setup.code, 'api_setup_open');

  const mem = base({
    remote: true,
    admission: { ok: false, code: 'low_memory' },
  });
  assert.equal(mem.ok, false);
  if (!mem.ok) assert.equal(mem.code, 'low_memory');
});

// ── Precedence: earlier row wins ────────────────────────────────────────

test('precedence: api setup wins over missing fence', () => {
  // Catches: checking fence before setup and returning fence_unavailable.
  const d = base({
    apiAuth: { required: false, users: 0 },
    fence: fenceUnsupported,
    provenance: unattended,
  });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'api_setup_open');
});

test('LaunchRefusedError carries code, reason, nextStep', () => {
  // Catches: a bare Error without the fields the UI shows.
  const err = new LaunchRefusedError(
    'fence_wrap_failed',
    'wrap failed',
    'fix the fence and retry',
  );
  assert.equal(err.code, 'fence_wrap_failed');
  assert.equal(err.reason, 'wrap failed');
  assert.equal(err.nextStep, 'fix the fence and retry');
  assert.equal(err.name, 'LaunchRefusedError');
  assert.equal(err.message, 'wrap failed');
});

test('row2 unattended win32 warn with enforce refuses (wrong: the transition overrode enforce)', () => {
  const d = base({ fence: fenceUnsupported, provenance: unattended, platform: 'win32', windowsUnattended: 'warn', filesystem: 'enforce' });
  assert.equal(d.ok, false);
  if (d.ok) return;
  assert.equal(d.code, 'fence_unavailable');
});
