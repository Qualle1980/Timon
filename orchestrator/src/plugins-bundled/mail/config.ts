/**
 * What the mail module is allowed to read, resolved at the moment of use. Every account has its own switch and every
 * switch is off by default. A secret is read from the vault only while the switch of ITS account is on: the Gmail
 * switch is the only thing that lets this module touch `DOT_MAIL_APP_PASSWORD`.
 */
import { dbApi } from '../../db.js';
import { vaultEnabled } from '../../secrets/availability.js';
import { readSecretValue } from '../../secrets/store.js';
import { settingBool, settingInt, settingStr } from '../../settings.js';
import { DOT_MAIL_FROM_SETTING, DOT_MAIL_SECRET } from '../video-factory/dot-mail-config.js';
import type { MailAccountId } from './types.js';

export const CONTACT_SECRET = 'MAIL_CONTACT_PASSWORD';
export const STUDIO_SECRET = 'MAIL_STUDIO_PASSWORD';

export type ImapAccountConfig = { host: string; port: number; user: string; password: string | null };
export type MailConfig = {
  python: string;
  hotmail: { enabled: boolean; dir: string };
  gmail: { enabled: boolean; imap: () => ImapAccountConfig };
  contact: { enabled: boolean; imap: () => ImapAccountConfig };
  studio: { enabled: boolean; imap: () => ImapAccountConfig };
};

/** A global row wins over scoped duplicates; spaces are not part of an app password. Null when the vault is off or holds none. */
function readSecret(name: string): string | null {
  if (!vaultEnabled()) return null;
  const rows = dbApi.getSecretsByName(name);
  if (rows.length === 0) return null;
  const row = rows.find((r) => r.grants.some((g) => g.scope_kind === 'global')) ?? rows[0]!;
  try { return readSecretValue(row.id).replace(/\s+/g, '') || null; } catch { return null; }
}

export function enabledAccounts(): MailAccountId[] {
  return ([['hotmail', 'MAIL_HOTMAIL_ENABLED'], ['gmail', 'MAIL_GMAIL_ENABLED'], ['contact', 'MAIL_CONTACT_ENABLED'], ['studio', 'MAIL_STUDIO_ENABLED']] as const)
    .filter(([, key]) => settingBool(key)).map(([id]) => id);
}

export function mailConfig(): MailConfig {
  return {
    python: settingStr('MAIL_PYTHON').trim(),
    hotmail: { enabled: settingBool('MAIL_HOTMAIL_ENABLED'), dir: settingStr('MAIL_HOTMAIL_MCP_DIR').trim() },
    gmail: {
      enabled: settingBool('MAIL_GMAIL_ENABLED'),
      // Called only after the switch was seen on: an off switch never reads the vault.
      imap: () => ({
        host: 'imap.gmail.com', port: 993,
        user: (settingStr('MAIL_GMAIL_ADDRESS').trim() || settingStr(DOT_MAIL_FROM_SETTING).trim()),
        password: readSecret(DOT_MAIL_SECRET),
      }),
    },
    contact: {
      enabled: settingBool('MAIL_CONTACT_ENABLED'),
      imap: () => ({
        host: settingStr('MAIL_CONTACT_HOST').trim(), port: settingInt('MAIL_CONTACT_PORT'),
        user: settingStr('MAIL_CONTACT_ADDRESS').trim(), password: readSecret(CONTACT_SECRET),
      }),
    },
    studio: {
      enabled: settingBool('MAIL_STUDIO_ENABLED'),
      imap: () => ({
        host: settingStr('MAIL_STUDIO_HOST').trim(), port: settingInt('MAIL_STUDIO_PORT'),
        user: settingStr('MAIL_STUDIO_ADDRESS').trim(), password: readSecret(STUDIO_SECRET),
      }),
    },
  };
}

/** The server a send goes through, resolved at the moment of use. */
export type SmtpAccountConfig = { host: string; port: number; user: string; password: string | null };
/**
 * What the mail module may SEND, with its own switch per mailbox, separate from the reading switches and off by default.
 * A secret is read from the vault only while the send switch of ITS account is on, and only when the person presses Send.
 */
export type SendConfig = {
  python: string;
  hotmail: { enabled: boolean; dir: string };
  gmail: { enabled: boolean; smtp: () => SmtpAccountConfig };
  contact: { enabled: boolean; smtp: () => SmtpAccountConfig };
  studio: { enabled: boolean; smtp: () => SmtpAccountConfig };
};

export function sendConfig(): SendConfig {
  return {
    python: settingStr('MAIL_PYTHON').trim(),
    hotmail: { enabled: settingBool('MAIL_HOTMAIL_SEND_ENABLED'), dir: settingStr('MAIL_HOTMAIL_MCP_DIR').trim() },
    gmail: {
      enabled: settingBool('MAIL_GMAIL_SEND_ENABLED'),
      smtp: () => ({
        host: 'smtp.gmail.com', port: 465,
        user: settingStr('MAIL_GMAIL_ADDRESS').trim() || settingStr(DOT_MAIL_FROM_SETTING).trim(),
        password: readSecret(DOT_MAIL_SECRET),
      }),
    },
    contact: {
      enabled: settingBool('MAIL_CONTACT_SEND_ENABLED'),
      smtp: () => ({
        host: settingStr('MAIL_CONTACT_SMTP_HOST').trim(), port: settingInt('MAIL_CONTACT_SMTP_PORT'),
        user: settingStr('MAIL_CONTACT_ADDRESS').trim(), password: readSecret(CONTACT_SECRET),
      }),
    },
    studio: {
      enabled: settingBool('MAIL_STUDIO_SEND_ENABLED'),
      smtp: () => ({
        host: settingStr('MAIL_STUDIO_SMTP_HOST').trim(), port: settingInt('MAIL_STUDIO_SMTP_PORT'),
        user: settingStr('MAIL_STUDIO_ADDRESS').trim(), password: readSecret(STUDIO_SECRET),
      }),
    },
  };
}

export const sendEnabled = (account: MailAccountId): boolean => sendConfig()[account].enabled;
