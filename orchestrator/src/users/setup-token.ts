/**
 * One-time setup token (TODO #327). The daemon cannot tell a visitor of an
 * exposed WebUI from the operator at the keyboard: the UI proxy, Tailscale
 * Serve, a reverse proxy and a tunnel all reach it from the loopback. So when
 * a listener is exposed, the first superadmin is created only by someone who
 * can read the home — the proof of presence is this file, printed by
 * `timon setup-token`, never logged and never sent in a query string.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TIMON_HOME } from '../paths.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** True when anything but this machine may reach the daemon, directly or through the WebUI. */
export function setupListenerExposed(cfg: {
  daemon: { listen: { host: string }; behindTlsProxy: boolean };
  app: { listen: { host: string } };
}): boolean {
  return !isLoopbackHost(cfg.daemon.listen.host)
    || !isLoopbackHost(cfg.app.listen.host)
    // HTTPS terminated by a reverse proxy: the operator declared a public front.
    || cfg.daemon.behindTlsProxy;
}

/**
 * Whether the API requires an identity (`authIsRequired` in the HTTP plugin
 * delegates here): set to `required`, or as soon as anything but this machine
 * may reach the daemon. Lives here so the launch boundary reads it without
 * importing the HTTP plugin.
 */
export function apiAuthRequired(cfg: {
  daemon: { auth: 'auto' | 'required' | 'off'; listen: { host: string }; behindTlsProxy: boolean };
  app: { listen: { host: string } };
}): boolean {
  if (cfg.daemon.auth === 'required') return true;
  return cfg.daemon.listen.host !== '127.0.0.1' || setupListenerExposed(cfg);
}

/**
 * Whether the first account needs the one-time setup token (P16a §4.3). On
 * Windows always: a worker slot account on the same PC reaches the loopback
 * too, and only the maintainer's own account reads the Timon home where the token
 * lies. The desktop app reads it and hands it over, so nobody types it.
 */
export function setupTokenRequired(
  cfg: Parameters<typeof setupListenerExposed>[0],
  platform: NodeJS.Platform = process.platform,
  local: boolean = localSetupTokenOn(),
): boolean {
  return (platform === 'win32' && local) || setupListenerExposed(cfg);
}

/**
 * P16a-2: whether a caller without any identity (the open API of a first run)
 * counts as the person at the screen. Not where the setup token is required:
 * there another account on the PC (Windows) or a visitor of an exposed
 * listener reaches the same open API, so an anonymous launch is unattended
 * and the Windows `block` setting holds it back.
 */
export function anonymousCallerIsPerson(
  cfg: Parameters<typeof setupListenerExposed>[0],
  platform: NodeJS.Platform = process.platform,
): boolean {
  return !setupTokenRequired(cfg, platform);
}

/**
 * `TIMON_SETUP_TOKEN_LOCAL` (default on): the Windows rule above. Read from the
 * environment of the daemon, which no other account on the PC can set. The
 * test runner turns it off (`scripts/run-tests.mjs`): its HTTP
 * suites create the first account on the loopback; the rule has its own tests.
 */
function localSetupTokenOn(): boolean {
  const raw = process.env.TIMON_SETUP_TOKEN_LOCAL?.trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'off');
}

function tokenPath(): string {
  return join(TIMON_HOME, 'setup-token');
}

/** The current token, created on first use. Owner-only where the OS honours it. */
export function readOrCreateSetupToken(): string {
  const path = tokenPath();
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing) return existing;
  }
  const token = randomBytes(32).toString('base64url');
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort: Windows has no POSIX modes */ }
  return token;
}

/** Constant-time comparison; false when no token was ever issued. */
export function verifySetupToken(candidate: unknown): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 256) return false;
  const path = tokenPath();
  if (!existsSync(path)) return false;
  const expected = Buffer.from(readFileSync(path, 'utf8').trim());
  const given = Buffer.from(candidate.trim());
  return expected.length > 0 && expected.length === given.length && timingSafeEqual(expected, given);
}

/** Single use: dropped once the first account exists. */
export function consumeSetupToken(): void {
  try { unlinkSync(tokenPath()); } catch { /* already gone */ }
}
