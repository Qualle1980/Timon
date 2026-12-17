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
import { warmVaultDisc } from '../../vault-disc.js';
import { warmVaultGraph } from '../../vault-graph.js';
import { runVaultDupeWeek } from '../../vault-dupe-week.js';
import { whenBootWorkAllowed } from '../../deferred-boot.js';
import { announceWarmup } from '../../boot-settled.js';
import { configuredVaultRoot } from '../../vault-root.js';
import { bootStallMark } from '../../boot-stall-mark.js';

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

/** After the first-view flag (or its deferral), wait this long before the vault walk. */
const VAULT_WARM_DELAY_MS = 5_000;
/** The weekly duplicate pass: first look after the search warm-up, then once an hour. */
const DUPE_WEEK_FIRST_MS = 3 * 60_000;
const DUPE_WEEK_TICK_MS = 60 * 60_000;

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
  // for a cold walk of the vault. Starts after the first-view flag (or its deferral): the walk
  // used to race the cockpit open on a USB home.
  ctx.effect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Announced now, before the port opens, so the start does not count as over before the walk began.
    const warmed = configuredVaultRoot() ? announceWarmup('vault') : () => {};
    const stopWait = whenBootWorkAllowed(() => {
      timer = setTimeout(() => {
        bootStallMark('vault:search');
        void warmVaultSearch()
          .catch((err: unknown) => console.warn('[vault] search warm-up failed:', (err as Error).message))
          .then(() => { bootStallMark('vault:graph'); return warmVaultGraph(); })
          .catch((err: unknown) => console.warn('[vault] graph warm-up failed:', (err as Error).message))
          .then(() => { bootStallMark('vault:disc'); return warmVaultDisc(); })
          .catch((err: unknown) => console.warn('[vault] disc warm-up failed:', (err as Error).message))
          .finally(() => { bootStallMark(null); warmed(); });
      }, VAULT_WARM_DELAY_MS);
      timer.unref?.();
    });
    return () => { stopWait(); if (timer) clearTimeout(timer); warmed(); closeVaultSearch(); };
  });
  // The duplicate pass runs at most once a week (its own record says which week ran); the hourly
  // look costs one small file read. It writes no note: it only opens proposals for the person.
  ctx.effect(() => {
    const look = (): void => {
      try {
        const r = runVaultDupeWeek();
        if (r.ran) console.log(`[vault-dupes] week ${r.week}: ${r.candidates} candidate pair(s), ${r.proposed} proposal(s) opened`);
      } catch (err) { console.warn('[vault-dupes] weekly pass failed:', (err as Error).message); }
    };
    const first = setTimeout(look, DUPE_WEEK_FIRST_MS);
    const timer = setInterval(look, DUPE_WEEK_TICK_MS);
    first.unref();
    timer.unref();
    return () => { clearTimeout(first); clearInterval(timer); };
  });
}
