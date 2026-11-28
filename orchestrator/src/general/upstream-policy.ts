/**
 * Upstream fetch destination policy (Kap. 4 "Abruf-Regeln", §0.1 upstream-policy.ts).
 * Classification only: no DNS, no fetch. The caller resolves the host, passes every
 * resolved IP, and connects only to a checked IP. Each redirect hop is checked again.
 */

import { isIP } from 'node:net';

/** Fetch limits from Kap. 4. */
export const UPSTREAM_LIMITS = {
  maxRedirects: 3,
  timeoutMs: 10_000,
  maxBytes: 1024 * 1024,
  contentTypes: ['text/*', 'application/json'] as readonly string[],
} as const;

/** Default host allowlist (setting default, Kap. 4). */
export const DEFAULT_UPSTREAM_HOSTS: readonly string[] = [
  'api.github.com',
  'github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'registry.npmjs.org',
  'www.npmjs.com',
  'pypi.org',
  'crates.io',
  'gitlab.com',
  'codeberg.org',
];

export type DestinationVerdict =
  | { ok: true; host: string; ips: readonly string[] }
  | { ok: false; reason: 'blocked_destination'; detail: string };

function blocked(detail: string): DestinationVerdict {
  return { ok: false, reason: 'blocked_destination', detail };
}

/** Lower-case and drop a single trailing dot (FQDN form). */
function normalizeHost(host: string): string {
  const h = host.trim().toLowerCase();
  return h.endsWith('.') ? h.slice(0, -1) : h;
}

/**
 * Classify one fetch hop: https only, no credentials, host on the allowlist (exact match,
 * case-insensitive, trailing dot ignored), at least one resolved IP and none blocked.
 */
export function checkDestination(
  url: string,
  resolvedIps: readonly string[],
  allowHosts: readonly string[],
): DestinationVerdict {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return blocked('unparseable url');
  }
  if (parsed.protocol !== 'https:') return blocked(`protocol ${parsed.protocol} not allowed`);
  // WHATWG URL puts "user@" into username/password, so hostname is the real host.
  if (parsed.username !== '' || parsed.password !== '') return blocked('credentials in url');

  const host = normalizeHost(parsed.hostname);
  const allowed = new Set(allowHosts.map(normalizeHost));
  if (host === '' || !allowed.has(host)) return blocked(`host ${host} not on allowlist`);

  if (resolvedIps.length === 0) return blocked('no resolved address');
  for (const ip of resolvedIps) {
    if (isBlockedAddress(ip)) return blocked(`address ${ip} blocked`);
  }
  return { ok: true, host, ips: [...resolvedIps] };
}

// --- address classification ---

function parseV4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function isBlockedV4(o: readonly number[]): boolean {
  const [a = 0, b = 0] = o;
  if (a === 0) return true; // 0.0.0.0/8 unspecified / "this network"
  if (a === 127) return true; // loopback
  if (a === 10) return true; // private
  if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
  if (a === 192 && b === 168) return true; // private
  if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64/10
  if (a === 192 && b === 0 && (o[2] === 0 || o[2] === 2)) return true; // 192.0.0/24 IETF, 192.0.2/24 TEST-NET-1
  if (a === 192 && b === 88 && o[2] === 99) return true; // 192.88.99/24 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmarking
  if (a === 198 && b === 51 && o[2] === 100) return true; // 198.51.100/24 TEST-NET-2
  if (a === 203 && b === 0 && o[2] === 113) return true; // 203.0.113/24 TEST-NET-3
  if (a >= 224 && a <= 239) return true; // multicast
  if (a >= 240) return true; // reserved + broadcast (conservative addition)
  return false;
}

/** Expand an IPv6 literal (zone stripped) into 8 16-bit groups; embedded IPv4 allowed. */
function parseV6(ip: string): number[] | null {
  let s = ip;
  const lastColon = s.lastIndexOf(':');
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes('.')) {
    // Rewrite a dotted IPv4 tail as two hex groups, then parse as plain IPv6.
    const v4 = parseV4(maybeV4);
    if (!v4) return null;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]!);
  const rest = halves.length === 2 ? toGroups(halves[1]!) : [];
  if (!head || !rest) return null;
  const known = head.length + rest.length;
  if (halves.length === 1) {
    if (known !== 8) return null;
    return head;
  }
  if (known > 7) return null;
  return [...head, ...new Array<number>(8 - known).fill(0), ...rest];
}

function isBlockedV6(g: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  const v4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  // ::/96: unspecified, loopback and the deprecated IPv4-compatible form (all blocked, as chat-media-fetch).
  if (firstFiveZero && g5 === 0) return true;
  if (firstFiveZero && g5 === 0xffff) return isBlockedV4(v4); // IPv4-mapped ::ffff:a.b.c.d
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true; // NAT64 64:ff9b::/96
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true; // 64:ff9b:1::/48 local-use NAT64
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
  if (g0 === 0x2001 && g1 === 0) return true; // 2001::/32 Teredo
  if (g0 === 0x2001 && g1 === 0xdb8) return true; // 2001:db8::/32 documentation
  if (g0 === 0x2002) return true; // 2002::/16 6to4
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * True when the address must not be connected to (Kap. 4 list), or is not an IP at all.
 * Uses node:net isIP for recognition; ranges are checked numerically.
 */
export function isBlockedAddress(ip: string): boolean {
  const raw = ip.trim();
  const family = isIP(raw);
  if (family === 4) {
    const o = parseV4(raw);
    return o ? isBlockedV4(o) : true;
  }
  if (family === 6) {
    const noZone = raw.split('%')[0]!;
    const g = parseV6(noZone);
    return g ? isBlockedV6(g) : true;
  }
  return true;
}
