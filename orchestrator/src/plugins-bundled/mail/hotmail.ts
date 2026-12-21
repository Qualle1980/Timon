/**
 * Hotmail / Outlook.com through the Microsoft 365 MCP server, started per query over stdio and ended afterwards,
 * also on an error or the time limit. Reading starts it with `--preset mail --read-only`; the one send of an answer
 * starts it WITHOUT `--read-only` but with only `verify-login` and `reply-mail-message` enabled (`hotmail-actions.ts`).
 * Only the tools of `HOTMAIL_TOOLS` are ever named. The sign-in itself is the person's own step (`Hotmail-anmelden.cmd`
 * for reading, a second sign-in for sending); nothing here logs in.
 *
 * The folder is an ordinary setting, not a path in the code. The child gets a minimal environment and no Timon secret.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { minimalEnv, startChild } from './child.js';
import { cleanLine, snippetOf } from './clean.js';
import type { FetchedMail, FetchResult } from './types.js';

export const HOTMAIL_ENTRY = ['node_modules', '@softeria', 'ms-365-mcp-server', 'dist', 'index.js'] as const;
/** The only tools this module may call on that server. */
export const HOTMAIL_TOOLS = [
  'verify-login', 'list-mail-folder-messages', 'list-mail-messages', 'read-mail-text', 'get-mail-message', 'reply-mail-message',
  // The person's own request for the files of one mail (`hotmail-attachments.ts`); both are offered under `--read-only`.
  'list-mail-attachments', 'get-mail-attachment-content',
] as const;
/** The server's own tool filter for the send: nothing but the login check and the one reply tool is even offered. */
export const HOTMAIL_SEND_TOOLS = '^(verify-login|reply-mail-message)$';
/** The arguments of the server for reading (`read`) and for the one send (`send`). The send is the only start without `--read-only`. */
export const hotmailArgs = (entry: string, purpose: 'read' | 'send'): string[] =>
  purpose === 'read' ? [entry, '--preset', 'mail', '--read-only'] : [entry, '--enabled-tools', HOTMAIL_SEND_TOOLS];
export const PROTOCOL = '2025-03-26';
/** Room for the body of one long message; the list is far smaller. */
const OUT_CAP = 16 * 1024 * 1024;

export type HotmailOptions = {
  /** The server's working folder (the setting). */
  dir: string;
  limit: number;
  days: number;
  /** The whole query, start to end. */
  limitMs?: number;
  /** Stand-ins for tests: the program to run and its arguments instead of the real server. */
  command?: string;
  args?: string[];
  /** Tests: told the process id, to prove the process is gone afterwards. */
  onStart?: (pid: number) => void;
};

export class Failure extends Error {
  constructor(readonly problem: Extract<FetchResult, { ok: false }>['problem']) { super(problem); }
}

export const Rpc = z.object({ id: z.union([z.number(), z.string()]).optional(), result: z.unknown().optional(), error: z.unknown().optional() });
export const ToolList = z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).passthrough().optional() })) });
export const ToolResult = z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })).default([]), isError: z.boolean().optional() });
export const Login = z.object({ success: z.boolean(), message: z.string().optional() }).passthrough();
const Graph = z.object({ value: z.array(z.unknown()) });
const Message = z.object({
  id: z.string(),
  subject: z.string().nullish(),
  from: z.object({ emailAddress: z.object({ name: z.string().nullish(), address: z.string().nullish() }).nullish() }).nullish(),
  receivedDateTime: z.string().nullish(),
  bodyPreview: z.string().nullish(),
  internetMessageHeaders: z.array(z.object({ name: z.string(), value: z.string() })).nullish(),
});

/** A minimal JSON-RPC session over the child's stdio (one JSON object per line). */
/** `cap` is the most the server may write in all: a file as base64 needs more than a mail. */
export function session(child: ReturnType<typeof startChild>, deadline: number, cap = OUT_CAP) {
  let buffer = '';
  let total = 0;
  let next = 1;
  const waiting = new Map<number | string, { ok: (value: unknown) => void; fail: (error: Failure) => void }>();
  child.proc.stdout.on('data', (chunk: string) => {
    total += chunk.length;
    if (total > cap) { for (const w of waiting.values()) w.fail(new Failure('protocol')); waiting.clear(); child.stop(); return; }
    buffer += chunk;
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line.startsWith('{')) continue;
      let parsed: z.infer<typeof Rpc>;
      try { parsed = Rpc.parse(JSON.parse(line)); } catch { continue; }
      const waiter = parsed.id !== undefined ? waiting.get(parsed.id) : undefined;
      if (!waiter) continue;
      waiting.delete(parsed.id!);
      if (parsed.error !== undefined) waiter.fail(new Failure('protocol')); else waiter.ok(parsed.result);
    }
  });
  const ended = (): void => { for (const w of waiting.values()) w.fail(new Failure('server_missing')); waiting.clear(); };
  child.proc.on('close', ended);
  child.proc.on('error', ended);
  const send = (value: unknown): void => { child.proc.stdin.write(`${JSON.stringify(value)}\n`); };
  return {
    request(method: string, params: unknown): Promise<unknown> {
      const id = next++;
      return new Promise((ok, fail) => {
        const left = deadline - Date.now();
        if (left <= 0) { fail(new Failure('timeout')); return; }
        const timer = setTimeout(() => { waiting.delete(id); fail(new Failure('timeout')); }, left);
        timer.unref();
        waiting.set(id, { ok: (v) => { clearTimeout(timer); ok(v); }, fail: (e) => { clearTimeout(timer); fail(e); } });
        send({ jsonrpc: '2.0', id, method, params });
      });
    },
    notify(method: string): void { send({ jsonrpc: '2.0', method }); },
  };
}

export function textOf(result: unknown): { text: string; isError: boolean } {
  const parsed = ToolResult.safeParse(result);
  if (!parsed.success) throw new Failure('protocol');
  return { text: parsed.data.content.find((c) => c.type === 'text')?.text ?? '', isError: parsed.data.isError === true };
}

function toMail(raw: unknown, now: number): FetchedMail | null {
  const one = Message.safeParse(raw);
  if (!one.success) return null;
  const m = one.data;
  const headers = new Map((m.internetMessageHeaders ?? []).map((h) => [h.name.toLowerCase(), h.value]));
  const who = m.from?.emailAddress;
  const name = who?.name ?? '';
  const address = who?.address ?? '';
  const at = m.receivedDateTime ? Date.parse(m.receivedDateTime) : NaN;
  return {
    id: m.id.slice(0, 300),
    from: cleanLine(name && address ? `${name} <${address}>` : address || name, 200),
    subject: cleanLine(m.subject ?? '', 200),
    at: Number.isFinite(at) ? at : now,
    bulk: Boolean(headers.get('list-unsubscribe')?.trim()) || ['bulk', 'list', 'junk'].includes((headers.get('precedence') ?? '').trim().toLowerCase()),
    snippet: snippetOf(m.bodyPreview ?? ''),
  };
}

export async function readHotmail(options: HotmailOptions): Promise<FetchResult> {
  const entry = join(options.dir, ...HOTMAIL_ENTRY);
  const command = options.command ?? process.execPath;
  if (!options.command && !existsSync(entry)) return { ok: false, problem: 'server_missing' };
  const args = options.args ?? hotmailArgs(entry, 'read');
  const deadline = Date.now() + (options.limitMs ?? 90_000);
  const child = startChild(command, args, { cwd: options.dir, env: minimalEnv({ MS365_MCP_TENANT_ID: 'consumers' }) });
  if (child.proc.pid) options.onStart?.(child.proc.pid);
  const hard = setTimeout(() => child.stop(), Math.max(1, deadline - Date.now()) + 2_000);
  hard.unref();
  try {
    const rpc = session(child, deadline);
    await rpc.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'timon-mail', version: '1' } });
    rpc.notify('notifications/initialized');

    // The schema is looked at before the call: a server that changed its tools is a state, not a wrong query.
    const listed = ToolList.safeParse(await rpc.request('tools/list', {}));
    const tools = listed.success ? listed.data.tools : [];
    const login = tools.find((t) => t.name === 'verify-login');
    const folder = tools.find((t) => t.name === 'list-mail-folder-messages');
    const props = folder?.inputSchema?.properties ?? {};
    if (!login || !folder || !('mailFolderId' in props) || !('select' in props) || !('top' in props)) return { ok: false, problem: 'unexpected_server' };

    const status = Login.safeParse(safeJson(textOf(await rpc.request('tools/call', { name: 'verify-login', arguments: {} })).text));
    if (!status.success) return { ok: false, problem: 'protocol' };
    if (!status.data.success) return { ok: false, problem: /graph api access failed/i.test(status.data.message ?? '') ? 'connect_failed' : 'not_signed_in' };

    const since = new Date(Date.now() - options.days * 86_400_000).toISOString();
    const ask = async (select: string[]) => textOf(await rpc.request('tools/call', {
      name: 'list-mail-folder-messages',
      arguments: {
        mailFolderId: 'inbox', top: options.limit, select,
        filter: `receivedDateTime ge ${since}`, orderby: ['receivedDateTime desc'],
      },
    }));
    const base = ['id', 'subject', 'from', 'receivedDateTime', 'bodyPreview'];
    let answer = await ask([...base, 'internetMessageHeaders']);
    // The headers are an extra for sorting out newsletters: without them the list is still worth having.
    if (answer.isError) answer = await ask(base);
    if (answer.isError) return { ok: false, problem: 'protocol' };
    const body = Graph.safeParse(safeJson(answer.text));
    if (!body.success) return { ok: false, problem: 'protocol' };
    const now = Date.now();
    return { ok: true, messages: body.data.value.flatMap((raw) => { const m = toMail(raw, now); return m ? [m] : []; }) };
  } catch (error) {
    return { ok: false, problem: error instanceof Failure ? error.problem : 'protocol' };
  } finally {
    clearTimeout(hard);
    child.stop();
  }
}

export function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}
