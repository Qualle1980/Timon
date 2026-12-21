/**
 * The files of ONE Hotmail message, on the person's request only, through the same Microsoft 365 mail server as the
 * rest, started with `--preset mail --read-only`. Both tools used here (`list-mail-attachments`,
 * `get-mail-attachment-content`) are offered under `--read-only`; their names and arguments were taken from the
 * server's own `tools/list`, and the schema is looked at before every call.
 *
 * A download turns on the server's blob output (`MS365_MCP_BLOB_OUTPUT`), which makes it fetch the raw bytes
 * (`/$value`) and answer with the file as one base64 resource, and sets its own size limit (`MS365_MCP_BLOB_MAX_BYTES`)
 * to ours. Without blob output the server would decode a text file and hand it back as text, which is not the file.
 * An answer in the other form the server knows (`contentBytes` in a text block) is accepted too.
 */
import { z } from 'zod';
import {
  ATTACHMENT_ID, ATTACHMENT_MAX, ATTACHMENTS_LISTED_MAX, fallbackName, isRiskyFile, safeFileName,
  type AttachmentFileResult, type AttachmentInfo, type AttachmentListResult,
} from './attachments.js';
import { cleanLine } from './clean.js';
import { call, checkLogin, hasProps, withServer, type ServerOptions } from './hotmail-actions.js';
import { safeJson } from './hotmail.js';

const Listed = z.object({ value: z.array(z.unknown()) });
const One = z.object({
  id: z.string().min(1).max(600),
  name: z.string().nullish(),
  contentType: z.string().nullish(),
  size: z.number().nullish(),
  isInline: z.boolean().nullish(),
  '@odata.type': z.string().nullish(),
});
const SELECT = ['id', 'name', 'contentType', 'size', 'isInline'];

function toInfo(raw: unknown): AttachmentInfo | null {
  const parsed = One.safeParse(raw);
  if (!parsed.success) return null;
  const a = parsed.data;
  const type = cleanLine(a.contentType ?? '', 100);
  const name = safeFileName(a.name ?? '', fallbackName('0', type));
  // An attached mail without content, or a link to a cloud file, has nothing here to fetch: it is listed, not offered.
  const content = !/itemAttachment|referenceAttachment/i.test(a['@odata.type'] ?? '');
  return {
    id: a.id, name, size: typeof a.size === 'number' && a.size >= 0 ? a.size : null, type, inline: a.isInline === true,
    downloadable: content && ATTACHMENT_ID.test(a.id), risky: isRiskyFile(name, type),
  };
}

export type HotmailAttachmentsOptions = ServerOptions & { id: string };

/** What a failed call says: a message that is gone is its own answer. */
const GONE = /404|not ?found|ErrorItemNotFound|ResourceNotFound/i;

export async function listHotmailAttachments(options: HotmailAttachmentsOptions): Promise<AttachmentListResult> {
  const ran = await withServer(options, 'read', async (rpc, tools): Promise<AttachmentListResult> => {
    if (!hasProps(tools, 'verify-login') || !hasProps(tools, 'list-mail-attachments', 'messageId', 'select')) return { ok: false, problem: 'unexpected_server' };
    const login = await checkLogin(rpc);
    if (login) return { ok: false, problem: login };
    const answer = await call(rpc, 'list-mail-attachments', { messageId: options.id, select: SELECT, top: ATTACHMENTS_LISTED_MAX });
    if (answer.isError) return { ok: false, problem: GONE.test(answer.text) ? 'message_gone' : 'protocol' };
    const body = Listed.safeParse(safeJson(answer.text));
    if (!body.success) return { ok: false, problem: 'protocol' };
    // One that cannot be read is left out; it must not hide the others.
    return { ok: true, attachments: body.data.value.flatMap((raw) => { const one = toInfo(raw); return one ? [one] : []; }).slice(0, ATTACHMENTS_LISTED_MAX) };
  });
  return ran.ok ? ran.value : { ok: false, problem: ran.problem };
}

const FileCall = z.object({
  content: z.array(z.object({
    type: z.string(), text: z.string().optional(), resource: z.object({ blob: z.string().optional() }).optional(),
  })).default([]),
  isError: z.boolean().optional(),
});
const Bytes = z.object({ contentBytes: z.string() });

/** The base64 of a file out of either answer form the server has; null when there is none. */
export function blobOf(raw: unknown): { blob: string } | { error: string } | null {
  const parsed = FileCall.safeParse(raw);
  if (!parsed.success) return null;
  const text = parsed.data.content.find((c) => c.type === 'text')?.text ?? '';
  if (parsed.data.isError) return { error: text };
  const blob = parsed.data.content.find((c) => c.type === 'resource')?.resource?.blob;
  if (typeof blob === 'string') return { blob };
  const inText = Bytes.safeParse(safeJson(text));
  return inText.success ? { blob: inText.data.contentBytes } : null;
}

/** The most base64 characters a file of `ATTACHMENT_MAX` bytes may have. */
const BLOB_CHARS_MAX = Math.ceil(ATTACHMENT_MAX / 3) * 4;

export async function fetchHotmailAttachment(options: HotmailAttachmentsOptions & { attachmentId: string }): Promise<AttachmentFileResult> {
  if (!ATTACHMENT_ID.test(options.attachmentId)) return { ok: false, problem: 'not_found' };
  const ran = await withServer({
    limitMs: 240_000,
    ...options,
    env: { ...options.env, MS365_MCP_BLOB_OUTPUT: 'true', MS365_MCP_BLOB_MAX_BYTES: String(ATTACHMENT_MAX) },
    // The file as base64 in one JSON line, with room for the rest of the answer.
    outCap: Math.ceil(ATTACHMENT_MAX * 4 / 3) + 4 * 1024 * 1024,
  }, 'read', async (rpc, tools): Promise<AttachmentFileResult> => {
    if (!hasProps(tools, 'verify-login') || !hasProps(tools, 'list-mail-attachments', 'messageId', 'select')
      || !hasProps(tools, 'get-mail-attachment-content', 'messageId', 'attachmentId')) return { ok: false, problem: 'unexpected_server' };
    const login = await checkLogin(rpc);
    if (login) return { ok: false, problem: login };
    // The list first: it gives the name, and says before any byte moves that the file is too big or has no content.
    const listed = await call(rpc, 'list-mail-attachments', { messageId: options.id, select: SELECT, top: ATTACHMENTS_LISTED_MAX });
    if (listed.isError) return { ok: false, problem: GONE.test(listed.text) ? 'message_gone' : 'protocol' };
    const body = Listed.safeParse(safeJson(listed.text));
    if (!body.success) return { ok: false, problem: 'protocol' };
    const info = body.data.value.flatMap((raw) => { const one = toInfo(raw); return one ? [one] : []; }).find((a) => a.id === options.attachmentId);
    if (!info) return { ok: false, problem: 'not_found' };
    if (!info.downloadable) return { ok: false, problem: 'not_downloadable' };
    if (info.size !== null && info.size > ATTACHMENT_MAX) return { ok: false, problem: 'too_large' };

    const raw = await rpc.request('tools/call', { name: 'get-mail-attachment-content', arguments: { messageId: options.id, attachmentId: options.attachmentId } });
    const got = blobOf(raw);
    if (!got) return { ok: false, problem: 'protocol' };
    if ('error' in got) return { ok: false, problem: /download limit|larger than/i.test(got.error) ? 'too_large' : GONE.test(got.error) ? 'not_found' : 'protocol' };
    // The size in the list may lie, and so may the server: the real length counts.
    if (got.blob.length > BLOB_CHARS_MAX + 4) return { ok: false, problem: 'too_large' };
    const data = Buffer.from(got.blob, 'base64');
    if (data.length > ATTACHMENT_MAX) return { ok: false, problem: 'too_large' };
    return { ok: true, data, name: info.name };
  });
  return ran.ok ? ran.value : { ok: false, problem: ran.problem };
}
