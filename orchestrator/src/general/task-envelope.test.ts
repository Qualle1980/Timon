/**
 * Task envelope: the commands a fenced code worker runs to check its work pass
 * without a card; anything that reaches the network, installs, publishes, deletes
 * or hides what it runs does not.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envelopeAllows } from './task-envelope.js';

const bash = (command: string) => envelopeAllows('Bash', { command });

test('the checks a coder runs are inside the envelope (Kreislauf test 2, E2)', () => {
  for (const command of [
    'npm test',
    'npm run lint',
    'npm run typecheck 2>&1 | tail -n 20',
    'cd app && npm test -- src/lib/cart.test.ts',
    'git status --short',
    'git diff HEAD~1 -- script/cartLogic.js',
    'git add script/cartLogic.js && git commit -m "fix(cart): keep the total (incl. tax)"',
    'git branch --show-current',
    'npx tsc --noEmit',
    'node --test',
    'python -m pytest -q',
    'ls -la src; cat package.json',
    'Get-ChildItem src | Select-String -Pattern total',
    'npm test > out.txt',
  ]) {
    assert.equal(bash(command), 'local-command', command);
  }
  assert.equal(envelopeAllows('PowerShell', { command: 'git log --oneline -5' }), 'local-command');
});

test('the fence directive\'s own start (delete the slot repo, clone the bundle) is inside (Kreislauf test 3, F-1)', () => {
  const start = 'rm -rf repo; git clone --branch timon/task/65522034-1402 in/base.bundle repo 2>&1 | tail -2; cd repo && cat script/cartLogic.js';
  assert.equal(bash(start), 'local-command');
  assert.equal(envelopeAllows('PowerShell', { command: 'Remove-Item -Recurse -Force repo; git clone --branch timon/task/x in\\base.bundle repo' }), 'local-command');
  for (const command of [
    'rm -rf ../repo',
    'rm -rf repo ../other',
    'rm -rf /',
    'rm -rf repo; rm -rf src',
    'rm -rf C:\\Users',
    'rm -rf repo; git push origin HEAD',
    'git clone https://github.com/x/y repo',
    'git clone --branch main C:\\Projects\\Timon repo',
    'git clone --branch main \\\\server\\share repo',
    'rm src/cartLogic.js',
  ]) {
    assert.equal(bash(command), null, command);
  }
});

// `fenced-review-start.test.ts` checks this is the very command `fencedReviewDirective` writes.
test('the review directive\'s own clone (the bundle next to repo) is inside, nothing wider (Fable 09/12 #4a)', () => {
  const clone = 'git clone --branch timon/task/abc base.bundle repo';
  assert.equal(bash(clone), 'local-command');
  assert.equal(envelopeAllows('PowerShell', { command: clone }), 'local-command');
  for (const command of [
    'git clone --branch main ../base.bundle repo',
    'git clone --branch main other.bundle repo',
    'git clone --branch main base.bundle',
    'git clone --branch main base.bundle ../../elsewhere',
    'git clone --branch main base.bundle /tmp/repo',
    'git clone base.bundle https://github.com/x/y',
    'git clone --branch main base.bundle C:\\Projects\\repo',
  ]) {
    assert.equal(bash(command), null, command);
  }
});

test('file tools are inside the envelope', () => {
  for (const tool of ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'NotebookEdit']) {
    assert.equal(envelopeAllows(tool, { file_path: 'script/cartLogic.js' }), 'file-tool', tool);
  }
});

test('the network, installs and publishing stay outside', () => {
  for (const command of [
    'curl https://example.com',
    'npm install left-pad',
    'npm ci',
    'npm publish',
    'npx some-random-package',
    'npx -p evil tsc',
    'git push origin HEAD',
    'git fetch',
    'git pull',
    'git clone https://github.com/x/y',
    'gh pr create',
    'Invoke-WebRequest https://example.com',
    'node -e "require(\'http\')"',
    'node script.js',
    'npm run deploy',
    'pip install requests',
    'echo hi > /dev/tcp/1.2.3.4/80',
  ]) {
    assert.equal(bash(command), null, command);
  }
});

test('person-only actions stay with the person', () => {
  for (const command of ['rm -rf dist', 'git reset --hard HEAD~1', 'git checkout .', 'icacls . /grant x:F', 'npm test && rm x']) {
    assert.equal(bash(command), null, command);
  }
});

test('what hides the command it runs stays outside', () => {
  for (const command of [
    'echo $(curl x)',
    'echo `whoami`',
    'cat (Invoke-WebRequest x)',
    'bash -c "npm test"',
    'cmd /c npm test',
    'powershell -Command npm test',
    'FOO=1 npm test',
    'npm test & curl x',
    'echo %PATH%',
    'rg --pre ./run.sh foo',
    'find . -exec curl x \\;',
    'git -c core.pager=x log',
    'git commit --amend -m x',
    'git commit --no-verify -m x',
    'git branch -D other',
    'git branch new-one',
    'git checkout main',
    'sed -i "1e curl x" a.txt',
    'Get-Content a | Invoke-Expression',
    '& node x.js',
    '',
  ]) {
    assert.equal(bash(command), null, command);
  }
});

test('an unknown tool or a malformed input is outside', () => {
  assert.equal(envelopeAllows('WebFetch', { url: 'https://example.com' }), null);
  assert.equal(envelopeAllows('mcp__timon__task_integrate', {}), null);
  assert.equal(envelopeAllows('Bash', null), null);
  assert.equal(envelopeAllows('Bash', { command: 42 }), null);
});

test('git bundle create of the slot result bundle is inside; other bundle uses stay outside', () => {
  for (const command of [
    'git bundle create ../out/result.bundle HEAD',
    'cd /w/w1/repo; git bundle create ../out/result.bundle HEAD',
    'git bundle create /w/w1/out/result.bundle HEAD',
    'git bundle create W:/w2/out/result.bundle HEAD',
  ]) {
    assert.equal(bash(command), 'local-command', command);
  }
  for (const command of [
    'git bundle create /tmp/x.bundle HEAD',
    'git bundle create ../out/result.bundle --all',
    'git bundle unbundle x',
    'git bundle create ../../etc/x.bundle HEAD',
    'git bundle create ../out/other.bundle HEAD',
    'git bundle create ../out/result.bundle main',
  ]) {
    assert.equal(bash(command), null, command);
  }
});

test('npm.cmd and npx.cmd follow the same rules as npm and npx', () => {
  assert.equal(bash('npm.cmd test'), 'local-command');
  assert.equal(bash('npm.cmd test 2>&1 | grep -E "pass|fail"'), 'local-command');
  assert.equal(bash('npx.cmd tsc --noEmit'), 'local-command');
  assert.equal(bash('npm.cmd install left-pad'), null);
  assert.equal(bash('npx.cmd some-random-package'), null);
  assert.equal(bash('npx.cmd -p evil tsc'), null);
});

test('newlines and pipes inside quotes are not command separators', () => {
  const multilineCommit = 'git commit -q -m "feat: a\n\nCo-Authored-By: X <x@y>"';
  assert.equal(bash(multilineCommit), 'local-command');
  assert.equal(bash('grep -n "a\\|b" tests/cartLogic.test.mjs'), 'local-command');
  assert.equal(bash('echo "x"; rm -rf /'), null);
  assert.equal(bash("cat <<'EOF'\nhello\nEOF"), null);
  assert.equal(bash('git -c user.name=a commit -m x'), null);
});

test('an escaped quote never fools the quote-aware splitter', () => {
  // bash runs three commands here; a splitter that took \" for a quote would see one `echo`.
  assert.equal(bash('echo \\"; rm -rf x; echo \\"'), null);
  assert.equal(bash("echo \\'; rm -rf x; echo \\'"), null);
  // A single-quoted span really is one argument for bash: this stays one harmless echo.
  assert.equal(bash("echo '; rm -rf x; echo '"), 'local-command');
  assert.equal(bash('echo \\" & rm -rf x & echo \\"'), null);
});
