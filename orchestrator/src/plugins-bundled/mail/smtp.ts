/**
 * Sending one answer through `bin/mail-send.py` (standard library only, TLS with a checked certificate). The password
 * goes in on stdin as JSON and nowhere else.
 *
 * The program says how far it got (`begin`, `data`, then the result). That is what makes the outcome safe: before the
 * message is handed over, any trouble is a clear failure that may be tried again; after that point, a break, a time
 * limit or a missing answer is `unclear` and the caller never tries again by itself. A program that never said `begin`
 * did not run at all (the Microsoft Store stub), so the next Python candidate is tried; one that said `begin` is never
 * run a second time.
 */
import { resolve } from 'node:path';
import { z } from 'zod';
import { minimalEnv, startChild } from './child.js';
import type { SendFailure, SendOutcome } from './types.js';

export const SEND_PROGRAM = resolve(import.meta.dirname, '..', '..', '..', 'bin', 'mail-send.py');
const PYTHON_CANDIDATES = ['python3', 'python', 'py'] as const;

export type SmtpRequest = {
  host: string; port: number; user: string; password: string; tls?: boolean; timeout?: number;
  /** The address the mail leaves from, the one recipient, the subject and the plain text. */
  fromAddr: string; to: string; subject: string; text: string;
  inReplyTo: string | null; references: string | null;
};

const Line = z.union([
  z.object({ event: z.enum(['begin', 'data']) }),
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), code: z.string() }),
]);

const FAILURE_OF_CODE: Readonly<Record<string, SendFailure>> = {
  bad_input: 'bad_input', connect_failed: 'connect_failed', timeout: 'timeout', login_refused: 'login_refused',
  protocol: 'protocol', recipient_refused: 'recipient_refused', refused: 'refused',
};

/** A header value with a line break or a NUL character never reaches the program. */
const unsafe = (value: string): boolean => /[\r\n\0]/.test(value);

type Attempt = { kind: 'result'; outcome: SendOutcome } | { kind: 'no_program' };

function attempt(python: string, request: SmtpRequest, limitMs: number, program: string): Promise<Attempt> {
  return new Promise((done) => {
    const child = startChild(python, ['-I', program], { env: minimalEnv({ PYTHONUTF8: '1' }) });
    let buffer = '';
    let begun = false;
    let handed = false;
    let settled = false;
    const finish = (value: Attempt): void => { if (settled) return; settled = true; clearTimeout(timer); child.stop(); done(value); };
    const open = (): Attempt => ({ kind: 'result', outcome: handed ? { kind: 'unclear' } : { kind: 'failed', reason: 'protocol' } });
    const timer = setTimeout(() => finish(handed ? { kind: 'result', outcome: { kind: 'unclear' } } : { kind: 'result', outcome: { kind: 'failed', reason: 'timeout' } }), limitMs);
    timer.unref();
    child.proc.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 64 * 1024) { finish(open()); return; }
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const raw = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        let parsed: z.infer<typeof Line> | null = null;
        try { const checked = Line.safeParse(JSON.parse(raw)); parsed = checked.success ? checked.data : null; } catch { parsed = null; }
        if (!parsed) continue;
        if ('event' in parsed) { if (parsed.event === 'begin') begun = true; else handed = true; continue; }
        if (parsed.ok) { finish({ kind: 'result', outcome: { kind: 'sent' } }); return; }
        if (parsed.code === 'unclear') { finish({ kind: 'result', outcome: { kind: 'unclear' } }); return; }
        finish({ kind: 'result', outcome: { kind: 'failed', reason: FAILURE_OF_CODE[parsed.code] ?? 'protocol' } });
        return;
      }
    });
    child.proc.on('error', () => finish({ kind: 'no_program' }));
    // The program ended without a result: if it never began it did not run; otherwise only its progress tells what is left open.
    child.proc.on('close', () => finish(begun ? open() : { kind: 'no_program' }));
    child.proc.stdin.end(JSON.stringify({
      host: request.host, port: request.port, user: request.user, password: request.password, tls: request.tls,
      timeout: request.timeout, from_addr: request.fromAddr, to: request.to, subject: request.subject, text: request.text,
      in_reply_to: request.inReplyTo, references: request.references,
    }));
  });
}

export async function sendSmtp(request: SmtpRequest, options: { python?: string; limitMs?: number; program?: string } = {}): Promise<SendOutcome> {
  if ([request.fromAddr, request.to, request.subject, request.user, request.host].some(unsafe)) return { kind: 'failed', reason: 'bad_input' };
  const candidates = options.python?.trim() ? [options.python.trim()] : [...PYTHON_CANDIDATES];
  for (const python of candidates) {
    const got = await attempt(python, request, options.limitMs ?? 90_000, options.program ?? SEND_PROGRAM);
    if (got.kind === 'result') return got.outcome;
  }
  return { kind: 'failed', reason: 'python_missing' };
}
