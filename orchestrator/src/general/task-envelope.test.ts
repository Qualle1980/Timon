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
