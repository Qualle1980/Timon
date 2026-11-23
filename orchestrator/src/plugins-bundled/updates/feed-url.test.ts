/**
 * P18.2: feed URL off / invalid / configured, with no fallback to the built-in
 * address. The fetch is injected so "no request" is observed, not assumed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-feed-url-'));

import * as reference from '../../../../scripts/release-manifest.mjs';
import { UpdateChecker, type FetchLike } from './checker.js';
import {
  FEED_URL_OFF, NOTICES_FEED_URL_SETTING, UPDATES_FEED_URL_SETTING,
  feedUrlSettingWritable, parseFeedUrl, resolveConfiguredFeedUrl,
} from './feed-url.js';
import { RELEASES_URL, type ReleasePublicKey } from './manifest.js';
import { NoticesFeed } from './notices-checker.js';
import { NOTICES_URL } from './notices-feed.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const key = reference.releaseKeyPair(
  privateKey.export({ type: 'pkcs8', format: 'pem' }),
  publicKey.export({ type: 'spki', format: 'pem' }),
);
const keyring: ReleasePublicKey[] = [{ keyId: key.keyId, publicKey: key.publicKey }];

test('parseFeedUrl: off and empty make no contact; https without credentials is kept', () => {
  assert.equal(parseFeedUrl(FEED_URL_OFF), null);
  assert.equal(parseFeedUrl(' OFF '), null);
  assert.equal(parseFeedUrl(''), null);
  assert.equal(parseFeedUrl(RELEASES_URL), RELEASES_URL);
  assert.equal(parseFeedUrl('https://cdn.example.com/releases.json'), 'https://cdn.example.com/releases.json');
});

test('parseFeedUrl: credentials, http (non-loopback) and junk fail closed', () => {
  for (const bad of [
    'https://user:pass@timon-ai.com/.well-known/timon-releases.json',
    'http://timon-ai.com/.well-known/timon-releases.json',
    'ftp://timon-ai.com/releases.json',
    'not a url',
    'https://',
  ]) {
    assert.equal(parseFeedUrl(bad), null, bad);
    assert.equal(resolveConfiguredFeedUrl(bad), null, `resolve ${bad}`);
    assert.equal(feedUrlSettingWritable(bad), false, `writable ${bad}`);
  }
  assert.equal(feedUrlSettingWritable(FEED_URL_OFF), true);
  assert.equal(feedUrlSettingWritable(RELEASES_URL), true);
});

test('parseFeedUrl: loopback http only when allowed (tests)', () => {
  const loop = 'http://127.0.0.1:47321/releases.json';
  assert.equal(parseFeedUrl(loop), null);
  assert.equal(parseFeedUrl(loop, { allowLoopbackHttp: true }), loop);
  assert.equal(parseFeedUrl('http://evil.example/', { allowLoopbackHttp: true }), null);
});

type Recorded = { url: string };

function recordingFetch(answer: (url: string) => Response): { fetch: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push({ url });
      return answer(url);
    },
  };
}

test('UpdateChecker: off feed URL makes no request and never falls back to the built-in URL', async () => {
  const fake = recordingFetch(() => new Response('{}'));
  const checker = new UpdateChecker({
    enabled: () => true,
    channel: () => 'beta',
    installed: () => '0.1.6',
    keyring: () => keyring,
    stateFile: join(mkdtempSync(join(tmpdir(), 'timon-feed-off-')), 'state.json'),
    fetch: fake.fetch,
    getUrl: () => resolveConfiguredFeedUrl(FEED_URL_OFF),
  });
  await checker.check();
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.calls.some((c) => c.url === RELEASES_URL), false);
});

test('UpdateChecker: invalid feed URL makes no request and never falls back', async () => {
  const fake = recordingFetch(() => new Response('{}'));
  const checker = new UpdateChecker({
    enabled: () => true,
    channel: () => 'beta',
    installed: () => '0.1.6',
    keyring: () => keyring,
    stateFile: join(mkdtempSync(join(tmpdir(), 'timon-feed-bad-')), 'state.json'),
    fetch: fake.fetch,
    getUrl: () => resolveConfiguredFeedUrl('https://user:secret@evil.example/releases.json'),
  });
  await checker.check();
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.calls.some((c) => c.url === RELEASES_URL), false);
});

test('UpdateChecker: the configured URL is the one requested', async () => {
  const configured = 'https://cdn.example.test/timon-releases.json';
  const fake = recordingFetch(() => new Response('not-a-manifest', { status: 503 }));
  const checker = new UpdateChecker({
    enabled: () => true,
    channel: () => 'beta',
    installed: () => '0.1.6',
    keyring: () => keyring,
    stateFile: join(mkdtempSync(join(tmpdir(), 'timon-feed-cfg-')), 'state.json'),
    fetch: fake.fetch,
    getUrl: () => resolveConfiguredFeedUrl(configured),
  });
  await checker.check();
  assert.deepEqual(fake.calls.map((c) => c.url), [configured]);
  assert.equal(fake.calls.some((c) => c.url === RELEASES_URL), false);
});

test('NoticesFeed: off and invalid URLs make no request; a configured URL is used', async () => {
  const fake = recordingFetch(() => new Response('{}', { status: 503 }));
  const base = {
    enabled: () => true,
    channel: () => 'beta' as const,
    installed: () => '0.1.6',
    keyring: () => keyring,
    stateFile: join(mkdtempSync(join(tmpdir(), 'timon-notices-feed-')), 'n.json'),
    fetch: fake.fetch,
  };
  await new NoticesFeed({ ...base, getUrl: () => resolveConfiguredFeedUrl(FEED_URL_OFF) }).refresh();
  assert.equal(fake.calls.length, 0);
  await new NoticesFeed({
    ...base,
    getUrl: () => resolveConfiguredFeedUrl('http://timon-ai.com/notices.json'),
  }).refresh();
  assert.equal(fake.calls.length, 0);
  const configured = 'https://cdn.example.test/timon-notices.json';
  await new NoticesFeed({ ...base, getUrl: () => resolveConfiguredFeedUrl(configured) }).refresh();
  assert.deepEqual(fake.calls.map((c) => c.url), [configured]);
  assert.equal(fake.calls.some((c) => c.url === NOTICES_URL), false);
});

test('setting keys follow the existing TIMON_* naming; registry defaults match the built-in feeds', async () => {
  assert.equal(UPDATES_FEED_URL_SETTING, 'TIMON_UPDATES_FEED_URL');
  assert.equal(NOTICES_FEED_URL_SETTING, 'TIMON_NOTICES_FEED_URL');
  const { SETTINGS } = await import('../../settings.js');
  assert.equal(SETTINGS.find((s) => s.key === UPDATES_FEED_URL_SETTING)?.default, RELEASES_URL);
  assert.equal(SETTINGS.find((s) => s.key === NOTICES_FEED_URL_SETTING)?.default, NOTICES_URL);
});
