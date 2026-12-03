import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { TIMON_HOME } from './paths.js';
import { settingStr } from './settings.js';

/**
 * Folders of a vault that hold copies or raw material, not notes: backups, snapshots and search
 * mirrors. A whole personal vault holds thousands of them; read, they would push real notes past
 * the scan cap and answer every search twice. Matched by folder name at any depth.
 */
export const VAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  '.obsidian', '.git', '.trash', 'node_modules',
  'backups', 'wiki-backups', '_pilot-backup', '_searchable', '_sources',
]);

/** The one external MCP server task agents keep (`TIMON_VAULT_MCP_SERVER`), '' when none. */
export function configuredVaultMcpServer(): string {
  return settingStr('TIMON_VAULT_MCP_SERVER').trim();
}

/** `..` only as a whole first segment leaves the parent; a child named `..x` stays inside. */
const LEAVES = /^\.\.(?:[\\/]|$)/;

export function pathInsideOrSame(parent: string, child: string): boolean {
  const a = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const b = process.platform === 'win32' ? child.toLowerCase() : child;
  const rel = relative(a, b);
  return rel === '' || (!LEAVES.test(rel) && !isAbsolute(rel));
}

const VAULT_PATH_KEY = 'TIMON_VAULT_PATH';
const BRAIN_VAULT_KEY = 'TIMON_BRAIN_VAULT';

/** One report per process: the keys disagree, and repeating it on every read would flood the log. */
let vaultSettingConflictReported = false;

function vaultSetting(key: string): string | null {
  try {
    return String(settingStr(key) ?? '').trim();
  } catch {
    return null;
  }
}

/**
 * One configured folder. Null when it is empty, relative, missing, not a directory,
 * or overlapping the Timon home: proposals and snapshots live under that home, so a
 * vault that contains it (or sits inside it) would put them in the vault tree.
 * `~/` is the account home. Nothing is searched for on disk.
 */
function resolveVaultFolder(raw: string): string | null {
  if (!raw) return null;
  const path = raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw;
  if (!isAbsolute(path)) return null;
  try {
    if (!statSync(path).isDirectory()) return null;
    const root = realpathSync(path);
    let home = TIMON_HOME;
    try { home = realpathSync(TIMON_HOME); } catch { /* not created yet */ }
    if (pathInsideOrSame(root, home) || pathInsideOrSame(home, root)) return null;
    return root;
  } catch {
    return null;
  }
}

/**
 * The one vault folder. `TIMON_VAULT_PATH` wins; `TIMON_BRAIN_VAULT` is read only when
 * that setting is empty. Both set and different after resolution: the path wins, and the
 * daemon says so once, by key name only.
 */
export function vaultRoot(): string | null {
  const vaultPath = vaultSetting(VAULT_PATH_KEY);
  const brain = vaultSetting(BRAIN_VAULT_KEY);
  if (vaultPath === null || brain === null) return null;
  if (vaultPath !== '' && brain !== '') {
    const primary = resolveVaultFolder(vaultPath);
    const fallback = resolveVaultFolder(brain);
    if (primary !== fallback && !vaultSettingConflictReported) {
      vaultSettingConflictReported = true;
      console.warn(`${VAULT_PATH_KEY} and ${BRAIN_VAULT_KEY} are both set and differ; ${VAULT_PATH_KEY} is used`);
    }
    return primary;
  }
  return resolveVaultFolder(vaultPath !== '' ? vaultPath : brain);
}

/** Only an explicitly selected vault may be read; never discover a user's files. '' when off. */
export function configuredVaultRoot(): string {
  return vaultRoot() ?? '';
}
