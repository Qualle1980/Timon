/**
 * P16d-7: the git host tools refuse a mission fenced in a Windows worker
 * account, before anything runs; any other mission runs git as before.
 * Each test names the wrong variant it catches.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';

// Isolate TIMON_HOME before git-run pulls in git-neutral → mission-writable → paths.
import '../../test-home.js';

const { GIT_REFUSED_WORKER_ACCOUNT, runNeutralGit } = await import('./git-run.js');
type GitExec = import('./git-run.js').GitExec;

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p16d7-git-')));
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** An `exec` that only counts: it answers a top-level that is not the root, so the run stops right after. */
function countingExec(): { exec: GitExec; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, exec: async (args) => { calls.push([...args]); return { code: 128, stdout: '', stderr: 'not a git repository (test)' }; } };
}

test('a mission in a Windows worker account gets no git, and nothing runs', async () => {
  // Wrong: the maintainer's git runs in the slot clone (safe.directory, the slot account's hooks and config).
  const { exec, calls } = countingExec();
  for (const argv of [['status', '--porcelain=v1'], ['log', '--max-count=1'], ['commit', '-m', 'x']]) {
    const out = await runNeutralGit(argv, root, { exec, fenceMechanism: 'windows-account' });
    assert.deepEqual(out, { ok: false, error: GIT_REFUSED_WORKER_ACCOUNT });
  }
  assert.equal(GIT_REFUSED_WORKER_ACCOUNT, 'git refused: this mission runs in a Windows worker account; use git inside the worker clone');
  assert.deepEqual(calls, []);
});

test('without the field, or under another fence, git runs as before', async () => {
  // Wrong: the git tools are broken on Linux/macOS or for unfenced missions.
  for (const ctx of [{}, { fenceMechanism: null }]) {
    const { exec, calls } = countingExec();
    const out = await runNeutralGit(['status', '--porcelain=v1'], root, { exec, ...ctx });
    assert.ok(calls.length > 0, 'git was asked');
    assert.equal(out.ok, false);
    assert.notEqual(out.ok ? '' : out.error, GIT_REFUSED_WORKER_ACCOUNT);
  }
  // A landlock mission: the context carries no Windows account.
  const { exec, calls } = countingExec();
  const landlock = { exec, fenceMechanism: 'landlock' as unknown as null };
  await runNeutralGit(['status'], root, landlock);
  assert.ok(calls.length > 0);
});
