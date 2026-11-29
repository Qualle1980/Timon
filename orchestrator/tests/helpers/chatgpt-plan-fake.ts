/**
 * Mounts the official chatgpt-plan provider switched on, with a fake sign-in
 * and a fetch that refuses everything: the backend exists in the registry, and
 * no request can ever leave the test (no prompt to OpenAI, no token use).
 *
 * chatgpt-plan is off until its owner enables it, so `mountOfficialProviders`
 * alone leaves it out of the registry.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { officialContext } from './official-providers.js';

export async function mountFakeChatgptPlan(): Promise<void> {
  const { ctx, dir } = await officialContext('provider-chatgpt-plan');
  const entry = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href) as { apply(ctx: unknown): void };
  const hour = 3_600_000;
  const active = { state: 'active' as const, sub: 'u', expiresAt: Date.now() + hour, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
  const settings = ctx.settings as { get(key: string): unknown };
  entry.apply({
    ...ctx,
    settings: { ...settings, get: (key: string) => (key === 'enabled' ? true : settings.get(key)) },
    fetch: async () => { throw new Error('no network in this test'); },
    provider: {
      ...ctx.provider,
      oauthSession: () => ({
        async startLogin() { throw new Error('no login in this test'); },
        async completeCallback() { return active; },
        async getAccessToken() { return { ok: true as const, accessToken: 'fake', expiresAt: Date.now() + hour }; },
        async logout() { return { remoteConfirmed: true }; },
        async status() { return active; },
      }),
    },
  });
}
