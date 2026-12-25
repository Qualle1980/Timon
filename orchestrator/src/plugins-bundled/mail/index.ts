/**
 * Module `@timon/mail`: the person's mail. It looks at up to four mailboxes (Hotmail through the Microsoft
 * 365 mail server, Gmail, a contact address and a studio address over IMAP), keeps one cleaned line per message for 30 days, sorts
 * newsletters by their headers and all of it with one small model call without tools (only with the reason
 * `mail_triage` allowed), and shows the result on the page `/mail` and in the daily briefing. Every mailbox has its own
 * switch for reading and another for sending, and all are off by default. It deletes, moves and marks nothing. The only
 * thing it ever sends is an answer that the General drafted and a signed-in person sent after reading it.
 */
import type { Context } from '@deepseek-ai/cordis';
import { refreshBriefingSection } from '../../daily-briefing.js';
import type { ModuleManifest } from '../../kernel/registry.js';
import { setMailBriefingSource } from '../../mail-briefing.js';
import { markInterruptedSends } from './drafts.js';
import { defaultDeps, registerMailRoutes } from './routes.js';
import { createEngine, defaultRunDeps, startBeat } from './run.js';
import { briefingPart } from './view.js';

export const manifest: ModuleManifest = {
  name: '@timon/mail',
  tier: 'opt',
  inject: ['http', 'db'],
};

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  // The briefing is made at the start of the day, the first look ends minutes later: its part is then brought up to date.
  const refreshBriefing = (): void => {
    refreshBriefingSection('mail').catch((error: unknown) => console.warn(`[mail] briefing not updated: ${(error as Error).message}`));
  };
  const engine = createEngine(defaultRunDeps, refreshBriefing);
  registerMailRoutes(ctx.http.router(), engine, { ...defaultDeps, changed: refreshBriefing });
  // A send that was running when the daemon stopped: nobody knows whether it left, so it is never sent again.
  markInterruptedSends(Date.now());
  ctx.effect(() => {
    setMailBriefingSource(briefingPart);
    const stop = startBeat(engine);
    return () => {
      setMailBriefingSource(null);
      stop();
    };
  });
}
