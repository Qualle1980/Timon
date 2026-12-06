import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-docker-window-'));

const { dockerRunning, dockerWindowSignal, installDockerWindow, dockerWindowActive, DOCKER_WINDOW_MAX_WORKERS } = await import('./docker-window.js');
const { sourceAdmission } = await import('./admission.js');

const docker = [{ name: 'chrome', mb: 2000 }, { name: 'com.docker.backend', mb: 300 }];
const quiet = [{ name: 'chrome', mb: 2000 }, { name: 'Code', mb: 900 }];

test('Docker Desktop is seen in the program list, by any of its programs', () => {
  assert.equal(dockerRunning(docker), true);
  assert.equal(dockerRunning([{ name: 'Docker Desktop', mb: 200 }]), true);
  assert.equal(dockerRunning(quiet), false);
  assert.equal(dockerRunning(null), false, 'an unknown list opens no window');
});

test('while Docker runs, one worker at a time: the second start waits', () => {
  assert.equal(DOCKER_WINDOW_MAX_WORKERS, 1);
  assert.deepEqual(dockerWindowSignal({ docker: true, running: 0, reserved: 0 }), { ok: true });
  const held = dockerWindowSignal({ docker: true, running: 1, reserved: 0 });
  assert.equal(held.ok, false);
  if (!held.ok) {
    assert.equal(held.code, 'slot_busy');
    assert.match(held.reason ?? '', /Docker Desktop is running/);
  }
  assert.equal(dockerWindowSignal({ docker: true, running: 0, reserved: 1 }).ok, false, 'a start under way counts');
  assert.deepEqual(dockerWindowSignal({ docker: false, running: 2, reserved: 0 }), { ok: true }, 'without Docker nothing changes');
});

test('installed on Windows only, and its removal frees the admission again', () => {
  let programs: Array<{ name: string; mb: number }> = docker;
  const deps = { programs: () => programs, running: () => 1, reserved: () => 0 };
  const none = installDockerWindow({ ...deps, platform: 'linux' });
  assert.equal(sourceAdmission().ok, true, 'never on another system');
  assert.equal(dockerWindowActive(), false);
  none();

  const off = installDockerWindow({ ...deps, platform: 'win32' });
  try {
    assert.equal(sourceAdmission().ok, false);
    assert.equal(dockerWindowActive(), true);
    programs = quiet;
    assert.equal(sourceAdmission().ok, true, 'Docker closed: the places are free again');
    assert.equal(dockerWindowActive(), false);
  } finally {
    off();
  }
  programs = docker;
  assert.equal(sourceAdmission().ok, true, 'removed: nothing held');
  assert.equal(dockerWindowActive(), false);
});
