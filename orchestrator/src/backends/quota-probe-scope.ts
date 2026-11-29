/**
 * The one way a backend denied for work (`TIMON_DENIED_BACKENDS`) may start
 * its CLI: inside the read-only quota probe the owner allowed for it
 * (`READ_ONLY_CLI_USAGE_PROBES` in registry.ts). The registry runs that probe
 * inside this scope; `provider-binary.ts` lets exactly the scoped backend's
 * quota command through and keeps every other start denied. A plugin cannot
 * enter the scope: only the registry imports `runReadOnlyQuotaProbe`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage<string>();

/** The quota command each scoped backend may run while denied. */
const QUOTA_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  // initialize + account/rateLimits/read only (official-providers/provider-codex/lib/usage.js).
  codex: ['app-server'],
};

export function runReadOnlyQuotaProbe<T>(backend: string, probe: () => Promise<T>): Promise<T> {
  return scope.run(backend, probe);
}

/** True when `name args` is the quota command of the backend whose read-only probe is running. */
export function isAllowedQuotaCommand(name: string, args: readonly string[]): boolean {
  const backend = scope.getStore();
  if (!backend || backend !== name.trim().toLowerCase()) return false;
  const allowed = QUOTA_COMMANDS[backend];
  return !!allowed && allowed.length === args.length && allowed.every((arg, i) => arg === args[i]);
}
