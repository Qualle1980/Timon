/**
 * The variables that point the package managers an MCP server is commonly
 * launched with (`npx -y`, `pnpm dlx`, `uvx`) at one cache folder. A fenced
 * mission gets them with its agent's cache (`agentPackageCacheDir`): the
 * user's own caches sit in the home, which the fence keeps read-only, and npm
 * fails at once there (measured: `EACCES` on `~/.npm/_cacache/tmp`, even with
 * the package already cached). A leaf, so that the MCP serializers can name
 * the variables a CLI must hand on to its servers.
 *
 * A Windows worker slot gets the same names under `<slot>\cache` (plus
 * Playwright and pip): the slot account's profile on C: must not fill with
 * npm-cache / ms-playwright / pip downloads. Paths use the Windows separator
 * so the values stay correct when the daemon's tests run on Linux CI.
 */
import { join, win32 } from 'node:path';

export function packageCacheEnv(dir: string): Record<string, string> {
  return {
    // npm and npx (`_cacache`, and `_npx` where npx installs what it runs).
    npm_config_cache: join(dir, 'npm'),
    // pnpm reads its settings from `npm_config_*` too: `dlx` needs both folders.
    npm_config_cache_dir: join(dir, 'pnpm', 'cache'),
    npm_config_store_dir: join(dir, 'pnpm', 'store'),
    // uv and uvx: downloads and the throwaway environments of `uvx`.
    UV_CACHE_DIR: join(dir, 'uv'),
  };
}

/** The names `packageCacheEnv` sets, for a CLI whose MCP servers inherit nothing it is not told to pass. */
export const PACKAGE_CACHE_ENV_NAMES: readonly string[] = Object.freeze(Object.keys(packageCacheEnv('')));

/**
 * Cache folders a Windows worker-slot child must use: under the slot root's
 * `cache\`, never under `C:\Users\timon-*\AppData\Local`. The slot's `cache`
 * folder is already provisioned with the slot account as owner.
 */
export function slotPackageCacheEnv(slotRoot: string): Record<string, string> {
  const root = slotRoot.replace(/[/\\]+$/, '');
  const cache = win32.join(root, 'cache');
  return {
    npm_config_cache: win32.join(cache, 'npm'),
    npm_config_cache_dir: win32.join(cache, 'pnpm', 'cache'),
    npm_config_store_dir: win32.join(cache, 'pnpm', 'store'),
    UV_CACHE_DIR: win32.join(cache, 'uv'),
    PLAYWRIGHT_BROWSERS_PATH: win32.join(cache, 'ms-playwright'),
    PIP_CACHE_DIR: win32.join(cache, 'pip'),
  };
}

/** The folder of a slot's `cache` that its missions share what their CLIs download again (`provider-cache`). */
export const SLOT_PROVIDER_CACHE_DIR = 'provider-cache';

/**
 * The names of the folders Timon itself fills inside a slot's `cache` (read from `slotPackageCacheEnv`, so a
 * new cache variable is covered at once, plus the shared provider cache). The General's `path_delete` never
 * offers them: a running tool still uses them.
 */
export function slotCacheRuntimeNames(): string[] {
  const root = 'slot';
  const cache = win32.join(root, 'cache');
  const names = new Set<string>([SLOT_PROVIDER_CACHE_DIR]);
  for (const value of Object.values(slotPackageCacheEnv(root))) {
    const first = win32.relative(cache, value).split('\\')[0];
    if (first && first !== '..') names.add(first);
  }
  return [...names];
}
