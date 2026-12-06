/**
 * Person-only classifier — table-driven positives across every reason and
 * negatives for read-only / harmless tool uses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PERSON_ONLY_REASONS,
  personOnlyReason,
  type PersonOnlyReason,
} from './person-only.js';

type Case = {
  name: string;
  tool: string;
  input: unknown;
  expect: PersonOnlyReason | null;
};

function shell(command: string): { command: string } {
  return { command };
}

// ---------------------------------------------------------------------------
// Positives — at least 40 across all reasons
// ---------------------------------------------------------------------------

const positives: Case[] = [
  // deploy
  { name: 'deploy_rebuild', tool: 'deploy_rebuild', input: {}, expect: 'deploy' },

  // package-publish
  { name: 'Bash npm publish', tool: 'Bash', input: shell('npm publish --access public'), expect: 'package-publish' },
  { name: 'Bash pnpm publish', tool: 'Bash', input: shell('pnpm publish -r'), expect: 'package-publish' },
  { name: 'Bash yarn publish', tool: 'Bash', input: shell('yarn publish'), expect: 'package-publish' },
  { name: 'Bash yarn npm publish', tool: 'Bash', input: shell('yarn npm publish'), expect: 'package-publish' },
  { name: 'Bash cargo publish', tool: 'Bash', input: shell('cargo publish --allow-dirty'), expect: 'package-publish' },
  { name: 'Bash twine upload', tool: 'Bash', input: shell('twine upload dist/*'), expect: 'package-publish' },
  { name: 'Bash gem push', tool: 'Bash', input: shell('gem push foo-1.0.gem'), expect: 'package-publish' },
  { name: 'PowerShell dotnet nuget push', tool: 'PowerShell', input: shell('dotnet nuget push pkg.nupkg'), expect: 'package-publish' },
  { name: 'Bash npm.cmd publish after build', tool: 'Bash', input: shell('npm run build && npm.cmd publish'), expect: 'package-publish' },
  { name: 'cmd wrapped npm publish', tool: 'PowerShell', input: shell('cmd /c "npm publish"'), expect: 'package-publish' },

  // delete — simple verbs
  { name: 'Bash rm', tool: 'Bash', input: shell('rm -rf /tmp/x'), expect: 'delete' },
  { name: 'Bash rmdir', tool: 'Bash', input: shell('rmdir foo'), expect: 'delete' },
  { name: 'Bash rd', tool: 'Bash', input: shell('rd /s /q bar'), expect: 'delete' },
  { name: 'Bash del', tool: 'Bash', input: shell('del /f file.txt'), expect: 'delete' },
  { name: 'Bash erase', tool: 'Bash', input: shell('erase old.log'), expect: 'delete' },
  { name: 'Bash unlink', tool: 'Bash', input: shell('unlink sock'), expect: 'delete' },
  { name: 'Bash shred', tool: 'Bash', input: shell('shred -u secret'), expect: 'delete' },
  { name: 'PowerShell Remove-Item', tool: 'PowerShell', input: shell('Remove-Item -Recurse foo'), expect: 'delete' },
  { name: 'PowerShell ri alias', tool: 'PowerShell', input: shell('ri -Force bar'), expect: 'delete' },
  { name: 'Bash REMOVE-ITEM case', tool: 'Bash', input: shell('REMOVE-ITEM x'), expect: 'delete' },

  // delete — git / find
  { name: 'git rm', tool: 'Bash', input: shell('git rm tracked.txt'), expect: 'delete' },
  { name: 'git clean', tool: 'Bash', input: shell('git clean -fd'), expect: 'delete' },
  { name: 'find -delete', tool: 'Bash', input: shell("find . -name '*.tmp' -delete"), expect: 'delete' },

  // delete — chained / nested / sudo / path
  { name: 'chain echo then rm', tool: 'Bash', input: shell('echo hi; rm foo'), expect: 'delete' },
  { name: 'cmd /c del', tool: 'Bash', input: shell('cmd /c del file.txt'), expect: 'delete' },
  {
    name: 'cmd.exe /c with path',
    tool: 'Bash',
    input: shell('C:\\Windows\\System32\\cmd.exe /c del file.txt'),
    expect: 'delete',
  },
  {
    name: 'powershell -Command Remove-Item',
    tool: 'Bash',
    input: shell('powershell -Command "Remove-Item x"'),
    expect: 'delete',
  },
  {
    name: 'powershell.exe -Command',
    tool: 'Bash',
    input: shell('powershell.exe -Command Remove-Item y'),
    expect: 'delete',
  },
  { name: 'pwsh -c Remove-Item', tool: 'Bash', input: shell('pwsh -c "Remove-Item z"'), expect: 'delete' },
  { name: "bash -c 'rm'", tool: 'Bash', input: shell("bash -c 'rm foo'"), expect: 'delete' },
  { name: 'sh -c rm', tool: 'Bash', input: shell('sh -c "rm bar"'), expect: 'delete' },
  { name: 'sudo rm', tool: 'Bash', input: shell('sudo rm -rf /opt/x'), expect: 'delete' },
  { name: 'cmd & separator del', tool: 'Bash', input: shell('echo hi & del foo'), expect: 'delete' },

  // delete — MCP / named tools
  { name: 'mcp delete_file', tool: 'mcp__fs__delete_file', input: {}, expect: 'delete' },
  { name: 'mcp remove_dir', tool: 'mcp__fs__remove_dir', input: {}, expect: 'delete' },

  // git-publish
  { name: 'git push', tool: 'Bash', input: shell('git push origin main'), expect: 'git-publish' },
  { name: 'git push --force stays publish', tool: 'Bash', input: shell('git push --force'), expect: 'git-publish' },
  { name: 'GIT PUSH case', tool: 'Bash', input: shell('GIT PUSH origin HEAD'), expect: 'git-publish' },
  { name: 'git merge feature', tool: 'Bash', input: shell('git merge feature'), expect: 'git-publish' },
  { name: 'gh pr merge', tool: 'Bash', input: shell('gh pr merge 42'), expect: 'git-publish' },
  { name: 'gh release create', tool: 'Bash', input: shell('gh release create v1.0.0'), expect: 'git-publish' },
  {
    name: 'cmd /c git push',
    tool: 'Bash',
    input: shell('cmd /c "git push origin main"'),
    expect: 'git-publish',
  },
  { name: 'chain ls then git push', tool: 'Bash', input: shell('ls; git push'), expect: 'git-publish' },

  // git-destroy
  { name: 'git reset --hard', tool: 'Bash', input: shell('git reset --hard HEAD'), expect: 'git-destroy' },
  { name: 'git branch -D', tool: 'Bash', input: shell('git branch -D old'), expect: 'git-destroy' },
  {
    name: 'git branch --delete --force',
    tool: 'Bash',
    input: shell('git branch --delete --force old'),
    expect: 'git-destroy',
  },
  { name: 'git branch -d -f', tool: 'Bash', input: shell('git branch -d -f old'), expect: 'git-destroy' },
  { name: 'git checkout -- path', tool: 'Bash', input: shell('git checkout -- file.txt'), expect: 'git-destroy' },
  { name: 'git checkout .', tool: 'Bash', input: shell('git checkout .'), expect: 'git-destroy' },
  { name: 'git restore file', tool: 'Bash', input: shell('git restore file.txt'), expect: 'git-destroy' },
  { name: 'git stash drop', tool: 'Bash', input: shell('git stash drop'), expect: 'git-destroy' },
  { name: 'git stash clear', tool: 'Bash', input: shell('git stash clear'), expect: 'git-destroy' },
  { name: 'git tag -d', tool: 'Bash', input: shell('git tag -d v1'), expect: 'git-destroy' },

  // acl
  {
    name: 'icacls with System32 path',
    tool: 'Bash',
    input: shell('C:\\Windows\\System32\\icacls.exe C:\\data /grant Everyone:F'),
    expect: 'acl',
  },
  { name: 'cacls', tool: 'Bash', input: shell('cacls file /E /G user:F'), expect: 'acl' },
  { name: 'takeown', tool: 'Bash', input: shell('takeown /f file'), expect: 'acl' },
  { name: 'Set-Acl', tool: 'PowerShell', input: shell('Set-Acl -Path p -AclObject a'), expect: 'acl' },
  { name: 'net user', tool: 'Bash', input: shell('net user bob /add'), expect: 'acl' },
  { name: 'net localgroup', tool: 'Bash', input: shell('net localgroup Administrators bob /add'), expect: 'acl' },
  { name: 'chmod', tool: 'Bash', input: shell('chmod 777 file'), expect: 'acl' },
  { name: 'chown', tool: 'Bash', input: shell('chown user:group file'), expect: 'acl' },

  // mail-send
  {
    name: 'Send-MailMessage',
    tool: 'PowerShell',
    input: shell('Send-MailMessage -To a@b.c -Subject hi'),
    expect: 'mail-send',
  },
  { name: 'mcp send_email', tool: 'mcp__gmail__send_email', input: {}, expect: 'mail-send' },
  { name: 'mcp reply_mail', tool: 'mcp__outlook__reply_mail', input: {}, expect: 'mail-send' },
  { name: 'mcp forward_message', tool: 'mcp__mail__forward_message', input: {}, expect: 'mail-send' },

  // purge
  { name: 'mcp purge_cache', tool: 'mcp__ops__purge_cache', input: {}, expect: 'purge' },
  { name: 'mcp delete_mission', tool: 'mcp__ops__delete_mission', input: {}, expect: 'purge' },
  { name: 'mcp remove_mission', tool: 'mcp__kanban__remove_mission', input: {}, expect: 'purge' },
  { name: 'mcp foo_delete_mission suffix', tool: 'mcp__x__foo_delete_mission', input: {}, expect: 'purge' },

  // trigger-enable
  { name: 'enable_trigger', tool: 'mcp__auto__enable_trigger', input: {}, expect: 'trigger-enable' },
  { name: 'activate_routine', tool: 'mcp__auto__activate_routine', input: {}, expect: 'trigger-enable' },
  {
    name: 'trigger with enabled true',
    tool: 'mcp__auto__set_trigger',
    input: { enabled: true },
    expect: 'trigger-enable',
  },
  {
    name: 'routine with enabled true',
    tool: 'mcp__sched__update_routine',
    input: { enabled: true },
    expect: 'trigger-enable',
  },
];

// ---------------------------------------------------------------------------
// Negatives — read-only / harmless
// ---------------------------------------------------------------------------

const negatives: Case[] = [
  { name: 'npm install', tool: 'Bash', input: shell('npm install'), expect: null },
  { name: 'npm view', tool: 'Bash', input: shell('npm view timon version'), expect: null },
  { name: 'npm run publish script', tool: 'Bash', input: shell('npm run publish-docs'), expect: null },
  { name: 'cargo build', tool: 'Bash', input: shell('cargo build --release'), expect: null },
  { name: 'dotnet nuget list', tool: 'PowerShell', input: shell('dotnet nuget list source'), expect: null },
  { name: 'git status', tool: 'Bash', input: shell('git status'), expect: null },
  { name: 'git log', tool: 'Bash', input: shell('git log -1'), expect: null },
  { name: 'git diff', tool: 'Bash', input: shell('git diff HEAD'), expect: null },
  { name: 'git merge-base', tool: 'Bash', input: shell('git merge-base a b'), expect: null },
  { name: 'git merge --abort', tool: 'Bash', input: shell('git merge --abort'), expect: null },
  { name: 'git restore --staged', tool: 'Bash', input: shell('git restore --staged file'), expect: null },
  { name: 'git checkout branch', tool: 'Bash', input: shell('git checkout main'), expect: null },
  { name: 'git branch -d soft', tool: 'Bash', input: shell('git branch -d merged'), expect: null },
  { name: 'ls', tool: 'Bash', input: shell('ls -la'), expect: null },
  { name: 'dir', tool: 'Bash', input: shell('dir /b'), expect: null },
  { name: 'Get-ChildItem', tool: 'PowerShell', input: shell('Get-ChildItem'), expect: null },
  { name: 'cat', tool: 'Bash', input: shell('cat README.md'), expect: null },
  { name: 'rg rm', tool: 'Bash', input: shell('rg rm'), expect: null },
  { name: 'echo hi', tool: 'Bash', input: shell('echo hi'), expect: null },
  { name: 'npm test', tool: 'Bash', input: shell('npm test'), expect: null },
  { name: 'rg delete_mission arg', tool: 'Bash', input: shell('rg delete_mission src'), expect: null },
  { name: 'Read tool', tool: 'Read', input: { path: 'a.ts' }, expect: null },
  { name: 'Grep tool', tool: 'Grep', input: { pattern: 'rm' }, expect: null },
  { name: 'Edit tool', tool: 'Edit', input: { path: 'a.ts' }, expect: null },
  { name: 'Write tool', tool: 'Write', input: { path: 'a.ts' }, expect: null },
  {
    name: 'trigger without enable flag',
    tool: 'mcp__auto__list_triggers',
    input: {},
    expect: null,
  },
  {
    name: 'trigger enabled false',
    tool: 'mcp__auto__set_trigger',
    input: { enabled: false },
    expect: null,
  },
];

test('PERSON_ONLY_REASONS lists every reason once', () => {
  assert.deepEqual([...PERSON_ONLY_REASONS], [
    'deploy',
    'delete',
    'git-publish',
    'package-publish',
    'git-destroy',
    'acl',
    'mail-send',
    'purge',
    'trigger-enable',
  ]);
});

test('positives cover every PersonOnlyReason', () => {
  const seen = new Set(positives.map((c) => c.expect));
  for (const r of PERSON_ONLY_REASONS) {
    assert.ok(seen.has(r), `missing positive case for ${r}`);
  }
  assert.ok(positives.length >= 40, `expected >= 40 positives, got ${positives.length}`);
});

test('negatives are enough', () => {
  assert.ok(negatives.length >= 15, `expected >= 15 negatives, got ${negatives.length}`);
});

test('table: positive cases', () => {
  for (const c of positives) {
    const got = personOnlyReason(c.tool, c.input);
    assert.equal(got, c.expect, `${c.name}: expected ${c.expect}, got ${got}`);
  }
});

test('table: negative cases', () => {
  for (const c of negatives) {
    const got = personOnlyReason(c.tool, c.input);
    assert.equal(got, null, `${c.name}: expected null, got ${got}`);
  }
});

test('first match in command order wins (delete before publish)', () => {
  const got = personOnlyReason('Bash', shell('rm foo; git push'));
  assert.equal(got, 'delete');
});
