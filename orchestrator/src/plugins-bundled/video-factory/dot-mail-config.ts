/**
 * The mail login for the Dot, read at the moment of use: the address and the switch are settings, the app password
 * is a secret in the vault (same way as the Gemini key). The password is only ever handed to the studio program on its
 * stdin; this module is the only place that reads it.
 */
import { dbApi } from '../../db.js';
import { vaultEnabled } from '../../secrets/availability.js';
import { readSecretValue } from '../../secrets/store.js';
import { settingBool, settingStr } from '../../settings.js';
import type { DotMailConfig } from './studio-jobs.js';

export const DOT_MAIL_SECRET = 'DOT_MAIL_APP_PASSWORD';
export const DOT_MAIL_ENABLED_SETTING = 'DOT_MAIL_ENABLED';
export const DOT_MAIL_FROM_SETTING = 'DOT_MAIL_FROM';
export const DOT_MAIL_TO_SETTING = 'DOT_MAIL_TO';

/** The app password, or null when the vault is off or holds none. A global row wins over scoped duplicates. */
export function readDotMailPassword(): string | null {
  if (!vaultEnabled()) return null;
  const rows = dbApi.getSecretsByName(DOT_MAIL_SECRET);
  if (rows.length === 0) return null;
  const row = rows.find((r) => r.grants.some((g) => g.scope_kind === 'global')) ?? rows[0]!;
  try {
    // Google shows an app password in groups with spaces; the spaces are not part of it.
    const value = readSecretValue(row.id).replace(/\s+/g, '');
    return value || null;
  } catch {
    return null;
  }
}

/** Reads the vault only while the switch is on, so an off switch never touches the secret. */
export function dotMailConfig(): DotMailConfig {
  const enabled = settingBool(DOT_MAIL_ENABLED_SETTING);
  return {
    enabled,
    from: settingStr(DOT_MAIL_FROM_SETTING).trim(),
    to: settingStr(DOT_MAIL_TO_SETTING).trim(),
    password: enabled ? readDotMailPassword() : null,
  };
}
