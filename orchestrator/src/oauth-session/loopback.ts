/**
 * P12 S2 — one-shot loopback HTTP callback on 127.0.0.1 only.
 *
 * Provider-neutral: path and timeout come from the caller / spec.
 */
import http from 'node:http';

const DEFAULT_PATH = '/auth/callback';
const DEFAULT_TIMEOUT_MS = 600_000;

const SUCCESS_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>Signed in</title></head>' +
  '<body><p>You can close this window.</p></body></html>';

export class LoopbackError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = 'LoopbackError';
    this.code = code;
  }
}

export interface StartLoopbackOptions {
  readonly path?: string;
  readonly timeoutMs?: number;
}

export interface LoopbackServer {
  readonly redirectUri: string;
  wait(): Promise<URL>;
  close(): Promise<void>;
}

type Outcome = { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly err: Error };

/**
 * Bind an ephemeral port on 127.0.0.1 (never 0.0.0.0 / ::).
 * Accepts exactly one request to `path` (second → 410, other paths → 404).
 * wait() settles on the first hit or on timeout; close() stops listening.
 */
export async function startLoopback(options: StartLoopbackOptions = {}): Promise<LoopbackServer> {
  const path = options.path ?? DEFAULT_PATH;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let outcome: Outcome | null = null;
  let hit = false;
  let resolveWait: ((url: URL) => void) | null = null;
  let rejectWait: ((err: Error) => void) | null = null;
  let waitPromise: Promise<URL> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closing: Promise<void> | null = null;

  const server = http.createServer((req, res) => {
    const host = `127.0.0.1:${addressPort(server)}`;
    const reqUrl = new URL(req.url ?? '/', `http://${host}`);

    if (reqUrl.pathname !== path) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    if (hit) {
      res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Gone');
      return;
    }

    hit = true;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // Static page only — never echo query values.
    res.end(SUCCESS_HTML);
    finishOk(reqUrl);
  });

  function clearTimer(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function finishOk(url: URL): void {
    if (outcome) return;
    outcome = { ok: true, url };
    clearTimer();
    resolveWait?.(url);
  }

  function finishErr(err: Error): void {
    if (outcome) return;
    outcome = { ok: false, err };
    clearTimer();
    rejectWait?.(err);
  }

  function closeServer(): Promise<void> {
    if (closing) return closing;
    clearTimer();
    closing = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    return closing;
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // IPv4 loopback only — never 0.0.0.0 or ::.
    server.listen(0, '127.0.0.1', () => resolve());
  });

  let port: number;
  try {
    port = addressPort(server);
  } catch (err) {
    await closeServer();
    throw err;
  }
  const redirectUri = `http://127.0.0.1:${port}${path}`;

  timer = setTimeout(() => {
    finishErr(new LoopbackError('timeout', 'loopback callback timed out'));
    void closeServer();
  }, timeoutMs);
  if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref();

  return {
    redirectUri,
    wait(): Promise<URL> {
      if (!waitPromise) {
        waitPromise = new Promise<URL>((resolve, reject) => {
          if (outcome) {
            if (outcome.ok) resolve(outcome.url);
            else reject(outcome.err);
            return;
          }
          resolveWait = resolve;
          rejectWait = reject;
        });
      }
      return waitPromise;
    },
    async close(): Promise<void> {
      if (!outcome) {
        finishErr(new LoopbackError('closed', 'loopback closed'));
      }
      await closeServer();
    },
  };
}

function addressPort(server: http.Server): number {
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new LoopbackError('bind', 'loopback has no port');
  }
  // Runtime guard: the callback must never be reachable from another host.
  if (addr.address !== '127.0.0.1') {
    throw new LoopbackError('bind', 'loopback is not bound to 127.0.0.1');
  }
  return addr.port;
}
