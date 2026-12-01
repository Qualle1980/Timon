/**
 * The notice of a CLI that never started is the ONLY text the mission carries
 * (cf. `orchestrator/src/spawn-failed-visible.test.ts`). It must therefore name
 * the backend, the binary looked for, and say what to do — without ever falling
 * back to a raw i18n key.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnFailureNotice } from './spawn-failure-notice';
import { setLocale } from './i18n';
import './i18n-test-locales';

test('binary not found: the notice names the backend, the binary and the gesture', () => {
  setLocale('en');
  const notice = spawnFailureNotice({ backend: 'claude', binary: 'claude', cause: 'missing' });
  assert.match(notice, /claude/);
  assert.match(notice, /not found/i);
  assert.match(notice, /host\.binaries\.claude/);
  assert.doesNotMatch(notice, /chatPage\./, 'unresolved i18n key');
});

test('binary not executable: a gesture other than "install it"', () => {
  setLocale('en');
  const notice = spawnFailureNotice({ backend: 'codex', binary: 'codex', cause: 'not_executable' });
  assert.match(notice, /not executable/i);
  assert.doesNotMatch(notice, /Install it/);
});

test('unknown cause or damaged payload: a readable sentence, never "undefined"', () => {
  setLocale('en');
  const notice = spawnFailureNotice({});
  assert.doesNotMatch(notice, /undefined/);
  assert.doesNotMatch(notice, /chatPage\./);
});

test('the notice follows the locale', () => {
  setLocale('fr');
  try {
    const notice = spawnFailureNotice({ backend: 'grok', binary: 'grok', cause: 'missing' });
    assert.match(notice, /introuvable/);
  } finally {
    setLocale('en');
  }
});

test('a working directory that is gone: the notice names the folder, never the binary', () => {
  setLocale('en');
  const notice = spawnFailureNotice({ backend: 'claude', binary: null, cause: 'cwd_missing', cwd: '/home/me/projects/a' });
  assert.match(notice, /\/home\/me\/projects\/a/);
  assert.match(notice, /does not exist/);
  assert.doesNotMatch(notice, /host\.binaries|Install it|chatPage\./);
  for (const cause of ['cwd_denied', 'cwd_not_directory']) {
    const other = spawnFailureNotice({ backend: 'claude', cause, cwd: '/srv/x' });
    assert.match(other, /\/srv\/x/);
    assert.doesNotMatch(other, /host\.binaries|chatPage\./);
  }
});

test('a launch held back: the notice carries the daemon\'s reason and next step, not a missing-binary gesture', () => {
  setLocale('en');
  const notice = spawnFailureNotice({
    backend: 'codex', binary: null, cause: 'launch_refused',
    reason: 'All 3 Windows worker slot(s) are taken: w1 busy, w2 busy, w3 busy.',
    next_step: 'Running work continues until a worker slot\'s job is confirmed empty.',
  });
  assert.match(notice, /did not start/);
  assert.match(notice, /w3 busy/);
  assert.match(notice, /Next step: Running work continues/);
  assert.doesNotMatch(notice, /host\.binaries|chatPage\./);
});
