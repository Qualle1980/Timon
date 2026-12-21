/**
 * The two things Timon does with ONE Hotmail message beyond the list: read its text on demand, and send an answer to it.
 * Both start the Microsoft 365 mail server for the length of the call only and end it afterwards.
 *
 * Reading starts it read only (`hotmailArgs(…, 'read')`). The send is the only start without `--read-only`, and then
 * the server's own filter offers `verify-login` and `reply-mail-message` and nothing else (`HOTMAIL_SEND_TOOLS`).
 * The tool's schema is looked at before every call; a server that changed is a state, not a wrong call.
 *
 * Microsoft chooses the recipient of a reply unless it is told. So the recipient the person saw on the page is passed
 * explicitly (`message.toRecipients`), and the text goes as `message.body` of type text, which keeps the line breaks.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { minimalEnv, startChild } from './child.js';
import { cleanBlock, cleanLine, markupToLines } from './clean.js';
import {
  Failure, HOTMAIL_ENTRY, hotmailArgs, Login, PROTOCOL, safeJson, session, textOf, ToolList,
} from './hotmail.js';
import { FULL_TEXT_MAX, READ_TEXT_MAX, TO_MAX, type AccountProblem, type OriginalResult } from './types.js';

export type ServerOptions = {
  /** The server's working folder (the setting). */
  dir: string;
  /** The whole call, start to end. */
  limitMs?: number;
  /** Stand-ins for tests: the program and its arguments instead of the real server. */
  command?: string;
  args?: string[];
  onStart?: (pid: number) => void;
  /** Extra variables for the server (a file download turns on its blob output); nothing of Timon's own is ever passed. */
  env?: Record<string, string>;
  /** The most the server may write, for a call that brings a file. */
  outCap?: number;
};

export type Tools = z.infer<typeof ToolList>['tools'];
export type Rpc = ReturnType<typeof session>;

/** Runs `work` against a started server. `work` may throw a `Failure`; the child is always ended. */
export async function withServer<T>(
  options: ServerOptions, purpose: 'read' | 'send', work: (rpc: Rpc, tools: Tools) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; problem: AccountProblem }> {
  const entry = join(options.dir, ...HOTMAIL_ENTRY);
  const command = options.command ?? process.execPath;
  if (!options.command && !existsSync(entry)) return { ok: false, problem: 'server_missing' };
  const deadline = Date.now() + (options.limitMs ?? 90_000);
  const child = startChild(command, options.args ?? hotmailArgs(entry, purpose), { cwd: options.dir, env: minimalEnv({ MS365_MCP_TENANT_ID: 'consumers', ...options.env }) });
  if (child.proc.pid) options.onStart?.(child.proc.pid);
  const hard = setTimeout(() => child.stop(), Math.max(1, deadline - Date.now()) + 2_000);
  hard.unref();
  try {
    const rpc = session(child, deadline, options.outCap);
    await rpc.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'timon-mail', version: '1' } });
    rpc.notify('notifications/initialized');
    const listed = ToolList.safeParse(await rpc.request('tools/list', {}));
    return { ok: true, value: await work(rpc, listed.success ? listed.data.tools : []) };
  } catch (error) {
    return { ok: false, problem: error instanceof Failure ? error.problem : 'protocol' };
  } finally {
    clearTimeout(hard);
    child.stop();
  }
}

export const hasProps = (tools: Tools, name: string, ...props: string[]): boolean => {
  const found = tools.find((t) => t.name === name)?.inputSchema?.properties ?? {};
  return props.every((p) => p in found);
};

export async function call(rpc: Rpc, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  return textOf(await rpc.request('tools/call', { name, arguments: args }));
}

/** Not signed in is the person's step; a failed Graph call is a connection state. */
export async function checkLogin(rpc: Rpc): Promise<AccountProblem | null> {
  const status = Login.safeParse(safeJson((await call(rpc, 'verify-login', {})).text));
  if (!status.success) return 'protocol';
  if (status.data.success) return null;
  return /graph api access failed/i.test(status.data.message ?? '') ? 'connect_failed' : 'not_signed_in';
}

const Address = z.object({ emailAddress: z.object({ address: z.string().nullish() }).nullish() });
const Header = z.object({ from: Address.nullish(), replyTo: z.array(Address).nullish(), subject: z.string().nullish(),
  toRecipients: z.array(Address).nullish(), body: z.object({ contentType: z.string().nullish(), content: z.string().nullish() }).nullish() });
const MailText = z.object({ text: z.string().nullish(), truncated: z.boolean().nullish() });
const MailTexts = z.union([z.array(MailText), z.object({ messages: z.array(MailText) })]);
const addressOf = (a: z.infer<typeof Address>): string => a.emailAddress?.address?.trim() ?? '';

export type HotmailReadOptions = ServerOptions & { id: string; maxChars: number };

/**
 * One message: its text (when `maxChars` > 0) and who it is from, read only. `read-mail-text` drops the quoted part of a
 * conversation, which is right for the General. The person's page asks for more than `READ_TEXT_MAX` characters and gets
 * the body as the mailbox holds it. Both are plain reads: the server runs with `--read-only` and marks nothing as read.
 */
export async function readHotmailMessage(options: HotmailReadOptions): Promise<OriginalResult> {
  const whole = options.maxChars > READ_TEXT_MAX;
  const ran = await withServer(options, 'read', async (rpc, tools): Promise<OriginalResult> => {
    if (!hasProps(tools, 'verify-login') || !hasProps(tools, 'get-mail-message', 'messageId', 'select')
      || (options.maxChars > 0 && !whole && !hasProps(tools, 'read-mail-text', 'messageIds', 'maxChars'))) return { ok: false, problem: 'unexpected_server' };
    const login = await checkLogin(rpc);
    if (login) return { ok: false, problem: login };
    const head = await call(rpc, 'get-mail-message', { messageId: options.id, select: ['from', 'replyTo', 'subject', ...(whole ? ['toRecipients', 'body'] : [])] });
    if (head.isError) return { ok: false, problem: /404|not ?found|ErrorItemNotFound|ResourceNotFound/i.test(head.text) ? 'message_gone' : 'protocol' };
    const header = Header.safeParse(safeJson(head.text));
    if (!header.success) return { ok: false, problem: 'protocol' };
    let text = '';
    let truncated = false;
    if (whole) {
      const content = header.data.body?.content;
      if (typeof content !== 'string') return { ok: false, problem: 'protocol' };
      const all = cleanBlock(header.data.body?.contentType?.toLowerCase() === 'html' ? markupToLines(content) : content, Infinity);
      text = all.slice(0, Math.min(options.maxChars, FULL_TEXT_MAX));
      truncated = text.length < all.length;
    } else if (options.maxChars > 0) {
      const body = await call(rpc, 'read-mail-text', { messageIds: [options.id], maxChars: Math.min(options.maxChars, READ_TEXT_MAX) });
      if (body.isError) return { ok: false, problem: 'protocol' };
      const parsed = MailTexts.safeParse(safeJson(body.text));
      if (!parsed.success) return { ok: false, problem: 'protocol' };
      const first = (Array.isArray(parsed.data) ? parsed.data : parsed.data.messages)[0];
      text = cleanBlock(first?.text ?? '', READ_TEXT_MAX);
      truncated = first?.truncated === true;
    }
    return {
      ok: true, text, truncated,
      headers: {
        from: header.data.from ? addressOf(header.data.from) || null : null,
        replyTo: (header.data.replyTo ?? []).map(addressOf).filter(Boolean),
        messageId: null, references: null, subject: cleanLine(header.data.subject ?? '', 200),
        to: (header.data.toRecipients ?? []).map((a) => cleanLine(addressOf(a), 254)).filter(Boolean).slice(0, TO_MAX),
      },
    };
  });
  return ran.ok ? ran.value : { ok: false, problem: ran.problem };
}

/** Why Microsoft refused to send, or that it is unclear whether it did. */
export type HotmailSendResult =
  | { kind: 'sent' }
  | { kind: 'failed'; reason: AccountProblem | 'send_not_allowed' | 'refused' }
  | { kind: 'unclear' };

/**
 * What a failed reply call says. A missing right (the sign-in has only the read right) is its own answer: the person
 * signs in once more. A server-side failure leaves open whether the mail left; it is never tried again.
 */
export function classifyReplyError(text: string): 'send_not_allowed' | 'unclear' | 'refused' {
  if (/\b(401|403)\b|forbidden|access ?denied|insufficient|unauthori[sz]ed|consent|AADSTS|interaction_required|not (logged|signed) in|re-?authenticat|scope/i.test(text)) return 'send_not_allowed';
  if (/\b5\d\d\b|time[d ]?-?out|gateway|unavailable|ECONNRESET|socket hang up/i.test(text)) return 'unclear';
  return 'refused';
}

export type HotmailSendOptions = ServerOptions & { id: string; to: string; text: string };

/**
 * Sends the answer to one message. Before the reply call is written, every problem is a clear `failed`; from the moment
 * it is written, an answer that is not a clear refusal (timeout, a server that ended, an unreadable answer) is `unclear`.
 */
export async function sendHotmailReply(options: HotmailSendOptions): Promise<HotmailSendResult> {
  let written = false;
  const ran = await withServer(options, 'send', async (rpc, tools): Promise<HotmailSendResult> => {
    if (!hasProps(tools, 'verify-login') || !hasProps(tools, 'reply-mail-message', 'messageId', 'body')) return { kind: 'failed', reason: 'unexpected_server' };
    const login = await checkLogin(rpc);
    if (login) return { kind: 'failed', reason: login === 'not_signed_in' ? 'send_not_allowed' : login };
    written = true;
    let raw: unknown;
    try {
      raw = await rpc.request('tools/call', { name: 'reply-mail-message', arguments: {
        messageId: options.id,
        body: { message: { toRecipients: [{ emailAddress: { address: options.to } }], body: { contentType: 'text', content: options.text } } },
      } });
    } catch (error) {
      // A JSON-RPC error means the server refused the arguments before it did anything.
      if (error instanceof Failure && error.problem === 'protocol') return { kind: 'failed', reason: 'refused' };
      return { kind: 'unclear' };
    }
    // The server did answer the call, only not in a readable way: the mail may have left.
    let answer: { text: string; isError: boolean };
    try { answer = textOf(raw); } catch { return { kind: 'unclear' }; }
    if (!answer.isError) return { kind: 'sent' };
    const why = classifyReplyError(answer.text);
    return why === 'unclear' ? { kind: 'unclear' } : { kind: 'failed', reason: why };
  });
  if (ran.ok) return ran.value;
  // The server could not be started or broke off. Only a break after the reply call was written leaves it open.
  return written ? { kind: 'unclear' } : { kind: 'failed', reason: ran.problem };
}
