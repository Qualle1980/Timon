/**
 * Reading one IMAP mailbox through `bin/mail-imap.py` (standard library only; the mailbox is only examined, never
 * changed). The password goes in on stdin as JSON and nowhere else. Python missing, a refused login or an unreachable
 * server are answers, not exceptions.
 */
import { resolve } from 'node:path';
import { z } from 'zod';
import { minimalEnv, startChild } from './child.js';
import { cleanBlock, cleanLine, snippetOf } from './clean.js';
import { FetchedMailSchema, FULL_TEXT_MAX, READ_TEXT_MAX, TO_MAX, type AccountProblem, type FetchResult, type OriginalResult, type ReadProblem } from './types.js';

export const IMAP_PROGRAM = resolve(import.meta.dirname, '..', '..', '..', 'bin', 'mail-imap.py');
/** Tried in order when no program is set; `py` is the Windows launcher. */
const PYTHON_CANDIDATES = ['python3', 'python', 'py'] as const;
/** Room for the longest whole text with its escapes. */
const OUT_CAP = 8 * 1024 * 1024;

export type ImapRequest = { host: string; port: number; user: string; password: string; days: number; limit: number; timeout?: number; tls?: boolean };

const Answer = z.union([
  z.object({ ok: z.literal(true), messages: z.array(z.unknown()) }),
  z.object({ ok: z.literal(false), code: z.string() }),
]);

const PROBLEM_OF_CODE: Readonly<Record<string, AccountProblem>> = {
  login_refused: 'login_refused', connect_failed: 'connect_failed', timeout: 'timeout', protocol: 'protocol', bad_input: 'not_set_up',
};

type Attempt = { kind: 'answer'; value: unknown } | { kind: 'timeout' } | { kind: 'no_program' };

/** One run of the reader: the JSON line it answers with, or why there is none. */
function attempt(python: string, request: object, limitMs: number, program: string): Promise<Attempt> {
  return new Promise((done) => {
    const child = startChild(python, ['-I', program], { env: minimalEnv({ PYTHONUTF8: '1' }) });
    let out = '';
    let outFull = false;
    let settled = false;
    const finish = (value: Attempt): void => { if (settled) return; settled = true; clearTimeout(timer); child.stop(); done(value); };
    const timer = setTimeout(() => finish({ kind: 'timeout' }), limitMs);
    timer.unref();
    child.proc.stdout.on('data', (chunk: string) => { if (out.length < OUT_CAP) out += chunk; else outFull = true; });
    child.proc.on('error', () => finish({ kind: 'no_program' }));
    child.proc.on('close', () => {
      let value: unknown = null;
      try {
        const line = out.trim().split('\n').filter(Boolean).at(-1);
        value = !outFull && line ? JSON.parse(line) : null;
      } catch { value = null; }
      // No answer at all: the stub of the Microsoft Store or a broken program. The next candidate may work.
      finish(value === null ? { kind: 'no_program' } : { kind: 'answer', value });
    });
    child.proc.stdin.end(JSON.stringify(request));
  });
}

type RunOptions = { python?: string; limitMs?: number; program?: string };

/** `python` empty = look for one. `limitMs` bounds each try. A reader that is only ever asked to read may be tried again. */
async function runReader(request: object, options: RunOptions): Promise<Attempt> {
  const candidates = options.python?.trim() ? [options.python.trim()] : [...PYTHON_CANDIDATES];
  for (const python of candidates) {
    const got = await attempt(python, request, options.limitMs ?? 150_000, options.program ?? IMAP_PROGRAM);
    if (got.kind !== 'no_program') return got;
  }
  return { kind: 'no_program' };
}

function problemOf(code: string): ReadProblem {
  return code === 'message_gone' ? 'message_gone' : PROBLEM_OF_CODE[code] ?? 'protocol';
}

export async function readImap(request: ImapRequest, options: RunOptions = {}): Promise<FetchResult> {
  const got = await runReader(request, options);
  if (got.kind === 'no_program') return { ok: false, problem: 'python_missing' };
  if (got.kind === 'timeout') return { ok: false, problem: 'timeout' };
  const parsed = Answer.safeParse(got.value);
  if (!parsed.success) return { ok: false, problem: 'python_missing' };
  if (!parsed.data.ok) {
    const problem = problemOf(parsed.data.code);
    return { ok: false, problem: problem === 'message_gone' ? 'protocol' : problem };
  }
  const messages = parsed.data.messages.flatMap((raw) => {
    const one = FetchedMailSchema.safeParse(raw);
    // The reader already cleaned; the second pass keeps a changed or compromised program from storing more.
    return one.success ? [{ ...one.data, from: cleanLine(one.data.from, 200), subject: cleanLine(one.data.subject, 200), snippet: snippetOf(one.data.snippet) }] : [];
  });
  return { ok: true, messages };
}

const ReadAnswer = z.union([
  z.object({
    ok: z.literal(true), text: z.string(), truncated: z.boolean(),
    headers: z.object({ from: z.string(), reply_to: z.array(z.string()), message_id: z.string(), references: z.string(), subject: z.string(), to: z.array(z.string()).default([]) }),
  }),
  z.object({ ok: z.literal(false), code: z.string() }),
]);

export type ImapReadRequest = { host: string; port: number; user: string; password: string; extId: string; maxChars: number; timeout?: number; tls?: boolean };

/**
 * One message by its `validity:uid`, read on demand (EXAMINE and BODY.PEEK only): the cleaned text, never an attachment,
 * and the headers an answer needs. More than `READ_TEXT_MAX` characters asks for the whole text (the person's page). A number from before a renumbering of the mailbox is `message_gone`, not another message.
 */
export async function readImapMessage(request: ImapReadRequest, options: RunOptions = {}): Promise<OriginalResult> {
  const { extId, maxChars, ...connection } = request;
  const got = await runReader({ ...connection, mode: 'read', id: extId, max_chars: maxChars, whole: maxChars > READ_TEXT_MAX }, options);
  if (got.kind === 'no_program') return { ok: false, problem: 'python_missing' };
  if (got.kind === 'timeout') return { ok: false, problem: 'timeout' };
  const parsed = ReadAnswer.safeParse(got.value);
  if (!parsed.success) return { ok: false, problem: 'protocol' };
  if (!parsed.data.ok) return { ok: false, problem: problemOf(parsed.data.code) };
  const h = parsed.data.headers;
  return {
    ok: true,
    text: cleanBlock(parsed.data.text, Math.min(maxChars, FULL_TEXT_MAX)),
    truncated: parsed.data.truncated,
    headers: {
      from: h.from.trim() || null, replyTo: h.reply_to.map((a) => a.trim()).filter(Boolean),
      messageId: h.message_id.trim() || null, references: h.references.trim() || null, subject: cleanLine(h.subject, 200),
      to: h.to.map((a) => cleanLine(a, 254)).filter(Boolean).slice(0, TO_MAX),
    },
  };
}
