/**
 * Module `general` — one conversation per person that plans the work (P13, design Kap. 2).
 *
 * Starts the turn queue (`general-port.ts`): at boot every instance is settled from its
 * receipts, then the queue follows each `turn_complete`. Routes answer 404 while
 * `TIMON_GENERAL` is off; the queue still settles receipts so nothing hangs after a switch.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { startGeneralQueue } from '../../general-port.js';
import { registerGeneralRoutes } from './routes.js';
import { registerGeneralEvidenceRoutes } from './evidence-routes.js';
import { registerGeneralPlanRoutes } from './plan-routes.js';
import { registerBriefingRoutes } from './briefing-routes.js';
import { registerPreviewRoutes } from './preview-routes.js';
import { registerLessonRoutes } from './lessons-routes.js';
import { startDailyBriefing } from '../../daily-briefing.js';

export const manifest: ModuleManifest = {
  name: '@timon/general',
  tier: 'std',
  inject: ['http', 'db', 'settings'],
};

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  registerGeneralRoutes(ctx.http.router());
  registerGeneralEvidenceRoutes(ctx.http.router());
  registerGeneralPlanRoutes(ctx.http.router());
  registerBriefingRoutes(ctx.http.router());
  registerPreviewRoutes(ctx.http.router());
  registerLessonRoutes(ctx.http.router());
  ctx.effect(() => startGeneralQueue());
  // The daily briefing reads Timon's own state, never a model; off until `TIMON_BRIEFING`.
  ctx.effect(() => startDailyBriefing());
}
