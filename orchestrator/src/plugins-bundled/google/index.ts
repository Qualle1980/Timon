/**
 * Module `@timon/google`: the General's access to the person's Google Calendar and Google Docs. Off until the switch
 * `GOOGLE_ENABLED` is turned on and `GOOGLE_DIR` names the folder with the sign-in. It has no page and no timer: it
 * answers the General's tools (calendar_list, calendar_create, calendar_update, calendar_delete, gdoc_find, gdoc_read,
 * gdoc_edit) and nothing else. It makes no document, deletes none, and invites nobody.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { registerGoogleRoutes } from './routes.js';

export const manifest: ModuleManifest = {
  name: '@timon/google',
  tier: 'opt',
  inject: ['http'],
};

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  registerGoogleRoutes(ctx.http.router());
}
