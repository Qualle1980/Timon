import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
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

/** Only an explicitly selected vault may be read; never discover a user's files. */
export function configuredVaultRoot(): string {
  const value = settingStr('TIMON_BRAIN_VAULT').trim();
  if (!value) return '';
  const path = value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
  if (!isAbsolute(path)) return '';
  try { return realpathSync(path); } catch { return ''; }
}
