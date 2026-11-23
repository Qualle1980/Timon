/**
 * Configurable update and notice feed URLs (P18.2).
 *
 * A feed URL decides which signed software list the daemon trusts enough to
 * fetch. The clear off value is `off`: no request leaves. An invalid value
 * fails closed the same way and never falls back to the built-in URL. Only a
 * signed-in person may write these settings (see settings routes).
 */
import { RELEASES_URL } from './manifest.js';
import { NOTICES_URL } from './notices-feed.js';

export const UPDATES_FEED_URL_SETTING = 'TIMON_UPDATES_FEED_URL';
export const NOTICES_FEED_URL_SETTING = 'TIMON_NOTICES_FEED_URL';

/** Clear off value: the daemon makes no request for that feed. */
export const FEED_URL_OFF = 'off';

export const FEED_URL_SETTINGS = [UPDATES_FEED_URL_SETTING, NOTICES_FEED_URL_SETTING] as const;
export type FeedUrlSetting = (typeof FEED_URL_SETTINGS)[number];

export function isFeedUrlSetting(key: string): key is FeedUrlSetting {
  return (FEED_URL_SETTINGS as readonly string[]).includes(key);
}

export function isFeedUrlOff(raw: string): boolean {
  return raw.trim().toLowerCase() === FEED_URL_OFF;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export type ParseFeedUrlOptions = {
  /** Tests may name a loopback http capture server; production stays https-only. */
  allowLoopbackHttp?: boolean;
};

/**
 * A URL the daemon may contact for a feed, or `null` (fail closed: no contact).
 * Accepts plain https without credentials; loopback http only when allowed.
 */
export function parseFeedUrl(raw: string, options: ParseFeedUrlOptions = {}): string | null {
  const value = raw.trim();
  if (!value || isFeedUrlOff(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return url.href;
  if (
    options.allowLoopbackHttp
    && url.protocol === 'http:'
    && LOOPBACK.has(url.hostname)
  ) {
    return url.href;
  }
  return null;
}

/**
 * Whether a setting write may store `raw`. `off` is allowed; anything else must
 * parse as a contactable feed URL. `null` (restore default) is handled by the
 * caller before this runs.
 */
export function feedUrlSettingWritable(raw: string, options: ParseFeedUrlOptions = {}): boolean {
  if (isFeedUrlOff(raw)) return true;
  return parseFeedUrl(raw, options) !== null;
}

export function defaultFeedUrl(key: FeedUrlSetting): string {
  return key === UPDATES_FEED_URL_SETTING ? RELEASES_URL : NOTICES_URL;
}

/**
 * Resolve the configured feed URL for a check. `null` means no request: the
 * value is off or invalid, and the built-in URL is never substituted.
 */
export function resolveConfiguredFeedUrl(
  configured: string,
  options: ParseFeedUrlOptions = {},
): string | null {
  return parseFeedUrl(configured, options);
}
