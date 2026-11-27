/**
 * Pure helpers of the ChatGPT Plan browser half (status line + login poll).
 * No React / `@timon/ui` — imports `client-logic.js` only.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readManifest } from '../plugins/manifest.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN = join(ROOT, 'official-providers', 'provider-chatgpt-plan');

const {
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_POLL_MAX_MS,
  isLoginInFlight,
  settingValue,
  shouldStopLoginPoll,
  statusKind,
} = await import(pathToFileURL(join(PLUGIN, 'lib', 'client-logic.js')).href) as {
  LOGIN_POLL_INTERVAL_MS: number;
  LOGIN_POLL_MAX_MS: number;
  isLoginInFlight(state: string | null | undefined): boolean;
  settingValue(payload: unknown, key: string, fallback?: unknown): unknown;
  shouldStopLoginPoll(
    state: string | null | undefined,
    elapsedMs: number,
    options?: { requireProgress?: boolean; seenProgress?: boolean; maxMs?: number },
  ): boolean;
  statusKind(state: string | null | undefined): 'signed_out' | 'signed_in' | 'needs_login' | 'pending';
};

test('statusKind maps OAuth states to the status line', () => {
  assert.equal(statusKind('active'), 'signed_in');
  assert.equal(statusKind('needs_login'), 'needs_login');
  assert.equal(statusKind('pending'), 'pending');
  assert.equal(statusKind('exchanging'), 'pending');
  assert.equal(statusKind('revoked'), 'signed_out');
  assert.equal(statusKind(undefined), 'signed_out');
  assert.equal(statusKind(null), 'signed_out');
  assert.equal(statusKind(''), 'signed_out');
});

test('shouldStopLoginPoll: active, needs_login, or after 10 min', () => {
  assert.equal(LOGIN_POLL_INTERVAL_MS, 3_000);
  assert.equal(LOGIN_POLL_MAX_MS, 10 * 60 * 1_000);

  assert.equal(shouldStopLoginPoll('active', 0), true);
  assert.equal(shouldStopLoginPoll('needs_login', 0), true);
  assert.equal(shouldStopLoginPoll('pending', 0), false);
  assert.equal(shouldStopLoginPoll('exchanging', 0), false);
  assert.equal(shouldStopLoginPoll('revoked', 0), false);

  assert.equal(shouldStopLoginPoll('pending', LOGIN_POLL_MAX_MS), true);
  assert.equal(shouldStopLoginPoll('pending', LOGIN_POLL_MAX_MS - 1), false);
  assert.equal(shouldStopLoginPoll('exchanging', LOGIN_POLL_MAX_MS + 1), true);
});

test('shouldStopLoginPoll with requireProgress keeps waiting on bare needs_login', () => {
  assert.equal(shouldStopLoginPoll('needs_login', 1_000, { requireProgress: true, seenProgress: false }), false);
  assert.equal(shouldStopLoginPoll('needs_login', 1_000, { requireProgress: true, seenProgress: true }), true);
  assert.equal(shouldStopLoginPoll('active', 1_000, { requireProgress: true, seenProgress: false }), true);
  assert.equal(shouldStopLoginPoll('pending', LOGIN_POLL_MAX_MS, { requireProgress: true, seenProgress: false }), true);
});

test('isLoginInFlight and settingValue', () => {
  assert.equal(isLoginInFlight('pending'), true);
  assert.equal(isLoginInFlight('exchanging'), true);
  assert.equal(isLoginInFlight('active'), false);

  assert.equal(settingValue({ enabled: true }, 'enabled'), true);
  assert.equal(
    settingValue({ settings: [{ key: 'enabled', type: 'boolean', value: false, default: true }] }, 'enabled'),
    false,
  );
  assert.equal(
    settingValue({ settings: [{ key: 'enabled', type: 'boolean', default: true }] }, 'enabled'),
    true,
  );
  assert.equal(settingValue({ settings: [] }, 'enabled', false), false);
});

test('manifest declares client half for settings.provider.section', () => {
  const json = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8')) as {
    exports?: Record<string, string>;
    timon: {
      id: string;
      apiVersion: number;
      client?: { slots: string[]; external: string[]; mode: string };
    };
  };
  assert.equal(json.exports?.['./client'], './lib/client.js');
  assert.deepEqual(json.timon.client?.slots, ['settings.provider.section']);
  assert.deepEqual(json.timon.client?.external, ['react', '@timon/ui']);
  assert.equal(json.timon.client?.mode, 'esm');

  const read = readManifest(json);
  assert.equal(read.ok, true, read.ok ? '' : read.message);
});
