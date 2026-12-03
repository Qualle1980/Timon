/**
 * One vault folder: `TIMON_VAULT_PATH`, then `TIMON_BRAIN_VAULT` when that is empty.
 * A temporary TIMON_HOME (test-home) and invented folders only.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TIMON_HOME } from './paths.js';
import { invalidateSettingsCache, setSetting } from './settings.js';
import { configuredVaultRoot as configuredFromVault } from './vault.js';
import { configuredVaultRoot, vaultRoot } from './vault-root.js';

delete process.env.TIMON_VAULT_PATH;
delete process.env.TIMON_BRAIN_VAULT;

function use(vaultPath: string, brain: string): void {
  delete process.env.TIMON_VAULT_PATH;
  delete process.env.TIMON_BRAIN_VAULT;
  const pathSet = setSetting('TIMON_VAULT_PATH', vaultPath);
  const brainSet = setSetting('TIMON_BRAIN_VAULT', brain);
  assert.equal(pathSet.ok, true, pathSet.ok ? '' : pathSet.error);
  assert.equal(brainSet.ok, true, brainSet.ok ? '' : brainSet.error);
  invalidateSettingsCache();
}

function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

test('only TIMON_VAULT_PATH is used, and both modules report that same folder', () => {
  const vault = tempDir('timon-vault-path-');
  try {
    use(vault, '');
    const resolved = realpathSync(vault);
    assert.equal(vaultRoot(), resolved);
    assert.equal(configuredVaultRoot(), resolved);
    assert.equal(configuredFromVault(), resolved);
  } finally {
    use('', '');
    rmSync(vault, { recursive: true, force: true });
  }
});

test('only TIMON_BRAIN_VAULT is the fallback, and both modules report that same folder', () => {
  const vault = tempDir('timon-brain-vault-');
  try {
    use('', vault);
    const resolved = realpathSync(vault);
    assert.equal(vaultRoot(), resolved);
    assert.equal(configuredVaultRoot(), resolved);
    assert.equal(configuredFromVault(), resolved);
  } finally {
    use('', '');
    rmSync(vault, { recursive: true, force: true });
  }
});

test('both settings resolve to the same folder and the daemon stays quiet', () => {
  const vault = tempDir('timon-vault-same-');
  mkdirSync(join(vault, 'nested'));
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    use(vault, join(vault, 'nested', '..'));
    assert.equal(vaultRoot(), realpathSync(vault));
    assert.equal(configuredVaultRoot(), configuredFromVault());
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = orig;
    use('', '');
    rmSync(vault, { recursive: true, force: true });
  }
});

test('when both differ TIMON_VAULT_PATH wins and one warning names the keys only', () => {
  const primary = tempDir('timon-vault-primary-');
  const fallback = tempDir('timon-vault-fallback-');
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    use(primary, fallback);
    const resolved = realpathSync(primary);
    assert.equal(vaultRoot(), resolved);
    assert.equal(vaultRoot(), resolved);
    assert.equal(configuredFromVault(), resolved);
    const keyWarnings = () => warnings.filter((line) => line.includes('TIMON_VAULT_PATH') && line.includes('TIMON_BRAIN_VAULT'));
    assert.equal(keyWarnings().length, 1);
    const line = keyWarnings()[0] ?? '';
    for (const secret of [primary, fallback, resolved, realpathSync(fallback)]) {
      assert.equal(line.includes(secret), false);
    }
    // A set but unusable TIMON_VAULT_PATH still wins: the older key is only for an empty one.
    use(join(primary, 'missing'), fallback);
    assert.equal(vaultRoot(), null);
    assert.equal(keyWarnings().length, 1);
  } finally {
    console.warn = orig;
    use('', '');
    rmSync(primary, { recursive: true, force: true });
    rmSync(fallback, { recursive: true, force: true });
  }
});

test('a relative path resolves to null', () => {
  use('notes/vault', '');
  try {
    assert.equal(vaultRoot(), null);
    assert.equal(configuredVaultRoot(), '');
    assert.equal(configuredFromVault(), null);
  } finally {
    use('', '');
  }
});

test('a ~/ path resolves under the account home', () => {
  const account = tempDir('timon-tilde-home-');
  const vault = join(account, 'notes');
  mkdirSync(vault);
  const savedHome = process.env.HOME;
  const savedProfile = process.env.USERPROFILE;
  process.env.HOME = account;
  process.env.USERPROFILE = account;
  try {
    use('~/notes', '');
    assert.equal(vaultRoot(), realpathSync(vault));
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedProfile;
    use('', '');
    rmSync(account, { recursive: true, force: true });
  }
});

test('a missing folder resolves to null', () => {
  const parent = tempDir('timon-vault-missing-');
  try {
    use(join(parent, 'absent'), '');
    assert.equal(vaultRoot(), null);
  } finally {
    use('', '');
    rmSync(parent, { recursive: true, force: true });
  }
});

test('a file is not a vault folder', () => {
  const dir = tempDir('timon-vault-file-');
  const file = join(dir, 'note.md');
  writeFileSync(file, '# note\n');
  try {
    use(file, '');
    assert.equal(vaultRoot(), null);
  } finally {
    use('', '');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a vault that is the Timon home, inside it, or around it resolves to null', () => {
  const inside = join(TIMON_HOME, 'vault-inside-home');
  mkdirSync(inside, { recursive: true });
  const around = realpathSync(join(TIMON_HOME, '..'));
  try {
    for (const bad of [TIMON_HOME, inside, around]) {
      use(bad, '');
      assert.equal(vaultRoot(), null, bad);
    }
  } finally {
    use('', '');
    rmSync(inside, { recursive: true, force: true });
  }
});
