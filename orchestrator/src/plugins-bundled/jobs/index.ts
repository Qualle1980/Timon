/**
 * Module `@timon/jobs`: the person's job search. It reads free job boards once a day, filters in code, lets one
 * small model call without tools judge the rest (only with the reason `job_match` allowed), and shows the result on
 * the page `/jobs` and in the daily briefing. It applies nowhere and sends nothing.
 */
import type { Context } from '@deepseek-ai/cordis';
import { refreshBriefingSection } from '../../daily-briefing.js';
import { seatOwner, setJobsBriefingSource } from '../../jobs-briefing.js';
import type { ModuleManifest } from '../../kernel/registry.js';
import { registerJobRoutes } from './routes.js';
import { createEngine, defaultRunDeps, startBeat } from './run.js';
import { briefingPart } from './view.js';

export const manifest: ModuleManifest = {
  name: '@timon/jobs',
  tier: 'opt',
  inject: ['http', 'db'],
};

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  // The briefing is made at the start of the day, the search ends minutes later: its part is then brought up to date.
  const engine = createEngine(defaultRunDeps, (owner) => {
    if (owner !== seatOwner()) return;
    refreshBriefingSection('jobs').catch((error: unknown) => console.warn(`[jobs] briefing not updated: ${(error as Error).message}`));
  });
  registerJobRoutes(ctx.http.router(), engine);
  ctx.effect(() => {
    setJobsBriefingSource(briefingPart);
    const stop = startBeat(engine);
    return () => {
      setJobsBriefingSource(null);
      stop();
    };
  });
}
