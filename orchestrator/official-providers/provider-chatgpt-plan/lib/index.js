// @ts-check
/**
 * ChatGPT Plan provider plugin entry (P12 S5).
 *
 * `enabled` (default false): when off, registers nothing — no dialect, no
 * product profile, no auth routes. When on, wires the OAuth session, plain-turn
 * dialect (tool loop when the host lends tools), profile, and sign-in routes.
 */
import { OAUTH_SESSION_SPEC } from './contract.js';
import { createChatgptPlanDialect } from './dialect.js';
import { registerAuthRoutes } from './auth-routes.js';
import { CHATGPT_PLAN_PROFILE } from './profile.js';

export const name = 'provider-chatgpt-plan';

/**
 * @param {import('@timon-ai/sdk/provider').ProviderPluginContext & {
 *   fetch?: typeof fetch;
 *   router?: () => unknown;
 *   user?: () => { id: string } | undefined;
 *   storage?: { kv?: {
 *     get?(key: string): Promise<string | undefined> | string | undefined;
 *     set?(key: string, value: string): Promise<void> | void;
 *   } };
 * }} ctx
 */
export function apply(ctx) {
  // Default false: a missing setting must not light the provider up.
  if (ctx.settings.get('enabled') !== true) return;

  const session = ctx.provider.oauthSession(OAUTH_SESSION_SPEC);
  const backgroundConsent = ctx.settings.get('backgroundConsent') === true;

  ctx.backends.registerDialect('chatgpt-plan', createChatgptPlanDialect(ctx.provider.runtime, {
    fetch: typeof ctx.fetch === 'function' ? ctx.fetch : undefined,
    session,
    backgroundConsent,
    // Autonomy comes from the host (`host.unattended`): only an explicit
    // `false` (a person's chat) runs without backgroundConsent.
    kv: ctx.storage?.kv,
  }));
  ctx.provider.registerProductProfile(CHATGPT_PLAN_PROFILE);

  if (typeof ctx.router === 'function') {
    registerAuthRoutes(
      {
        router: /** @type {() => any} */ (ctx.router),
        user: typeof ctx.user === 'function' ? ctx.user : () => undefined,
      },
      session,
    );
  }
}
