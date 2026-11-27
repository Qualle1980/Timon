/**
 * P16a §4.3: on Windows the first account needs the one-time setup token in
 * the Timon home, because a worker slot account on the same PC reaches the
 * loopback too. The desktop app runs as the person who installed Timon: it
 * asks its own daemon for the token (as the operator, with the daemon token)
 * and hands it to the onboarding, so nobody has to type it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SETUP_TOKEN_CHANNEL = 'timon:setup-token';

const DAEMON_TIMEOUT_MS = 5_000;

/**
 * The token, or null when the daemon has an account already (409) or cannot
 * be asked. Never sent anywhere but this machine's loopback.
 */
export async function readSetupToken(origin: string, home: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const url = new URL(origin);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.protocol !== 'http:' || url.username || url.password) return null;
  let daemonToken: string;
  try { daemonToken = readFileSync(join(home, 'daemon-token'), 'utf8').trim(); } catch { return null; }
  if (!daemonToken) return null;
  try {
    const res = await fetcher(new URL('/api/auth/setup-token', url), {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: `Bearer ${daemonToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(DAEMON_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = await res.json() as { token?: unknown };
    return typeof body.token === 'string' && body.token ? body.token : null;
  } catch {
    return null;
  }
}
