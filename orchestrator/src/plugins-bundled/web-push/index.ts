/**
 * Module `web-push` — system notifications on the phone, through Web Push.
 * Tier `opt`: nothing requires it, and without VAPID keys it is inert anyway.
 *
 * `inject: ['notifications']`: no notification centre, no push. Push is not a
 * parallel channel, it relays `createNotification` — it would have nothing to
 * relay.
 */
import type { Context } from '@deepseek-ai/cordis';
import type { ModuleManifest } from '../../kernel/registry.js';
import { bus, type BusEvent } from '../../bus.js';
import { registerPushSink } from '../../notifications.js';
import { onQuestionEvent } from '../../question-bus.js';
import { registerRoutes } from './routes.js';
import { isPushConfigured, pushCloseTag, pushNotification, pushReply, pushTag, pushTagForAnchor } from './push.js';
import { questionPushOf, questionTag, replyPushOf } from './replies.js';

export const manifest: ModuleManifest = {
  name: '@timon/web-push',
  tier: 'opt',
  inject: ['http', 'db', 'notifications'],
};

export const name = manifest.name;
export const inject = manifest.inject;

export function apply(ctx: Context): void {
  // Mounted at the root: the routes already carry their public prefix,
  // moving them would break the front proxy and the browser subscription.
  registerRoutes(ctx.http.router());

  // The notification centre does not know about push: it knows this contract.
  // Turning this module off removes the sink, hence the fan-out — without the
  // centre changing a line.
  ctx.effect(() => registerPushSink({
    notify: (n, opts) => pushNotification(n, { permissionId: opts.permissionId }),
    closeFor: (n) => pushCloseTag(pushTag(n)),
    closeForAnchor: (anchor) => pushCloseTag(pushTagForAnchor(anchor)),
  }));

  // Answers of the chat are no notifications of the centre: they come straight from the bus.
  ctx.effect(() => {
    const onEvent = (ev: BusEvent): void => {
      if (ev.kind !== 'turn_complete' && !(ev.kind === 'event' && ev.type === 'chat_note')) return;
      if (!isPushConfigured()) return;
      try {
        const reply = replyPushOf(ev);
        if (reply) void pushReply(reply).catch((err) => console.warn('[push] reply failed:', (err as Error).message));
      } catch (err) {
        console.warn('[push] reply failed:', (err as Error).message);
      }
    };
    bus.on('event', onEvent);
    return () => { bus.off('event', onEvent); };
  });

  // A question in the chat stops the work until it is answered, on whichever device.
  ctx.effect(() => onQuestionEvent((ev) => {
    if (!isPushConfigured()) return;
    if (ev.type === 'resolved') {
      void pushCloseTag(questionTag(ev.question.id));
      return;
    }
    const question = questionPushOf(ev);
    if (question) void pushReply(question).catch((err) => console.warn('[push] question failed:', (err as Error).message));
  }));
}
