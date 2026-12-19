/**
 * Daemon-side upstream research for the General (Kap. 4, Upstream row and "Abruf-Regeln").
 *
 * The daemon, not the model, searches GitHub and npm (`upstreamSearch`) and fetches a
 * source it found (`upstreamCheck`). Every request, the searches included, goes through
 * one guarded GET:
 *
 *  - https only, GET only, no cookies, no credentials, no Authorization header, fixed
 *    User-Agent `timon-general`, port 443 only;
 *  - host exactly on the allowlist (`DEFAULT_UPSTREAM_HOSTS`, overridable), checked
 *    BEFORE any DNS query, so a foreign host never even gets resolved;
 *  - every resolved IP judged by `checkDestination` (upstream-policy.ts); the socket
 *    connects only to the judged addresses (pinned lookup, no second DNS answer, same
 *    pattern as `guardedFetch` in plugins/net-guard.ts);
 *  - redirects followed by hand, at most `UPSTREAM_LIMITS.maxRedirects`, each hop judged
 *    again (host + IPs);
 *  - one deadline for the whole fetch (`UPSTREAM_LIMITS.timeoutMs`), body read stops at
 *    `UPSTREAM_LIMITS.maxBytes` (aborted while reading, not afterwards), only `text/*`
 *    and `application/json`, no content encoding.
 *
 * net-guard's `guardedFetch` is not reused directly: its address classes allow private
 * networks per connection and it decodes gzip without a size bound; the upstream rules
 * are stricter and live in general/upstream-policy.ts. Its types and its pinned-lookup
 * pattern are shared.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import { checkDestination, DEFAULT_UPSTREAM_HOSTS, UPSTREAM_LIMITS } from './general/upstream-policy.js';
import type { AddressLookup, ResolvedAddress } from './plugins/net-guard.js';

export const UPSTREAM_USER_AGENT = 'timon-general';

/** One request handed to the transport: the addresses are already judged. */
export type UpstreamTransportRequest = {
  readonly url: URL;
  readonly addresses: readonly ResolvedAddress[];
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
};
export type UpstreamTransportResponse = {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Readable;
};
export type UpstreamTransport = (request: UpstreamTransportRequest) => Promise<UpstreamTransportResponse>;

export type UpstreamDeps = {
  /** DNS lookup (default: system resolver, all answers). */
  readonly lookup?: AddressLookup;
  /** Sends one GET to the pinned addresses (default: `httpsTransport()`). */
  readonly transport?: UpstreamTransport;
  /** Host allowlist (default: `DEFAULT_UPSTREAM_HOSTS`). */
  readonly allowHosts?: readonly string[];
  /** Whole-fetch deadline; tests shorten it (default: `UPSTREAM_LIMITS.timeoutMs`). */
  readonly timeoutMs?: number;
  /** Largest body read (default: `UPSTREAM_LIMITS.maxBytes`). */
  readonly maxBytes?: number;
  readonly now?: () => Date;
};

/**
 * The production transport: node:https with a lookup that only returns the judged
 * addresses. `ca`/`port` exist for the local test server only.
 */
export function httpsTransport(options: { ca?: string | Buffer; port?: number } = {}): UpstreamTransport {
  return ({ url, addresses, headers, signal }) => {
    const pinned: LookupFunction = (_hostname, lookupOptions, callback) => {
      const wanted = typeof lookupOptions === 'object' && lookupOptions?.family ? lookupOptions.family : 0;
      const pool = addresses.filter((entry) => !wanted || entry.family === wanted);
      const list = pool.length ? pool : addresses;
      // Answer on a later turn, like DNS (see net-guard.ts: a synchronous answer can
      // emit the socket error before the request listens).
      setImmediate(() => {
        if (typeof lookupOptions === 'object' && lookupOptions?.all) {
          (callback as (e: null, a: readonly ResolvedAddress[]) => void)(null, list);
        } else {
          callback(null, list[0]!.address, list[0]!.family);
        }
      });
    };
    return new Promise((resolve, reject) => {
      const request = httpsRequest({
        method: 'GET',
        host: url.hostname,
        servername: url.hostname,
        port: options.port ?? 443,
        path: `${url.pathname}${url.search}`,
        headers: { ...headers },
        agent: false,
        lookup: pinned,
        signal,
        ...(options.ca ? { ca: options.ca } : {}),
      }, (response) => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response }));
      request.on('error', reject);
      request.end();
    });
  };
}

const systemLookup: AddressLookup = async (hostname) => {
  const answers = await dnsLookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
};

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

type GetOk = {
  kind: 'ok';
  finalUrl: string;
  status: number;
  contentType: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
};
type GetRefused = { kind: 'blocked_destination' | 'limit' | 'network'; detail: string };
type GetResult = GetOk | GetRefused;

class Refused extends Error {
  constructor(readonly kind: GetRefused['kind'], detail: string) {
    super(detail);
  }
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function mediaTypeAllowed(contentType: string): boolean {
  const media = contentType.split(';')[0]!.trim().toLowerCase();
  if (media === '') return false;
  return UPSTREAM_LIMITS.contentTypes.some((allowed) =>
    allowed.endsWith('/*') ? media.startsWith(allowed.slice(0, -1)) && media.length > allowed.length - 1 : media === allowed);
}

/** Judge one hop: shape and allowlist before DNS, then every resolved address. */
async function judgeHop(url: URL, allowHosts: readonly string[], lookup: AddressLookup): Promise<ResolvedAddress[]> {
  // With no addresses, checkDestination runs every shape/allowlist rule and then fails on
  // "no resolved address" — anything else is a refusal that needs no DNS query at all.
  const shape = checkDestination(url.href, [], allowHosts);
  if (shape.ok || shape.detail !== 'no resolved address') {
    throw new Refused('blocked_destination', shape.ok ? 'unexpected verdict' : shape.detail);
  }
  if (url.port !== '' && url.port !== '443') throw new Refused('blocked_destination', `port ${url.port} not allowed`);
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(url.hostname);
  } catch {
    throw new Refused('blocked_destination', `host ${url.hostname} does not resolve`);
  }
  const verdict = checkDestination(url.href, addresses.map((entry) => entry.address), allowHosts);
  if (!verdict.ok) throw new Refused('blocked_destination', verdict.detail);
  return addresses;
}

async function readCapped(body: Readable, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  const onAbort = () => body.destroy(new Refused('limit', `timeout after deadline`));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buffer.byteLength;
      if (total > maxBytes) {
        body.destroy();
        throw new Refused('limit', `response larger than ${maxBytes} bytes`);
      }
      chunks.push(buffer);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (signal.aborted) throw new Refused('limit', 'timeout after deadline');
  return Buffer.concat(chunks);
}

/** The one guarded GET every upstream request uses. */
async function guardedGet(startUrl: string, deps: UpstreamDeps): Promise<GetResult> {
  const allowHosts = deps.allowHosts ?? DEFAULT_UPSTREAM_HOSTS;
  const lookup = deps.lookup ?? systemLookup;
  const transport = deps.transport ?? httpsTransport();
  const timeoutMs = deps.timeoutMs ?? UPSTREAM_LIMITS.timeoutMs;
  const maxBytes = deps.maxBytes ?? UPSTREAM_LIMITS.maxBytes;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Refused('limit', `timeout after ${timeoutMs} ms`)), timeoutMs);
  const { signal } = controller;
  // The deadline also bounds a lookup or transport that ignores the signal.
  const deadline = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Refused('limit', `timeout after ${timeoutMs} ms`)), { once: true });
  });
  deadline.catch(() => undefined);
  const headers: Record<string, string> = {
    'user-agent': UPSTREAM_USER_AGENT,
    accept: 'application/json, text/*;q=0.9',
    'accept-encoding': 'identity',
  };
  try {
    let url: URL;
    try {
      url = new URL(startUrl);
    } catch {
      return { kind: 'blocked_destination', detail: 'unparseable url' };
    }
    for (let hop = 0; ; hop++) {
      const addresses = await Promise.race([judgeHop(url, allowHosts, lookup), deadline]);
      const response = await Promise.race([transport({ url, addresses, headers, signal }), deadline]);
      const location = headerValue(response.headers, 'location');
      if (REDIRECTS.has(response.status) && location) {
        response.body.destroy();
        if (hop >= UPSTREAM_LIMITS.maxRedirects) {
          return { kind: 'limit', detail: `more than ${UPSTREAM_LIMITS.maxRedirects} redirects` };
        }
        try {
          url = new URL(location, url);
        } catch {
          return { kind: 'blocked_destination', detail: 'unparseable redirect location' };
        }
        continue;
      }
      const contentType = headerValue(response.headers, 'content-type') ?? '';
      if (!mediaTypeAllowed(contentType)) {
        response.body.destroy();
        return { kind: 'limit', detail: `content-type ${contentType || '(none)'} not allowed` };
      }
      const encoding = (headerValue(response.headers, 'content-encoding') ?? 'identity').trim().toLowerCase();
      if (encoding !== 'identity' && encoding !== '') {
        response.body.destroy();
        return { kind: 'limit', detail: `content-encoding ${encoding} not allowed` };
      }
      const declared = Number(headerValue(response.headers, 'content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        response.body.destroy();
        return { kind: 'limit', detail: `response larger than ${maxBytes} bytes` };
      }
      const body = await Promise.race([readCapped(response.body, signal, maxBytes), deadline]);
      return { kind: 'ok', finalUrl: url.href, status: response.status, contentType, headers: response.headers, body };
    }
  } catch (error) {
    if (error instanceof Refused) return { kind: error.kind, detail: error.message };
    if (signal.aborted) return { kind: 'limit', detail: `timeout after ${timeoutMs} ms` };
    return { kind: 'network', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}

// --- upstreamCheck ---

export type UpstreamCheckOk = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  bytes: number;
  fetchedAt: string;
  /** First 2000 characters of the body as text. */
  excerpt: string;
};
/** A rule or limit was violated: nothing (more) was fetched. */
export type UpstreamCheckBlocked = { url: string; blocked: true; detail: string };
/** The rules passed but the network failed (refused, reset, TLS). */
export type UpstreamCheckFailed = { url: string; blocked: false; error: 'network_error'; detail: string };
export type UpstreamCheckResult = UpstreamCheckOk | UpstreamCheckBlocked | UpstreamCheckFailed;

export const UPSTREAM_EXCERPT_CHARS = 2000;

export async function upstreamCheck(url: string, deps: UpstreamDeps = {}): Promise<UpstreamCheckResult> {
  const now = deps.now ?? (() => new Date());
  const result = await guardedGet(url, deps);
  if (result.kind === 'ok') {
    return {
      url,
      finalUrl: result.finalUrl,
      status: result.status,
      contentType: result.contentType,
      bytes: result.body.byteLength,
      fetchedAt: now().toISOString(),
      excerpt: result.body.toString('utf8').slice(0, UPSTREAM_EXCERPT_CHARS),
    };
  }
  if (result.kind === 'network') return { url, blocked: false, error: 'network_error', detail: result.detail };
  return { url, blocked: true, detail: result.detail };
}

// --- upstreamSearch ---

export type UpstreamSource = 'github-repos' | 'github-code' | 'npm';
export type UpstreamSearchError =
  | 'unauthenticated'
  | 'rate_limited'
  | 'blocked_destination'
  | 'limit_exceeded'
  | 'network_error'
  | 'invalid_response'
  | `http_${number}`;
export type UpstreamHit = { name: string; url: string; updatedAt?: string; version?: string };
export type UpstreamSearchEntry = {
  query: string;
  source: UpstreamSource;
  count: number;
  top: UpstreamHit[];
  fetchedAt: string;
  error?: UpstreamSearchError;
};

export const UPSTREAM_SEARCH_LIMITS = { maxQueries: 5, minChars: 3, maxChars: 200, top: 5 } as const;

const SOURCES: readonly UpstreamSource[] = ['github-repos', 'github-code', 'npm'];

function searchUrl(source: UpstreamSource, query: string): string {
  const q = encodeURIComponent(query);
  switch (source) {
    case 'github-repos': return `https://api.github.com/search/repositories?q=${q}&per_page=5`;
    case 'github-code': return `https://api.github.com/search/code?q=${q}&per_page=5`;
    case 'npm': return `https://registry.npmjs.org/-/v1/search?text=${q}&size=5`;
  }
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const rec = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});

function parseHits(source: UpstreamSource, json: unknown): { count: number; top: UpstreamHit[] } | undefined {
  const root = rec(json);
  const list = source === 'npm' ? root.objects : root.items;
  const count = num(source === 'npm' ? root.total : root.total_count);
  if (!Array.isArray(list) || count === undefined) return undefined;
  const top: UpstreamHit[] = [];
  for (const raw of list.slice(0, UPSTREAM_SEARCH_LIMITS.top)) {
    const item = rec(raw);
    if (source === 'github-repos') {
      const name = str(item.full_name);
      const url = str(item.html_url);
      if (!name || !url) continue;
      const updatedAt = str(item.updated_at);
      top.push(updatedAt ? { name, url, updatedAt } : { name, url });
    } else if (source === 'github-code') {
      const repo = str(rec(item.repository).full_name);
      const path = str(item.path) ?? str(item.name);
      const url = str(item.html_url);
      if (!path || !url) continue;
      top.push({ name: repo ? `${repo}/${path}` : path, url });
    } else {
      const pkg = rec(item.package);
      const name = str(pkg.name);
      if (!name) continue;
      const url = str(rec(pkg.links).npm) ?? `https://www.npmjs.com/package/${name}`;
      const hit: UpstreamHit = { name, url };
      const version = str(pkg.version);
      const updatedAt = str(pkg.date);
      if (version) hit.version = version;
      if (updatedAt) hit.updatedAt = updatedAt;
      top.push(hit);
    }
  }
  return { count, top };
}

function classifyHttpError(source: UpstreamSource, status: number, headers: IncomingHttpHeaders): UpstreamSearchError {
  const remaining = headerValue(headers, 'x-ratelimit-remaining');
  if (status === 429 || (status === 403 && remaining === '0')) return 'rate_limited';
  if (status === 401 || (source === 'github-code' && status === 403)) return 'unauthenticated';
  return `http_${status}`;
}

async function searchOne(query: string, source: UpstreamSource, deps: UpstreamDeps, now: () => Date): Promise<UpstreamSearchEntry> {
  const result = await guardedGet(searchUrl(source, query), deps);
  const base = { query, source, count: 0, top: [] as UpstreamHit[], fetchedAt: now().toISOString() };
  if (result.kind !== 'ok') {
    const error: UpstreamSearchError = result.kind === 'blocked_destination' ? 'blocked_destination'
      : result.kind === 'limit' ? 'limit_exceeded' : 'network_error';
    return { ...base, error };
  }
  if (result.status < 200 || result.status >= 300) {
    return { ...base, error: classifyHttpError(source, result.status, result.headers) };
  }
  let json: unknown;
  try {
    json = JSON.parse(result.body.toString('utf8'));
  } catch {
    return { ...base, error: 'invalid_response' };
  }
  const hits = parseHits(source, json);
  if (!hits) return { ...base, error: 'invalid_response' };
  return { ...base, count: hits.count, top: hits.top };
}

/** Throws on an invalid query list; returns the trimmed queries otherwise. */
export function validateUpstreamQueries(queries: unknown): string[] {
  if (!Array.isArray(queries) || queries.length === 0) throw new TypeError('queries must be a non-empty array');
  if (queries.length > UPSTREAM_SEARCH_LIMITS.maxQueries) {
    throw new RangeError(`at most ${UPSTREAM_SEARCH_LIMITS.maxQueries} queries`);
  }
  return queries.map((query, index) => {
    if (typeof query !== 'string') throw new TypeError(`query ${index} is not a string`);
    const trimmed = query.trim();
    if (trimmed.length < UPSTREAM_SEARCH_LIMITS.minChars) {
      throw new RangeError(`query ${index} shorter than ${UPSTREAM_SEARCH_LIMITS.minChars} characters`);
    }
    if (trimmed.length > UPSTREAM_SEARCH_LIMITS.maxChars) {
      throw new RangeError(`query ${index} longer than ${UPSTREAM_SEARCH_LIMITS.maxChars} characters`);
    }
    return trimmed;
  });
}

/**
 * Daemon search: for every query, GitHub repositories, GitHub code and npm. A failing
 * source is recorded with `error` and never aborts the others (code search without a
 * token usually answers 401 → `unauthenticated`).
 */
export async function upstreamSearch(queries: string[], deps: UpstreamDeps = {}): Promise<UpstreamSearchEntry[]> {
  const valid = validateUpstreamQueries(queries);
  const now = deps.now ?? (() => new Date());
  const out: UpstreamSearchEntry[] = [];
  for (const query of valid) {
    out.push(...await Promise.all(SOURCES.map((source) => searchOne(query, source, deps, now))));
  }
  return out;
}

// --- upstreamReleases ---

/** `owner/repo` as GitHub spells it: nothing that could change the path or the host. */
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})\/[A-Za-z0-9._-]{1,100}$/;

export function validRepo(value: string): boolean {
  return REPO_RE.test(value) && !value.includes('..');
}

/** Release notes are foreign text: only this much of one is kept, and the whole answer is capped by `UPSTREAM_LIMITS.maxBytes`. */
export const UPSTREAM_NOTES_MAX_CHARS = 4000;

/** The byte limit for a list of releases: their notes are long, and are cut to `UPSTREAM_NOTES_MAX_CHARS` after reading. */
export const UPSTREAM_RELEASES_MAX_BYTES = 4 * 1024 * 1024;

export type UpstreamRelease = { tag: string; name: string; publishedAt: string; url: string; notes: string };
export type UpstreamReleasesOptions = {
  /** How much of one release's notes is kept (default `UPSTREAM_NOTES_MAX_CHARS`; the evening news step reads whole notes). */
  readonly notesMaxChars?: number;
};
/** The whole-fetch deadline when a caller asks for long notes: the list is several hundred kilobytes then. */
export const UPSTREAM_LONG_NOTES_TIMEOUT_MS = 30_000;
export type UpstreamReleasesResult =
  | { repo: string; releases: UpstreamRelease[] }
  | { repo: string; error: UpstreamSearchError };

/**
 * The latest published releases of one GitHub repository (drafts and pre-releases left
 * out), newest first, through the same guarded GET as the searches. No token: the
 * anonymous limit (60 requests an hour) is ample for one read per briefing.
 */
export async function upstreamReleases(repo: string, deps: UpstreamDeps = {}, options: UpstreamReleasesOptions = {}): Promise<UpstreamReleasesResult> {
  if (!validRepo(repo)) return { repo, error: 'blocked_destination' };
  const notesMax = Math.max(0, Math.floor(options.notesMaxChars ?? UPSTREAM_NOTES_MAX_CHARS));
  // Five releases with long notes are far past the general 1 MiB limit (openai/codex: about 1.7 MB), and
  // the notes are cut only after reading: the list gets a larger limit of its own, and when even that is
  // exceeded the newest release alone is asked for, so a watched repository is never unreadable for its size.
  const limited: UpstreamDeps = {
    ...deps,
    maxBytes: deps.maxBytes ?? UPSTREAM_RELEASES_MAX_BYTES,
    ...(notesMax > UPSTREAM_NOTES_MAX_CHARS ? { timeoutMs: deps.timeoutMs ?? UPSTREAM_LONG_NOTES_TIMEOUT_MS } : {}),
  };
  let result = await guardedGet(`https://api.github.com/repos/${repo}/releases?per_page=5`, limited);
  if (result.kind === 'limit' && /larger than/.test(result.detail)) {
    result = await guardedGet(`https://api.github.com/repos/${repo}/releases?per_page=1`, limited);
  }
  if (result.kind !== 'ok') {
    return { repo, error: result.kind === 'blocked_destination' ? 'blocked_destination' : result.kind === 'limit' ? 'limit_exceeded' : 'network_error' };
  }
  if (result.status < 200 || result.status >= 300) return { repo, error: classifyHttpError('github-repos', result.status, result.headers) };
  let json: unknown;
  try { json = JSON.parse(result.body.toString('utf8')); } catch { return { repo, error: 'invalid_response' }; }
  if (!Array.isArray(json)) return { repo, error: 'invalid_response' };
  const releases: UpstreamRelease[] = [];
  for (const raw of json) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    if (r.draft === true || r.prerelease === true) continue;
    if (typeof r.tag_name !== 'string' || typeof r.published_at !== 'string' || typeof r.html_url !== 'string') continue;
    releases.push({
      tag: r.tag_name.slice(0, 100),
      name: (typeof r.name === 'string' && r.name ? r.name : r.tag_name).slice(0, 200),
      publishedAt: r.published_at,
      url: r.html_url,
      notes: typeof r.body === 'string' ? r.body.slice(0, notesMax) : '',
    });
  }
  releases.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  return { repo, releases };
}

/** `owner/repo: reason, ...` for the repositories that could not be read: the status says whether it was the network, a limit or the repository. */
export function unreadableRepos(failed: ReadonlyArray<{ readonly repo: string; readonly error: UpstreamSearchError }>): string {
  return failed.map((f) => `${f.repo}: ${f.error}`).join(', ');
}
