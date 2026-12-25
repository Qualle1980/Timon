/**
 * The two ways the mail module goes to a mailbox for ONE message: reading it on demand and sending the answer.
 * Both are injected into the routes, so a test never needs a real mailbox. The accounts are told apart here and
 * nowhere else: Hotmail through the Microsoft 365 mail server, the others over IMAP and SMTP.
 */
import { mailConfig, sendConfig, type MailConfig, type SendConfig } from './config.js';
import type { AttachmentFileResult, AttachmentListResult } from './attachments.js';
import { readHotmailMessage, sendHotmailReply } from './hotmail-actions.js';
import { fetchHotmailAttachment, listHotmailAttachments } from './hotmail-attachments.js';
import { isMailAddress } from './clean.js';
import { fetchImapAttachment, listImapAttachments, readImapMessage } from './imap.js';
import { sendSmtp } from './smtp.js';
import type { DraftRow } from './drafts.js';
import type { MailAccountId, OriginalResult, SendOutcome } from './types.js';

export type ReadOriginal = (account: MailAccountId, extId: string, maxChars: number) => Promise<OriginalResult>;
/** The files of one message, on the person's request: listed, or one of them fetched. Nothing is kept. */
export type AttachmentReader = {
  list: (account: MailAccountId, extId: string) => Promise<AttachmentListResult>;
  fetch: (account: MailAccountId, extId: string, attachmentId: string) => Promise<AttachmentFileResult>;
};
export type SendAnswer = (draft: DraftRow) => Promise<SendOutcome>;

export function readOriginalWith(config: () => MailConfig): ReadOriginal {
  return async (account, extId, maxChars) => {
    const cfg = config();
    if (account === 'hotmail') {
      if (!cfg.hotmail.dir) return { ok: false, problem: 'not_set_up' };
      return readHotmailMessage({ dir: cfg.hotmail.dir, id: extId, maxChars });
    }
    const imap = cfg[account].imap();
    if (!imap.host || !imap.user) return { ok: false, problem: 'not_set_up' };
    if (!imap.password) return { ok: false, problem: 'no_password' };
    return readImapMessage({ host: imap.host, port: imap.port, user: imap.user, password: imap.password, extId, maxChars }, { python: cfg.python });
  };
}

export function attachmentReaderWith(config: () => MailConfig): AttachmentReader {
  return {
    async list(account, extId) {
      const cfg = config();
      if (account === 'hotmail') {
        if (!cfg.hotmail.dir) return { ok: false, problem: 'not_set_up' };
        return listHotmailAttachments({ dir: cfg.hotmail.dir, id: extId });
      }
      const imap = cfg[account].imap();
      if (!imap.host || !imap.user) return { ok: false, problem: 'not_set_up' };
      if (!imap.password) return { ok: false, problem: 'no_password' };
      return listImapAttachments({ host: imap.host, port: imap.port, user: imap.user, password: imap.password, extId }, { python: cfg.python });
    },
    async fetch(account, extId, attachmentId) {
      const cfg = config();
      if (account === 'hotmail') {
        if (!cfg.hotmail.dir) return { ok: false, problem: 'not_set_up' };
        return fetchHotmailAttachment({ dir: cfg.hotmail.dir, id: extId, attachmentId });
      }
      const imap = cfg[account].imap();
      if (!imap.host || !imap.user) return { ok: false, problem: 'not_set_up' };
      if (!imap.password) return { ok: false, problem: 'no_password' };
      return fetchImapAttachment({ host: imap.host, port: imap.port, user: imap.user, password: imap.password, extId, part: attachmentId }, { python: cfg.python });
    },
  };
}

export function sendAnswerWith(config: () => SendConfig, send: typeof sendSmtp = sendSmtp): SendAnswer {
  return async (draft) => {
    const cfg = config();
    if (draft.account === 'hotmail') {
      if (!cfg.hotmail.dir) return { kind: 'failed', reason: 'not_set_up' };
      return sendHotmailReply({ dir: cfg.hotmail.dir, id: draft.ext_id, to: draft.to_addr, text: draft.text });
    }
    const smtp = cfg[draft.account].smtp();
    if (!smtp.host || !smtp.user || !isMailAddress(smtp.user)) return { kind: 'failed', reason: 'not_set_up' };
    if (!smtp.password) return { kind: 'failed', reason: 'no_password' };
    return send({
      host: smtp.host, port: smtp.port, user: smtp.user, password: smtp.password, fromAddr: smtp.user, to: draft.to_addr,
      subject: draft.subject, text: draft.text, inReplyTo: draft.in_reply_to, references: draft.refs,
    }, { python: cfg.python });
  };
}

export const defaultReadOriginal: ReadOriginal = readOriginalWith(mailConfig);
export const defaultSendAnswer: SendAnswer = sendAnswerWith(sendConfig);
export const defaultAttachments: AttachmentReader = attachmentReaderWith(mailConfig);
