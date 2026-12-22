/**
 * Module `@timon/gemini-live` — the Gemini Live voice layer of the chat and of
 * the General's screen.
 *
 * Gemini is only the voice: it never answers on its own. In the chat it hands
 * every request to the mission's agent through one non-blocking `delegate`
 * function and then reads that agent's written answer aloud, word for word.
 * On the General's screen it is the ear and the voice of the General.
 *
 * The daemon's share is small on purpose: it holds the API key (read from the
 * secrets vault, never sent to the browser) and trades it for a one-use
 * ephemeral token whose session setup is locked. Audio then flows browser ↔
 * Google directly over the Live WebSocket.
 *
 * Off by default (`TIMON_GEMINI_LIVE_ENABLED`): it is billed per use on an API
 * key rather than on a CLI subscription.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { registerRoutes } from './routes.js';
import { startBriefingPreload } from './briefing-preload.js';

export const manifest: ModuleManifest = {
  name: '@timon/gemini-live',
  tier: 'opt',
  inject: ['http'],
};

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  const pieces = registerRoutes(ctx.http.router());
  ctx.effect(() => startBriefingPreload({ pieces }));
}
