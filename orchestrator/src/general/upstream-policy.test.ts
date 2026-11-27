/**
 * §9 Nr. 5i — upstream destination classification (Kap. 4 fetch rules).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDestination,
  isBlockedAddress,
  UPSTREAM_LIMITS,
  DEFAULT_UPSTREAM_HOSTS,
} from './upstream-policy.js';

const HOSTS = DEFAULT_UPSTREAM_HOSTS;
const PUBLIC = ['140.82.112.3'];

test('http: -> rejected', () => {
  // Catches: plaintext http being fetched.
  assert.equal(checkDestination('http://github.com/a', PUBLIC, HOSTS).ok, false);
});

test('host outside the allowlist -> rejected', () => {
  // Catches: arbitrary hosts being fetched.
  assert.equal(checkDestination('https://evil.example/a', PUBLIC, HOSTS).ok, false);
});

test('suffix look-alike host -> rejected', () => {
  // Catches: endsWith-style host matching (evilgithub.com, github.com.evil.example).
  assert.equal(checkDestination('https://evilgithub.com/a', PUBLIC, HOSTS).ok, false);
  assert.equal(checkDestination('https://github.com.evil.example/a', PUBLIC, HOSTS).ok, false);
});

for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '100.100.1.1', '::1', 'fc00::1']) {
  test(`resolved ${ip} -> rejected`, () => {
    // Catches: loopback/private/metadata/Tailscale/ULA addresses being connected to.
    assert.equal(checkDestination('https://github.com/a', [ip], HOSTS).ok, false);
  });
}

test('public IP + allowed host -> ok', () => {
  // Catches: the policy rejecting legitimate destinations.
  const r = checkDestination('https://api.github.com/search/repositories?q=x', PUBLIC, HOSTS);
  assert.deepEqual(r, { ok: true, host: 'api.github.com', ips: PUBLIC });
});

test('redirect hop with private IP -> rejected', () => {
  // Catches: only the first hop being checked (each hop uses the same rules).
  assert.equal(checkDestination('https://github.com/a', PUBLIC, HOSTS).ok, true);
  assert.equal(checkDestination('https://raw.githubusercontent.com/x', ['192.168.1.5'], HOSTS).ok, false);
});

test('one private IP among several -> rejected', () => {
  // Catches: checking only the first resolved IP.
  assert.equal(checkDestination('https://github.com/a', ['140.82.112.3', '10.0.0.7'], HOSTS).ok, false);
});

test('no resolved IP -> rejected', () => {
  // Catches: an empty resolution passing as "nothing blocked".
  assert.equal(checkDestination('https://github.com/a', [], HOSTS).ok, false);
});

test('host compare is case-insensitive and ignores a trailing dot', () => {
  // Catches: case or FQDN trailing dot defeating the allowlist (both directions).
  assert.equal(checkDestination('https://GitHub.COM/a', PUBLIC, HOSTS).ok, true);
  assert.equal(checkDestination('https://github.com./a', PUBLIC, HOSTS).ok, true);
  assert.equal(checkDestination('https://github.com/a', PUBLIC, ['GITHUB.com.']).ok, true);
});

test('userinfo does not fool the host check', () => {
  // Catches: "allowed@evil" read as the allowed host.
  assert.equal(checkDestination('https://github.com@evil.example/a', PUBLIC, HOSTS).ok, false);
});

test('credentials in the URL -> rejected even for an allowed host', () => {
  // Catches: requests carrying credentials (fetch rule: no cookies/credentials).
  assert.equal(checkDestination('https://user:pw@github.com/a', PUBLIC, HOSTS).ok, false);
  assert.equal(checkDestination('https://user@github.com/a', PUBLIC, HOSTS).ok, false);
});

test('unparseable URL -> rejected', () => {
  // Catches: a URL parse error throwing instead of classifying.
  assert.equal(checkDestination('not a url', PUBLIC, HOSTS).ok, false);
});

test('rejection reason is blocked_destination', () => {
  // Catches: refusals without the evidence label Kap. 4 names.
  const r = checkDestination('http://github.com', PUBLIC, HOSTS);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, 'blocked_destination');
});

test('IPv4-mapped IPv6 of a private address is blocked', () => {
  // Catches: ::ffff:10.0.0.1 bypassing the IPv4 private ranges.
  assert.equal(isBlockedAddress('::ffff:10.0.0.1'), true);
  assert.equal(isBlockedAddress('::ffff:a00:1'), true);
  assert.equal(isBlockedAddress('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedAddress('::ffff:140.82.112.3'), false);
});

test('range boundaries', () => {
  // Catches: wrong prefix lengths on 172.16/12 and 100.64/10.
  assert.equal(isBlockedAddress('172.15.255.255'), false);
  assert.equal(isBlockedAddress('172.16.0.1'), true);
  assert.equal(isBlockedAddress('172.31.255.255'), true);
  assert.equal(isBlockedAddress('172.32.0.1'), false);
  assert.equal(isBlockedAddress('100.63.255.255'), false);
  assert.equal(isBlockedAddress('100.64.0.1'), true);
  assert.equal(isBlockedAddress('100.127.255.255'), true);
  assert.equal(isBlockedAddress('100.128.0.1'), false);
  assert.equal(isBlockedAddress('192.168.0.1'), true);
  assert.equal(isBlockedAddress('169.254.1.1'), true);
});

test('unspecified, multicast and link-local v6 are blocked; public is not', () => {
  // Catches: missing unspecified/multicast/fe80::/10/fd00 checks.
  for (const ip of ['0.0.0.0', '::', '224.0.0.1', '239.1.1.1', 'ff02::1', 'fe80::1', 'febf::1', 'fd12:3456::1', 'fe80::1%eth0']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '2606:4700::1111']) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test('non-IP input is blocked', () => {
  // Catches: hostnames or garbage passing as safe addresses.
  assert.equal(isBlockedAddress('github.com'), true);
  assert.equal(isBlockedAddress(''), true);
});

test('UPSTREAM_LIMITS match Kap. 4', () => {
  // Catches: drifting fetch limits.
  assert.equal(UPSTREAM_LIMITS.maxRedirects, 3);
  assert.equal(UPSTREAM_LIMITS.timeoutMs, 10_000);
  assert.equal(UPSTREAM_LIMITS.maxBytes, 1024 * 1024);
  assert.deepEqual([...UPSTREAM_LIMITS.contentTypes], ['text/*', 'application/json']);
});

test('special-purpose ranges blocked like chat-media-fetch (site-local, Teredo, 6to4, docs, benchmark, ...)', () => {
  // Catches: upstream policy allowing a range the repo's media fetch policy blocks (fec0::/10 and others).
  for (const ip of [
    'fec0::1', 'feff::1', '2001:db8::1', '2001::1', '2001:0:ffff::1', '2002::1', '2002:a00:1::1', '100::1',
    '64:ff9b:1::1', '64:ff9b::808:808', '::808:808',
    '192.0.0.1', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.19.255.255', '198.51.100.1', '203.0.113.1',
  ]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ['2001:1::1', '2003::1', '101::1', '64:ff9b:2::1', '198.17.255.255', '198.20.0.1', '192.0.3.1', '203.0.114.1']) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});
