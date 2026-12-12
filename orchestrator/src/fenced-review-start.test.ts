/**
 * A fenced review gets the commit it judges in a folder of its own (cycle test 3c, 04/12/2026: a
 * review in a worker slot was pointed at a worktree on the user's drive, could not read it, and
 * asked for changes). Real git in mkdtemp; each test names the wrong variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-fenced-review-test-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
const EMPTY_GLOBAL = join(ROOT, 'empty.gitconfig');
writeFileSync(EMPTY_GLOBAL, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { config, setConfig } = await import('./config/load.js');
const { fencedReviewDirective, fencedSlotChoice, fencedSlotLaunch, prepareFencedReview, reviewFolder } = await import('./fenced-landing.js');
const { landingsOfMissionPrefix } = await import('./task-landings.js');

function fence(on: boolean): void {
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: on } } } });
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

let n = 0;
/** main with A, a task branch with B on top. */
function repoWithBranch(): { repo: string; a: string; b: string; branch: string } {
  const repo = join(ROOT, `repo-${++n}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), `a ${n}\n`);
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'a');
  const a = git(repo, 'rev-parse', 'HEAD');
  const branch = `timon/task/${randomUUID()}`;
  git(repo, 'checkout', '-q', '-b', branch);
  writeFileSync(join(repo, 'b.txt'), `b ${n}\n`);
  git(repo, 'add', 'b.txt');
  git(repo, 'commit', '-q', '-m', 'b');
  const b = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  return { repo, a, b, branch };
}

const policyFile = (missionId: string, seq: string) => join(ROOT, `timon-x-mission-${missionId.slice(0, 8)}-${seq}.policy`);

test('the review\'s bundle holds the branch head and the base; it lands in the review\'s own folder, with no landing row (Wrong: the review is sent to the user\'s worktree, or into the slot\'s repo)', async () => {
  fence(true);
  const r = repoWithBranch();
  const reviewId = randomUUID();
  const start = await prepareFencedReview({ id: reviewId }, r.repo, r.branch, 'main');
  assert.equal(start.baseSha, r.b, 'the bundle holds the commit under review');
  assert.equal(start.carried?.sha, r.a, 'the project base rides along');

  const slot = join(ROOT, `slot-${n}`);
  mkdirSync(slot, { recursive: true });
  // A coder's clone in the slot does not matter to the review.
  mkdirSync(join(slot, 'repo'), { recursive: true });
  assert.deepEqual(fencedSlotChoice(policyFile(start.missionId, '1')), {}, 'a review avoids no slot');
  const dir = reviewFolder(slot, start.missionId);
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '1'), slot: 'w2', root: slot }), { cwd: dir });
  assert.ok(existsSync(join(dir, 'base.bundle')));
  assert.equal(existsSync(join(slot, 'in', 'base.bundle')), false, 'nothing in the slot\'s in folder');
  assert.equal(landingsOfMissionPrefix(start.missionId.slice(0, 8)).length, 0, 'a review hands nothing back');

  // What the brief tells the review to run works, and HEAD is the bound commit.
  git(dir, 'clone', '-q', '--branch', r.branch, 'base.bundle', 'repo');
  assert.equal(git(join(dir, 'repo'), 'rev-parse', 'HEAD'), r.b);
  assert.equal(git(join(dir, 'repo'), 'rev-parse', 'origin/main'), r.a);

  // A later turn starts in its clone.
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '2'), slot: 'w2', root: slot }), { cwd: join(dir, 'repo') });
});

test('the brief names the commit, its own folder and cannot_review, and no path of the user\'s drive (Wrong: the review looks for D:\\ paths it cannot read)', async () => {
  const r = repoWithBranch();
  const start = await prepareFencedReview({ id: randomUUID() }, r.repo, r.branch, 'main');
  const text = fencedReviewDirective(r.branch, start.baseSha, start.carried);
  assert.match(text, new RegExp(r.b));
  assert.match(text, /git clone --branch .* base\.bundle repo/);
  assert.match(text, /verdict: cannot_review/);
  assert.match(text, /git diff origin\/main\.\.\.HEAD/);
  assert.doesNotMatch(text, /[A-Za-z]:\\/);
  assert.doesNotMatch(text, new RegExp(r.repo.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));
});

test('the clone the review brief prescribes passes the fence envelope without a card (Wrong: every fenced review asked the General once, Fable 09/12 #4a)', async () => {
  const { envelopeAllows } = await import('./general/task-envelope.js');
  const text = fencedReviewDirective('timon/task/x', 'a'.repeat(40));
  const clone = /`(git clone [^`]+)`/.exec(text)?.[1];
  assert.ok(clone, 'the brief names its clone');
  assert.equal(envelopeAllows('Bash', { command: clone }), 'local-command');
  assert.equal(envelopeAllows('PowerShell', { command: clone }), 'local-command');
});

test('the review brief puts the verdict straight into the done comment, written with no file (Wrong: the reviewer followed `--comment-file` and wrote a heredoc, Fable 09/12 #4b/c)', () => {
  const text = fencedReviewDirective('timon/task/x', 'a'.repeat(40));
  assert.match(text, /Write and edit files only with the Write\/Edit tools, never via `sed -i`, `cat >`, `echo >`, shell heredocs, python or node scripts/);
  assert.match(text, /Put the review verdict directly into the done comment/);
  assert.match(text, /`kanban_mark_as_done`, the whole verdict in its `comment` field/);
  assert.match(text, /There is no `timon` command here: ignore any `timon task done`, `--comment-file`/);
});

test('a base carried under a ref that is no branch is fetched from `..\\base.bundle`, written as such (wrong: `\\b` in the template made a backspace of it)', () => {
  const text = fencedReviewDirective('timon/task/x', 'a'.repeat(40), { sha: 'b'.repeat(40), ref: 'refs/remotes/origin/main' });
  assert.ok(text.includes('git fetch ..\\base.bundle refs/remotes/origin/main'), text);
  assert.equal(text.includes('\b'), false, 'no backspace character');
});

test('fence off: the hook answers nothing for a review start (Wrong: the switch does not gate it)', async () => {
  fence(true);
  const r = repoWithBranch();
  const start = await prepareFencedReview({ id: randomUUID() }, r.repo, r.branch, 'main');
  fence(false);
  const slot = join(ROOT, `slot-off-${n}`);
  mkdirSync(slot, { recursive: true });
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '1'), slot: 'w1', root: slot }), {});
  fence(true);
});
