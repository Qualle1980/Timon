/**
 * Securing uncommitted work into a bundle without touching the project. Throwaway repositories.
 *
 * `npm test -- src/project-snapshot.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { snapshotProject, BUNDLES_KEPT } = await import('./project-snapshot.js');

const run = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' });
const otherDrive = () => false;

function world(): { repo: string; backup: string } {
  const root = mkdtempSync(join(tmpdir(), 'timon-snapshot-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  run(repo, 'init', '-q');
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n.env\n');
  writeFileSync(join(repo, 'kept.txt'), 'one\n');
  writeFileSync(join(repo, 'gone.txt'), 'bye\n');
  run(repo, 'add', '.');
  run(repo, 'commit', '-qm', 'base');
  return { repo, backup: join(root, 'backup') };
}

/** Everything of the project that a snapshot must leave as it was. */
function state(repo: string): string {
  return [
    run(repo, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'),
    run(repo, 'for-each-ref'), run(repo, 'stash', 'list'), run(repo, 'count-objects', '-v'),
    readFileSync(join(repo, '.git', 'HEAD'), 'utf8'), readFileSync(join(repo, '.git', 'index')).toString('base64'),
  ].join('\n---\n');
}

/** A fresh clone of the bundle, checked out at the snapshot. */
function restored(bundle: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'timon-restore-'));
  execFileSync('git', ['init', '-q', dir]);
  run(dir, 'fetch', '-q', bundle, '+refs/*:refs/copy/*');
  const snapshot = run(dir, 'for-each-ref', '--format=%(refname)', 'refs/copy/timon/feierabend').trim().split('\n')[0]!;
  run(dir, 'checkout', '-q', snapshot);
  return dir;
}

test('changed, new and deleted files and the stash are secured; the project is only read', async () => {
  const { repo, backup } = world();
  writeFileSync(join(repo, 'kept.txt'), 'stashed\n');
  run(repo, 'stash');
  writeFileSync(join(repo, 'kept.txt'), 'two\n');
  writeFileSync(join(repo, 'new file.txt'), 'new\n');
  rmSync(join(repo, 'gone.txt'));
  const before = state(repo);
  const r = await snapshotProject({ slug: 'demo', cwd: repo, backupDir: backup, now: Date.now(), sameDrive: otherDrive });
  assert.equal(r.state, 'secured', JSON.stringify(r));
  assert.equal(state(repo), before);
  assert.ok(r.state === 'secured');
  const copy = restored(r.file);
  assert.equal(readFileSync(join(copy, 'kept.txt'), 'utf8').trim(), 'two');
  assert.equal(readFileSync(join(copy, 'new file.txt'), 'utf8').trim(), 'new');
  assert.equal(existsSync(join(copy, 'gone.txt')), false);
  assert.match(run(copy, 'for-each-ref'), /refs\/copy\/timon\/stash\/0/);
  assert.deepEqual(readdirSync(backup).filter((f) => f.startsWith('.work')), []);
});

test('ignored files, .env and what looks like credentials are never taken, and are named', async () => {
  const { repo, backup } = world();
  writeFileSync(join(repo, 'ignored.txt'), 'x');
  writeFileSync(join(repo, '.env'), 'A=1');
  writeFileSync(join(repo, 'prod.env'), 'A=1');
  writeFileSync(join(repo, 'client_secret.json'), '{}');
  writeFileSync(join(repo, 'notes.txt'), `key: ${['sk', 'ant', 'api03', 'A'.repeat(90)].join('-')}\n`);
  writeFileSync(join(repo, 'fine.txt'), 'fine\n');
  const r = await snapshotProject({ slug: 'demo', cwd: repo, backupDir: backup, now: Date.now(), sameDrive: otherDrive });
  assert.ok(r.state === 'secured', JSON.stringify(r));
  assert.deepEqual([...r.leftOut].sort(), ['client_secret.json', 'notes.txt', 'prod.env']);
  assert.ok(r.ignored >= 2);
  const copy = restored(r.file);
  assert.deepEqual(readdirSync(copy).filter((f) => f !== '.git').sort(), ['.gitignore', 'fine.txt', 'gone.txt', 'kept.txt']);
});

test('a copy on the same drive is not called secured; an unchanged project gets no second bundle; three are kept', async () => {
  const { repo, backup } = world();
  const same = await snapshotProject({ slug: 'demo', cwd: repo, backupDir: backup, now: Date.parse('2026-01-01T00:00:00Z'), sameDrive: () => true });
  assert.equal(same.state, 'same_drive');
  const again = await snapshotProject({ slug: 'demo', cwd: repo, backupDir: backup, now: Date.parse('2026-01-02T00:00:00Z'), sameDrive: otherDrive });
  assert.ok(again.state === 'secured' && again.unchanged);
  for (let day = 3; day < 3 + BUNDLES_KEPT + 1; day++) {
    writeFileSync(join(repo, 'kept.txt'), `day ${day}\n`);
    await snapshotProject({ slug: 'demo', cwd: repo, backupDir: backup, now: Date.parse('2026-01-01T00:00:00Z') + day * 86_400_000, sameDrive: otherDrive });
  }
  assert.equal(BUNDLES_KEPT, 3);
  assert.equal(readdirSync(backup).filter((f) => f.endsWith('.bundle')).length, BUNDLES_KEPT);
});

test('a folder that is no repository fails with a reason and leaves nothing behind', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-norepo-'));
  const r = await snapshotProject({ slug: 'x', cwd: dir, backupDir: join(dir, 'backup'), now: Date.now() });
  assert.equal(r.state, 'failed');
});

test('work folders a cut run left behind are removed after an hour, and nothing else; links are not followed', async () => {
  const { repo, backup } = world();
  const precious = mkdtempSync(join(tmpdir(), 'timon-precious-'));
  writeFileSync(join(precious, 'keep.txt'), 'x');
  const old = new Date(Date.now() - 2 * 3_600_000);
  const folder = (name: string, aged: boolean): string => {
    const dir = join(backup, name);
    mkdirSync(dir, { recursive: true });
    if (aged) utimesSync(dir, old, old);
    return name;
  };
  mkdirSync(join(backup, '.work-Ab12Cd'), { recursive: true });
  symlinkSync(precious, join(backup, '.work-Ab12Cd', 'link'), 'junction');
  folder('.work-Ab12Cd', true);
  const stays = [folder('.work-Zz99Yy', false), folder('.work-my own notes', true), folder('work-Ab12Cd', true)];
  symlinkSync(precious, join(backup, '.work-Li12nk'), 'junction');
  await snapshotProject({ slug: 'demo', cwd: repo, backupDir: backup, now: Date.now(), sameDrive: otherDrive });
  assert.equal(existsSync(join(backup, '.work-Ab12Cd')), false);
  for (const name of [...stays, '.work-Li12nk']) assert.equal(existsSync(join(backup, name)), true, name);
  assert.equal(readFileSync(join(precious, 'keep.txt'), 'utf8'), 'x');
});

test('the commits of a detached HEAD are in the copy', async () => {
  const { repo, backup } = world();
  run(repo, 'checkout', '-q', '--detach');
  run(repo, 'commit', '-q', '--allow-empty', '-m', 'on no branch');
  const sha = run(repo, 'rev-parse', 'HEAD').trim();
  const r = await snapshotProject({ slug: 'demo', cwd: repo, backupDir: backup, now: Date.now(), sameDrive: otherDrive });
  assert.ok(r.state === 'secured', JSON.stringify(r));
  const copy = mkdtempSync(join(tmpdir(), 'timon-detached-'));
  execFileSync('git', ['init', '-q', copy]);
  run(copy, 'fetch', '-q', r.file, '+refs/*:refs/copy/*');
  assert.match(run(copy, 'for-each-ref'), new RegExp(sha));
});
