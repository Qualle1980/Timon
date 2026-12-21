/**
 * The Google client: plain `fetch`, three fixed hosts, a time limit, a size limit and no redirects. The access token is
 * kept in memory only; it is renewed when it is about to expire and once after a 401. A read is repeated at most once
 * after a 429, a 5xx or a network error. A write is NEVER repeated by this code when it is unclear whether it arrived:
 * that is reported as `google_unknown_outcome`.
 */
import type { z } from 'zod';
import { CredentialsError, loadCredentials, type GoogleCredentials } from './config.js';
import { GoogleError } from './errors.js';

export const GOOGLE_HOSTS = ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com'] as const;
export type GoogleHost = (typeof GOOGLE_HOSTS)[number];

export type GoogleDeps = {
  fetch: typeof fetch;
  credentials: () => GoogleCredentials;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
  /** Largest answer taken in, in bytes. */
  maxBytes: number;
};

export const defaultGoogleDeps: GoogleDeps = {
  fetch: (input, init) => fetch(input, init),
  credentials: () => loadCredentials(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs: 20_000,
  maxBytes: 8 * 1024 * 1024,
};

export type RequestOptions = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  host: GoogleHost;
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** A write is never repeated when unclear whether it arrived. */
  write?: boolean;
  maxBytes?: number;
};

const REFRESH_MARGIN_MS = 60_000;
const RETRY_PAUSE_MS = 400;

/** The answer read within a size limit. */
async function readLimited(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => undefined); throw new GoogleError('google_too_large', 'the answer from Google is larger than the limit'); }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => undefined); throw new GoogleError('google_too_large', 'the answer from Google is larger than the limit'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The status word Google puts in an error body, or null. Never its message: that can quote content. */
function googleStatusWord(bytes: Uint8Array): string | null {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as { error?: { status?: unknown; errors?: Array<{ reason?: unknown }> } };
    const word = parsed.error?.status ?? parsed.error?.errors?.[0]?.reason;
    return typeof word === 'string' ? word.slice(0, 60).replace(/[^A-Za-z0-9_ -]/g, '') : null;
  } catch { return null; }
}

export type GoogleClient = {
  /** JSON in, JSON out, checked with the schema. */
  json<S extends z.ZodTypeAny>(options: RequestOptions, schema: S): Promise<z.infer<S>>;
  /** Raw bytes (a document exported as a file). */
  bytes(options: RequestOptions): Promise<Uint8Array>;
};

export function createGoogleClient(deps: GoogleDeps = defaultGoogleDeps): GoogleClient {
  let token: { value: string; expires: number } | null = null;
  let renewing: Promise<string> | null = null;

  async function renew(): Promise<string> {
    let credentials: GoogleCredentials;
    try { credentials = deps.credentials(); } catch (error) {
      throw new GoogleError('google_not_configured', error instanceof CredentialsError && error.reason === 'no_dir'
        ? 'no folder with the Google sign-in is set (GOOGLE_DIR)' : 'the Google sign-in files in GOOGLE_DIR cannot be read');
    }
    let res: Response;
    try {
      res = await deps.fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(deps.timeoutMs),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: credentials.clientId, client_secret: credentials.clientSecret, refresh_token: credentials.refreshToken, grant_type: 'refresh_token' }),
      });
    } catch { throw new GoogleError('google_unavailable', 'Google could not be reached to renew the sign-in'); }
    const bytes = await readLimited(res, 64 * 1024);
    let parsed: { access_token?: unknown; expires_in?: unknown; error?: unknown } = {};
    try { parsed = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { /* handled below */ }
    if (res.ok && typeof parsed.access_token === 'string' && parsed.access_token) {
      const seconds = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3000;
      token = { value: parsed.access_token, expires: deps.now() + seconds * 1000 };
      return token.value;
    }
    if (parsed.error === 'invalid_grant') throw new GoogleError('google_relogin', 'Google no longer accepts the saved sign-in (invalid_grant): the person has to sign in to Google again');
    if (res.status >= 500 || res.status === 429) throw new GoogleError('google_unavailable', 'Google could not renew the sign-in right now');
    throw new GoogleError('google_denied', 'Google refused to renew the sign-in');
  }

  async function accessToken(): Promise<string> {
    if (token && token.expires - REFRESH_MARGIN_MS > deps.now()) return token.value;
    renewing ??= renew().finally(() => { renewing = null; });
    return renewing;
  }

  function urlOf(options: RequestOptions): string {
    if (!GOOGLE_HOSTS.includes(options.host)) throw new GoogleError('google_bad_request', 'host not allowed');
    if (!options.path.startsWith('/') || options.path.includes('..') || options.path.includes('//')) throw new GoogleError('google_bad_request', 'path not allowed');
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) query.set(key, value);
    const text = query.toString();
    return `https://${options.host}${options.path}${text ? `?${text}` : ''}`;
  }

  /** One attempt. A network error or a time-out is thrown as a plain `Error` so the caller can decide. */
  async function attempt(options: RequestOptions, url: string, bearer: string): Promise<{ res: Response; bytes: Uint8Array }> {
    const res = await deps.fetch(url, {
      method: options.method, redirect: 'manual', signal: AbortSignal.timeout(deps.timeoutMs),
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json', ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}), ...options.headers },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => undefined); throw new GoogleError('google_invalid_response', 'Google answered with a redirect, which is not followed'); }
    // An error body is small; a good one may be as large as the caller allows.
    const bytes = await readLimited(res, res.ok ? (options.maxBytes ?? deps.maxBytes) : 64 * 1024);
    return { res, bytes };
  }

  async function run(options: RequestOptions): Promise<Uint8Array> {
    const url = urlOf(options);
    const write = options.write === true;
    let renewedAfter401 = false;
    let repeated = false;
    for (;;) {
      const bearer = await accessToken();
      let outcome: { res: Response; bytes: Uint8Array };
      try { outcome = await attempt(options, url, bearer); } catch (error) {
        if (error instanceof GoogleError) throw error;
        if (write) throw new GoogleError('google_unknown_outcome', 'the request was sent but no clear answer came back: it is not known whether Google carried it out. Look at the current state before trying again.');
        if (!repeated) { repeated = true; await deps.sleep(RETRY_PAUSE_MS); continue; }
        throw new GoogleError('google_unavailable', 'Google could not be reached');
      }
      const { res, bytes } = outcome;
      if (res.ok) return bytes;
      if (res.status === 401) {
        // Nothing was done with a request that came back 401, so repeating it once is safe also for a write.
        if (!renewedAfter401) { renewedAfter401 = true; token = null; continue; }
        throw new GoogleError('google_denied', 'Google does not accept the sign-in', 401);
      }
      const word = googleStatusWord(bytes);
      const suffix = word ? ` (${word})` : '';
      if (res.status === 429) {
        if (!write && !repeated) { repeated = true; await deps.sleep(RETRY_PAUSE_MS); continue; }
        throw new GoogleError('google_rate_limited', `Google asks to slow down${write ? '; nothing was changed' : ''}`, 429);
      }
      if (res.status >= 500) {
        if (write) throw new GoogleError('google_unknown_outcome', `Google answered with an error (${res.status}) while writing: it is not known whether the change was carried out. Look at the current state before trying again.`, res.status);
        if (!repeated) { repeated = true; await deps.sleep(RETRY_PAUSE_MS); continue; }
        throw new GoogleError('google_unavailable', `Google is not available right now (${res.status})`, res.status);
      }
      if (res.status === 404 || res.status === 410) throw new GoogleError('google_not_found', `Google does not know that item${suffix}`, res.status);
      if (res.status === 409 || res.status === 412) throw new GoogleError('google_conflict', `the item was changed meanwhile${suffix}`, res.status);
      if (res.status === 403) throw new GoogleError('google_denied', `Google refused the request${suffix}`, 403);
      // 400 FAILED_PRECONDITION is how the Docs service says that the required revision is not the current one.
      if (res.status === 400 && word === 'FAILED_PRECONDITION') throw new GoogleError('google_conflict', 'the document was changed meanwhile (FAILED_PRECONDITION)', 400);
      throw new GoogleError('google_bad_request', `Google did not accept the request (${res.status})${suffix}`, res.status);
    }
  }

  return {
    async json(options, schema) {
      const bytes = await run(options);
      if (bytes.byteLength === 0) {
        const empty = schema.safeParse({});
        if (empty.success) return empty.data;
        throw new GoogleError('google_invalid_response', 'Google sent an empty answer');
      }
      let value: unknown;
      try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { throw new GoogleError('google_invalid_response', 'Google sent an answer that is not JSON'); }
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new GoogleError('google_invalid_response', 'Google sent an answer of an unexpected shape');
      return parsed.data;
    },
    bytes: run,
  };
}
