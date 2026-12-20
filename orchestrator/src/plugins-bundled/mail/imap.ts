/**
 * Reading one IMAP mailbox through `bin/mail-imap.py` (standard library only; the mailbox is only examined, never
 * changed). The password goes in on stdin as JSON and nowhere else. Python missing, a refused login or an unreachable
 * server are answers, not exceptions.
 */
import { resolve } from 'node:path';
import { z } from 'zod';
import { minimalEnv, startChild } from './child.js';
import { snippetOf, cleanLine } from './clean.js';
import { FetchedMailSchema, type FetchResult } from './types.js';

export const IMAP_PROGRAM = resolve(import.meta.dirname, '..', '..', '..', 'bin', 'mail-imap.py');
/** Tried in order when no program is set; `py` is the Windows launcher. */
const PYTHON_CANDIDATES = ['python3', 'python', 'py'] as const;
const OUT_CAP = 2 * 1024 * 1024;

export type ImapRequest = { host: string; port: number; user: string; password: string; days: number; limit: number; timeout?: number; tls?: boolean };

const Answer = z.union([
  z.object({ ok: z.literal(true), messages: z.array(z.unknown()) }),
  z.object({ ok: z.literal(false), code: z.string() }),
]);

const PROBLEM_OF_CODE: Readonly<Record<string, Extract<FetchResult, { ok: false }>['problem']>> = {
  login_refused: 'login_refused', connect_failed: 'connect_failed', timeout: 'timeout', protocol: 'protocol', bad_input: 'not_set_up',
};

type Attempt = { kind: 'answer'; result: FetchResult } | { kind: 'no_program' };

function attempt(python: string, request: ImapRequest, limitMs: number, program: string): Promise<Attempt> {
  return new Promise((done) => {
    const child = startChild(python, ['-I', program], { env: minimalEnv({ PYTHONUTF8: '1' }) });
    let out = '';
    let outFull = false;
    let settled = false;
    const finish = (value: Attempt): void => { if (settled) return; settled = true; clearTimeout(timer); child.stop(); done(value); };
    const timer = setTimeout(() => finish({ kind: 'answer', result: { ok: false, problem: 'timeout' } }), limitMs);
    timer.unref();
    child.proc.stdout.on('data', (chunk: Buffer) => { if (out.length < OUT_CAP) out += chunk.toString('utf8'); else outFull = true; });
    child.proc.on('error', () => finish({ kind: 'no_program' }));
    child.proc.on('close', () => {
      let parsed: z.infer<typeof Answer> | null = null;
      try {
        const line = out.trim().split('\n').filter(Boolean).at(-1);
        const checked = !outFull && line ? Answer.safeParse(JSON.parse(line)) : null;
        parsed = checked?.success ? checked.data : null;
      } catch { parsed = null; }
      // No answer at all: the stub of the Microsoft Store or a broken program. The next candidate may work.
      if (!parsed) { finish({ kind: 'no_program' }); return; }
      if (!parsed.ok) { finish({ kind: 'answer', result: { ok: false, problem: PROBLEM_OF_CODE[parsed.code] ?? 'protocol' } }); return; }
      const messages = parsed.messages.flatMap((raw) => {
        const one = FetchedMailSchema.safeParse(raw);
        // The reader already cleaned; the second pass keeps a changed or compromised program from storing more.
        return one.success ? [{ ...one.data, from: cleanLine(one.data.from, 200), subject: cleanLine(one.data.subject, 200), snippet: snippetOf(one.data.snippet) }] : [];
      });
      finish({ kind: 'answer', result: { ok: true, messages } });
    });
    child.proc.stdin.end(JSON.stringify(request));
  });
}

/** `python` empty = look for one. `limitMs` bounds each try. */
export async function readImap(request: ImapRequest, options: { python?: string; limitMs?: number; program?: string } = {}): Promise<FetchResult> {
  const candidates = options.python?.trim() ? [options.python.trim()] : [...PYTHON_CANDIDATES];
  for (const python of candidates) {
    const got = await attempt(python, request, options.limitMs ?? 150_000, options.program ?? IMAP_PROGRAM);
    if (got.kind === 'answer') return got.result;
  }
  return { ok: false, problem: 'python_missing' };
}
