/**
 * Module `video-factory` — video factory progress.
 * Tier `opt`: side project, absent from most installations.
 *
 * Route extracted verbatim from `index.ts` (step 1.4).
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { whenBootWorkAllowed } from '../../deferred-boot.js';
import { registerRoutes } from './routes.js';
import { setStudioDotHooks } from '../../studio-hold.js';
import { MAIL_ROUND_MS, registerStudioRoutes, resumeEveryMs, sharedStudio, SONG_ROUND_MS } from './studio-routes.js';

/** After the first view: the start itself must not get slower. */
const FIRST_RESUME_DELAY_MS = 3 * 60_000;

export const manifest: ModuleManifest = {
  name: '@timon/video-factory',
  tier: 'opt',
  inject: ['http', 'db'],
};

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  // Mounted at the root: the routes already carry their public prefix,
  // moving them would break the front proxy, the CLI and the agents.
  const router = ctx.http.router();
  registerRoutes(router);
  registerStudioRoutes(router);

  // The video studio: after a start, and then at quiet intervals, open jobs go on (Kaggle kept computing while
  // the PC was off). A round without open jobs starts no process at all.
  ctx.effect(() => {
    const studio = sharedStudio();
    const round = (): void => {
      void studio.tick().catch((error: unknown) => console.warn(`[studio] resume round failed: ${(error as Error).message}`));
    };
    // The mail round: collects the replies of an open picture order (read only); without an open order it starts nothing.
    const mailRound = (): Promise<void> => studio.pollMail().then(() => undefined, (error: unknown) => console.warn(`[studio] mail round failed: ${(error as Error).message}`));
    let first: NodeJS.Timeout | null = null;
    const stopWait = whenBootWorkAllowed(() => {
      // After a start the mailbox is looked at first; only then is anything reported or moved on.
      first = setTimeout(() => { void mailRound().then(round); }, FIRST_RESUME_DELAY_MS);
      first.unref();
    });
    const timer = setInterval(round, resumeEveryMs());
    timer.unref();
    const mailTimer = setInterval(() => { void mailRound(); }, MAIL_ROUND_MS);
    mailTimer.unref();
    const songTimer = setInterval(() => { void studio.songTick().catch((error: unknown) => console.warn(`[studio] song round failed: ${(error as Error).message}`)); }, SONG_ROUND_MS);
    songTimer.unref();
    return () => {
      stopWait();
      if (first) clearTimeout(first);
      clearInterval(timer);
      clearInterval(mailTimer);
      clearInterval(songTimer);
      setStudioDotHooks(null);
      studio.dispose();
    };
  });
}
