/**
 * Where the web app listens when started through `src/server.ts`.
 *
 * Unset → loopback only. An empty or invalid value used to let Node treat the
 * host as "every interface"; that is refused here. Containers that need
 * `0.0.0.0` inside the network namespace set `HOSTNAME_BIND` explicitly.
 */
import { isIP } from 'node:net';

/** DNS hostname labels (no port, no path). */
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*$/;

export function resolveHostnameBind(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): string {
  const raw = env.HOSTNAME_BIND;
  if (raw === undefined) return '127.0.0.1';
  const host = raw.trim();
  if (!host) {
    throw new Error('HOSTNAME_BIND is empty; set a bind address (for example 127.0.0.1) or unset it for loopback');
  }
  if (isIP(host) !== 0) return host;
  // `0`, `0x0` or `127.1` look like names, and resolvers read them as addresses
  // (`0` is every interface): the last label of a name is never a number.
  const last = host.slice(host.lastIndexOf('.') + 1);
  if (HOST_RE.test(host) && !/^(?:\d+|0x[\da-f]*)$/i.test(last)) return host;
  throw new Error(`HOSTNAME_BIND is invalid (${JSON.stringify(host)}); set an IP or hostname, or unset it for loopback`);
}
