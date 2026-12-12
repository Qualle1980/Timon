/**
 * Package-manager cache env: Landlock agent cache and Windows slot cache.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { win32 } from 'node:path';
import { packageCacheEnv, PACKAGE_CACHE_ENV_NAMES, slotPackageCacheEnv } from './package-cache-env.js';

test('packageCacheEnv names npm, pnpm and uv under the given folder', () => {
  const env = packageCacheEnv('/tmp/agent-cache');
  assert.deepEqual(Object.keys(env).sort(), [...PACKAGE_CACHE_ENV_NAMES].sort());
  assert.match(env.npm_config_cache, /npm$/);
  assert.match(env.UV_CACHE_DIR, /uv$/);
});

test('slotPackageCacheEnv points every cache under <slot>\\cache (wrong: C:\\Users\\timon-w1\\AppData)', () => {
  const env = slotPackageCacheEnv('W:\\w1');
  assert.equal(env.npm_config_cache, win32.join('W:\\w1', 'cache', 'npm'));
  assert.equal(env.npm_config_cache_dir, win32.join('W:\\w1', 'cache', 'pnpm', 'cache'));
  assert.equal(env.npm_config_store_dir, win32.join('W:\\w1', 'cache', 'pnpm', 'store'));
  assert.equal(env.UV_CACHE_DIR, win32.join('W:\\w1', 'cache', 'uv'));
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, win32.join('W:\\w1', 'cache', 'ms-playwright'));
  assert.equal(env.PIP_CACHE_DIR, win32.join('W:\\w1', 'cache', 'pip'));
  for (const value of Object.values(env)) {
    assert.equal(value.includes('AppData'), false);
    assert.equal(value.toLowerCase().includes('c:\\users'), false);
  }
});

test('slotPackageCacheEnv trims a trailing separator on the slot root', () => {
  assert.equal(slotPackageCacheEnv('W:\\wg\\').PIP_CACHE_DIR, win32.join('W:\\wg', 'cache', 'pip'));
});
