/**
 * The browser handoff (`browser-handoffs.ts`): the General asks, the person opens, signs in and
 * says "Done", the General goes on in the same chat.
 *
 * POST /api/general/browser-handoff — auth: the General's conversation behind a mission token.
 * GET /api/native-browser/handoffs/open — auth: a signed-in person, for a chat of their own.
 * POST /api/native-browser/handoffs/:id/open and /done — auth: the signed-in owner of the chat.
 * Every token is refused on the last three: an agent must not answer its own request.
 */
import { randomUUID } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import {
  answerableBrowserHandoff, BROWSER_HANDOFF_KINDS, browserHandoffBlock, browserHandoffView, getBrowserHandoff, heldBrowserHandoff,
  holdForBrowserHandoff, insertBrowserHandoff, markCleaned, needsCleaning, releaseBrowserHandoffHold, settleBrowserHandoff,
  withdrawBrowserHandoffs, type BrowserHandoffRow,
} from '../../browser-handoffs.js';
import type { BrowserProfile } from '../../browser-profiles.js';
import { daemonMessage } from '../../daemon-message.js';
import { dbApi } from '../../db.js';
import { notePersonTurn } from '../../general-conversation.js';
import { browserErrorBody, NativeBrowserError, type callNativeBrowser } from '../../native-browser-provider.js';
import { createNotification } from '../../notifications.js';
import { canFileConversation } from '../../project-conversations.js';
import { auditRequest } from '../../users/audit-actor.js';
import { isPersonAuth, requireAuth, viewerFromRequest } from '../../users/identity.js';
import { scopedDb } from '../../users/scoped-db.js';
import { sendDaemonRecap } from '../../wake.js';
import { clearTypedSecrets, presentHandoffPage, type HandoffPageTiming } from './handoff-page.js';

type Serial = <T>(profile: string, work: () => Promise<T>) => Promise<T>;
type Call = typeof callNativeBrowser;

/** The word the General's wake-up after a handoff opens with. */
export const HANDOFF_WAKE_WORD = 'HANDOFF-DONE';

const RequestSchema = z.strictObject({
  reason: z.string().trim().min(1).max(200).refine((text) => !/\p{Cc}/u.test(text), 'one line of plain text').optional(),
  url: z.string().trim().max(16_384).optional(),
  kind: z.enum(BROWSER_HANDOFF_KINDS).default('sign_in'),
  withdraw: z.boolean().default(false),
});

/** Throws the refusal an agent reads while the person has the browser, or its own request waits. */
export function refuseAgentDuringHandoff(profileId: string, missionId: string | null | undefined): void {
  const block = browserHandoffBlock(profileId, missionId);
  if (block === 'in_use') {
    throw new NativeBrowserError(apiError('browser_handed_over', 'The person is using this browser right now (handoff). No browser command runs until they click Done. Do not retry: end your turn, or go on with work that needs no browser.'), 409);
  }
  if (block === 'waiting') {
    throw new NativeBrowserError(apiError('browser_handoff_waiting', 'Your browser_handoff card is waiting for the person, so this browser is reserved for them. End your turn: HANDOFF-DONE wakes you. If you no longer need them, call browser_handoff with withdraw: true.'), 409);
  }
}

/** Before the first agent command after a sign-in that ended without "Done": the pages are cleared first. */
export async function admitAgent(profileId: string, guard: () => void, serial: Serial, call: Call): Promise<void> {
  if (!needsCleaning(profileId)) return;
  await serial(profileId, async () => {
    guard();
    if (!needsCleaning(profileId)) return;
    await clearTypedSecrets(profileId, call);
    markCleaned(profileId);
  });
}

const httpUrl = (value: string): string | null => {
  try { const url = new URL(value); return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; }
};

/** Where a page is, whatever its query, fragment or trailing slash say. */
const placeOf = (url: URL): string => url.origin + url.pathname.replace(/\/+$/, '');

type Tab = { id: string; url: string };

/**
 * The open tab that shows the page the General named: the very address, else the only one at the same
 * place, else the only one of that site which carries it as the address to return to (a redirect to
 * the sign-in). More than one, or only another site's word for it: none, and the named page is opened.
 */
function tabShowing(tabs: readonly Tab[], named: string): Tab | undefined {
  const exact = tabs.find((t) => t.url === named);
  if (exact) return exact;
  const wanted = new URL(named);
  const pages = tabs.flatMap((tab) => { const href = httpUrl(tab.url); return href ? [{ tab, url: new URL(href) }] : []; });
  const only = (found: typeof pages): Tab | undefined => (found.length === 1 ? found[0]!.tab : undefined);
  const there = pages.filter((p) => placeOf(p.url) === placeOf(wanted));
  if (there.length > 0) return only(there);
  return only(pages.filter((p) => p.url.origin === wanted.origin && [...p.url.searchParams.values()].some((value) => {
    const back = httpUrl(value);
    return !!back && placeOf(new URL(back)) === placeOf(wanted);
  })));
}

const URL_REQUIRED = 'A sign_in card needs url, the full address of the page the person must sign in on. The tab in front is not assumed. '
  + 'Send: { "reason": "one short line", "url": "https://example.com/login", "kind": "sign_in" }. '
  + 'Only kind "confirm" may leave url out: it then takes the tab in front.';

const WAITING_REPLY = 'The card is in this conversation. This browser is reserved for the person until they answer: do not call browser tools, '
  + 'do not ask again and do not repeat the request in the chat. End your turn; HANDOFF-DONE wakes you in this chat.';

/** What a test stands in for: the page's pace and the General's wake. */
export type BrowserHandoffSeams = { timing?: HandoffPageTiming; wake?: typeof sendDaemonRecap };

export function registerBrowserHandoffRoutes(app: Router, deps: BrowserHandoffSeams & {
  missionProfile: (req: Request) => BrowserProfile; serial: Serial; call: Call;
}): void {
  const { missionProfile, serial, call, timing, wake = sendDaemonRecap } = deps;
  const handle = (operation: (req: Request) => unknown | Promise<unknown>) => async (req: Request, res: Response) => {
    if (!requireAuth(req, res)) return;
    res.setHeader('Cache-Control', 'no-store');
    try { res.json(await operation(req)); }
    catch (error) { res.status(error instanceof NativeBrowserError ? error.status : 400).json(browserErrorBody(error)); }
  };

  app.post('/api/general/browser-handoff', handle(async (req) => {
    const missionId = req.auth?.kind === 'api-token' ? req.auth.missionId : undefined;
    if (!missionId || !canFileConversation(missionId)) {
      throw new NativeBrowserError(apiError('general_only', 'only the General hands its browser to the person'), 403);
    }
    const mission = scopedDb(viewerFromRequest(req)).getMission(missionId);
    const owner = mission?.owner_user_id ? dbApi.getUserById(mission.owner_user_id) : undefined;
    if (!mission || owner?.status !== 'active') {
      throw new NativeBrowserError(apiError('browser_handoff_no_owner', 'This conversation has no owner account to hand the browser to.'), 409);
    }
    const body = RequestSchema.safeParse(req.body ?? {});
    if (!body.success || (!body.data.withdraw && !body.data.reason)) {
      throw new NativeBrowserError(apiError('browser_handoff_invalid', 'expected { "reason": "one short line", "url" (required for sign_in), "kind"?: "sign_in" | "confirm" } or { "withdraw": true }'));
    }
    const { reason, url, kind, withdraw } = body.data;
    const profile = missionProfile(req);
    const busy = () => new NativeBrowserError(apiError('browser_handed_over', 'The person is using this browser right now (handoff). Wait until they click Done.'), 409);
    if (withdraw) {
      const outcome = withdrawBrowserHandoffs(missionId);
      if (outcome === 'in_use') throw busy();
      return { status: outcome };
    }
    if (kind === 'sign_in' && !url) throw new NativeBrowserError(apiError('browser_handoff_url_required', URL_REQUIRED));
    const named = url ? httpUrl(url) : null;
    if (url && !named) throw new NativeBrowserError(apiError('browser_handoff_invalid', 'url must be an http or https address without a user name'));
    const status = await call(profile.id, { action: 'status', commandActor: 'agent' }) as { tabs?: { id: string; url: string }[]; activeTabId?: string | null };
    const tabs = status.tabs ?? [];
    const tab = named ? tabShowing(tabs, named) : tabs.find((t) => t.id === status.activeTabId);
    // The tab's own address where one was found: after a redirect that is where the person signs in.
    const target = tab ? httpUrl(tab.url) : named;
    if (!target) throw new NativeBrowserError(apiError('browser_handoff_no_page', 'Open the page the person is needed on first, or give its url.'));
    const row = insertBrowserHandoff({
      id: randomUUID(), mission_id: missionId, owner_user_id: owner.id, agent: mission.agent_name, profile_id: profile.id,
      kind, reason: reason!, url: target, tab_id: tab?.id ?? null,
    });
    if (!row) throw busy();
    auditRequest(req, 'browser.handoff.request', `browser-handoff:${row.id}`);
    createNotification({
      type: 'action_required',
      urgent: true,
      title: `${row.agent} needs you in the browser`,
      message: daemonMessage('browser_handoff', { agent: row.agent }),
      body: row.reason,
      missionId,
      anchor: row.id,
      ownerUserId: owner.id,
      expiresAt: row.expires_at,
    });
    return { id: row.id, status: 'waiting_for_person', message: WAITING_REPLY };
  }));

  /** The waiting card this person may answer. */
  const cardOf = (req: Request): BrowserHandoffRow => {
    if (!isPersonAuth(req.auth) || !req.auth.user) {
      throw new NativeBrowserError(apiError('browser_sign_in_required', 'This operation requires a signed-in user.'), 403);
    }
    const row = answerableBrowserHandoff(String(req.params.id), req.auth.user.id);
    if (row === 'missing') throw new NativeBrowserError(apiError('browser_handoff_not_found', 'This browser request does not exist.'), 404);
    if (row === 'closed') throw new NativeBrowserError(apiError('browser_handoff_closed', 'This browser request is already closed.'), 409);
    return row;
  };

  app.get('/api/native-browser/handoffs/open', handle((req) => {
    if (!isPersonAuth(req.auth) || !req.auth.user) return { handoff: null };
    const mission = typeof req.query.mission === 'string' ? scopedDb(viewerFromRequest(req)).getMission(req.query.mission) : undefined;
    const row = mission?.browser_profile_id ? heldBrowserHandoff(mission.browser_profile_id) : null;
    return { handoff: row && row.mission_id === mission!.id && row.owner_user_id === req.auth.user.id ? browserHandoffView(row) : null };
  }));

  app.post('/api/native-browser/handoffs/:id/open', handle(async (req) => {
    const row = cardOf(req);
    // The window was only closed: agents stayed out all along, so the page comes back as the person left it.
    const stillHeld = heldBrowserHandoff(row.profile_id)?.id === row.id;
    // Held before anything else: an agent command already waiting in the queue is refused at its turn.
    holdForBrowserHandoff(row);
    try {
      await serial(row.profile_id, async () => {
        if (stillHeld) await call(row.profile_id, { action: 'start', commandActor: 'human' }, { timeoutMs: 85_000 });
        else await presentHandoffPage(row, call, timing);
      });
    }
    catch (error) { releaseBrowserHandoffHold(row.id); throw error; }
    auditRequest(req, 'browser.handoff.open', `browser-handoff:${row.id}`);
    return { handoff: browserHandoffView(getBrowserHandoff(row.id)!) };
  }));

  app.post('/api/native-browser/handoffs/:id/done', handle(async (req) => {
    const row = cardOf(req);
    await serial(row.profile_id, async () => {
      if (!needsCleaning(row.profile_id)) return;
      // Still held here. When it fails, the next agent command has to clear the pages first (`admitAgent`).
      try { await clearTypedSecrets(row.profile_id, call, timing); markCleaned(row.profile_id); }
      catch (error) { console.warn(`[browser-handoff] pages not cleared yet: ${(error as Error).message}`); }
    });
    if (!settleBrowserHandoff(row, 'done')) {
      throw new NativeBrowserError(apiError('browser_handoff_closed', 'This browser request is already closed.'), 409);
    }
    auditRequest(req, 'browser.handoff.done', `browser-handoff:${row.id}`);
    // Answering here is the person's word in this chat, like a message: the General goes on in it.
    notePersonTurn(row.mission_id);
    wake(row.agent, `${HANDOFF_WAKE_WORD}: the person is done in the browser`,
      `${HANDOFF_WAKE_WORD} You asked: "${row.reason}". The person clicked Done; the page is still open in your browser and you may drive it again. `
      + 'Take a new snapshot first and check that it worked before you go on. If a sign-in is still missing, say so in one line instead of asking again at once.',
      { toMission: row.mission_id, ownerUserId: row.owner_user_id, fields: { wake_reason: 'browser_handoff' } });
    return { handoff: browserHandoffView(getBrowserHandoff(row.id)!) };
  }));
}
