/**
 * Module `@timon/mail`: the person's mail, read only. It looks at up to three mailboxes (Hotmail through the Microsoft
 * 365 mail server, Gmail and a contact address over IMAP), keeps one cleaned line per message for 30 days, sorts
 * newsletters by their headers and all of it with one small model call without tools (only with the reason
 * `mail_triage` allowed), and shows the result on the page `/mail` and in the daily briefing. Every mailbox has its own
 * switch and all are off by default. It sends, deletes, moves and marks nothing.
 */
import type { Context } from '@deepseek-ai/cordis';
import { refreshBriefingSection } from '../../daily-briefing.js';
import type { ModuleManifest } from '../../kernel/registry.js';
import { setMailBriefingSource } from '../../mail-briefing.js';
import { registerMailRoutes } from './routes.js';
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
  const engine = createEngine(defaultRunDeps, () => {
    refreshBriefingSection('mail').catch((error: unknown) => console.warn(`[mail] briefing not updated: ${(error as Error).message}`));
  });
  registerMailRoutes(ctx.http.router(), engine);
  ctx.effect(() => {
    setMailBriefingSource(briefingPart);
    const stop = startBeat(engine);
    return () => {
      setMailBriefingSource(null);
      stop();
    };
  });
}
