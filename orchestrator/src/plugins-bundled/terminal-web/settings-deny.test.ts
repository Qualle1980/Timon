/**
 * Which proposed commands the agent's own settings deny. A miss costs a card
 * whose "Allow" can never be carried out (live test 2026-12-06, C14/G2); a
 * false hit only takes "Allow" off one card.
 */
import '../../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandParts, deniedBy, readFolderSettings, ruleCovers } from './settings-deny.js';

const settings = (deny: unknown): { file: string; text: string } => ({
  file: join('.claude', 'settings.json'), text: JSON.stringify({ permissions: { deny } }),
});

test('the wildcard, prefix, exact and bare forms of a shell rule', () => {
  assert.equal(ruleCovers('Bash(gh pr merge*)', 'gh pr merge 12 --squash'), true);
  assert.equal(ruleCovers('Bash(gh pr merge*)', 'gh pr view 12'), false);
  assert.equal(ruleCovers('PowerShell(gh pr merge*)', 'gh pr merge 12'), true);
  assert.equal(ruleCovers('Bash(npm run test:*)', 'npm run test -- x.ts'), true);
  assert.equal(ruleCovers('Bash(npm run test:*)', 'npm run test'), true);
  assert.equal(ruleCovers('Bash(npm run test:*)', 'npm run testing'), false);
  assert.equal(ruleCovers('Bash(git push)', 'git push'), true);
  assert.equal(ruleCovers('Bash(git push)', 'git push origin x'), false);
  assert.equal(ruleCovers('Bash', 'ls'), true);
  assert.equal(ruleCovers('Bash(*)', 'ls'), true);
  assert.equal(ruleCovers('Bash(rm * -rf)', 'rm build -rf'), true);
  assert.equal(ruleCovers('Bash(a.b*)', 'axb'), false, 'a dot is a dot, not any character');
});

test('a rule for another tool never covers a command', () => {
  assert.equal(ruleCovers('Read(./.env)', 'cat .env'), false);
  assert.equal(ruleCovers('WebFetch', 'curl x'), false);
  assert.equal(ruleCovers('mcp__timon__task_integrate', 'gh pr merge 1'), false);
});

test('each part of a compound command is checked (wrong: `cd x && gh pr merge` slips through)', () => {
  assert.deepEqual(commandParts('cd repo && gh pr merge 1; echo ok | tee log || true'), ['cd repo', 'gh pr merge 1', 'echo ok', 'tee log', 'true']);
  assert.deepEqual(deniedBy('cd repo && gh pr merge 1', [settings(['Bash(gh pr merge*)'])]), {
    rule: 'Bash(gh pr merge*)', file: join('.claude', 'settings.json'),
  });
  assert.equal(deniedBy('cd repo && gh pr view 1', [settings(['Bash(gh pr merge*)'])]), null);
});

test('a broken or odd settings file denies nothing', () => {
  assert.equal(deniedBy('gh pr merge 1', [{ file: 'x', text: '{ not json' }]), null);
  assert.equal(deniedBy('gh pr merge 1', [settings('Bash(gh pr merge*)')]), null);
  assert.equal(deniedBy('gh pr merge 1', [settings([42, null])]), null);
  assert.equal(deniedBy('gh pr merge 1', [{ file: 'x', text: '{}' }]), null);
});

test('the folder\'s settings.json and settings.local.json are both read; an unknown folder reads none', () => {
  const folder = mkdtempSync(join(tmpdir(), 'timon-settings-deny-'));
  try {
    assert.deepEqual(readFolderSettings(folder), []);
    assert.deepEqual(readFolderSettings(null), []);
    mkdirSync(join(folder, '.claude'));
    writeFileSync(join(folder, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Bash(git push*)'] } }));
    const sources = readFolderSettings(folder);
    assert.deepEqual(sources.map((s) => s.file), [join('.claude', 'settings.local.json')]);
    assert.deepEqual(deniedBy('git push origin main', sources), { rule: 'Bash(git push*)', file: join('.claude', 'settings.local.json') });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
