/**
 * Module `@timon/memory` — TIMON's memory: rules injected at spawn, raw facts,
 * agent and project memories, promotion proposals, agent docs.
 * Tier `opt`: switching it off leaves a running TIMON with no memory — the
 * preamble ships without its memory block, no rule is recalled at spawn, no
 * overnight job runs. `dreams` depends on it (catalog `dependsOn`) and follows.
 *
 * Routes extracted verbatim from `index.ts` (step 1.4).
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { registerRoutes } from './routes.js';
import { backfillMemoryFromFiles } from '../../memory-migrate.js';
import { seedObjectives } from '../../global-digest.js';
import { startMemoryCapture } from '../../memory-capture.js';
import { startMemorySynthesizer } from '../../memory-synthesize.js';
import { watchDocMissionWrites } from '../../vault-agent-writes.js';
import { closeVaultSearch, warmVaultSearch } from '../../vault.js';

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Ordering token: memory is primed and its jobs armed. */
    '@timon/memory': Record<string, never>;
  }
}

export const manifest: ModuleManifest = {
  name: '@timon/memory',
  tier: 'opt',
  inject: ['http', 'db'],
};

const VAULT_WARM_DELAY_MS = 60_000;

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  // Mounted at the root: the routes already carry their public prefix,
  // moving them would break the front proxy, the CLI and the agents.
  registerRoutes(ctx.http.router());

  ctx.provide('@timon/memory', {});

  // Files → DB backfill, idempotent, BEFORE anything that reads memory.
  try { backfillMemoryFromFiles(); }
  catch (err) { console.warn('[timon] memory backfill failed:', (err as Error).message); }
  seedObjectives();

  ctx.effect(() => startMemoryCapture());
  ctx.effect(() => startMemorySynthesizer());
  // The librarian writes into the vault with its own tools: its notes must search as `agent`.
  ctx.effect(() => watchDocMissionWrites());
  // The vault index catches up in the background, so the first search of the day does not pay
  // for a cold walk of the vault. A minute after start: the folder walk itself is synchronous
  // (seconds for a large vault on a USB disk) and must not hold up the app while it opens.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      void warmVaultSearch().catch((err: unknown) => console.warn('[vault] search warm-up failed:', (err as Error).message));
    }, VAULT_WARM_DELAY_MS);
    timer.unref();
    return () => { clearTimeout(timer); closeVaultSearch(); };
  });
}
