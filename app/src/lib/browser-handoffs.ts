/**
 * The browser handed to the person (`browser_handoff`), shown as a card in the conversation and as
 * a bar over the browser. Mirrors `BrowserHandoffView` (orchestrator/src/browser-handoffs.ts): the
 * app and the daemon are separate packages, no import possible.
 *
 * Opening it keeps every agent out of that browser profile; "Done" lets them back in and wakes the
 * agent in the same conversation. Closing the window does neither.
 */
import { nativeBrowserRequest } from './native-browser';

export const BROWSER_HANDOFF_EVENT = 'browser_handoff';
export const BROWSER_HANDOFF_RESOLVED_EVENT = 'browser_handoff_resolved';

const KINDS = ['sign_in', 'confirm'] as const;
const STATUSES = ['pending', 'done', 'withdrawn', 'replaced', 'expired'] as const;
export type BrowserHandoffStatus = (typeof STATUSES)[number];

export type BrowserHandoffView = {
  id: string;
  missionId: string;
  agent: string;
  kind: (typeof KINDS)[number];
  reason: string;
  /** Host of the page, never its whole address. */
  site: string;
  status: BrowserHandoffStatus;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
};

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
const num = (value: unknown): number => (typeof value === 'number' ? value : 0);

function oneOf<T extends string>(list: readonly T[], value: unknown): T | null {
  return list.find((item) => item === value) ?? null;
}

/** The payload of a `browser_handoff` event or an answer of its routes, or null when it is not one. */
export function parseBrowserHandoff(raw: unknown): BrowserHandoffView | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const id = str(p.id);
  const missionId = str(p.missionId);
  const agent = str(p.agent);
  const reason = str(p.reason);
  const kind = oneOf(KINDS, p.kind);
  const site = typeof p.site === 'string' ? p.site : '';
  if (!id || !missionId || !agent || !reason || !kind) return null;
  if ([agent, reason, site].some((text) => CONTROL_CHARS.test(text))) return null;
  return {
    id, missionId, agent, kind, reason, site,
    status: oneOf(STATUSES, p.status) ?? 'pending',
    createdAt: num(p.createdAt), expiresAt: num(p.expiresAt), resolvedAt: num(p.resolvedAt) || null,
  };
}

export type BrowserHandoffResolution = { id: string; status: Exclude<BrowserHandoffStatus, 'pending'>; resolvedAt: number | null };

export function parseBrowserHandoffResolution(raw: unknown): BrowserHandoffResolution | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const id = str(p.id);
  const status = oneOf(STATUSES, p.status);
  if (!id || !status || status === 'pending') return null;
  return { id, status, resolvedAt: num(p.resolvedAt) || null };
}

/** An outcome is final: a replayed event never sends a card back to waiting. */
export function applyBrowserHandoffResolution(handoff: BrowserHandoffView, resolution: BrowserHandoffResolution): BrowserHandoffView {
  if (handoff.id !== resolution.id || handoff.status !== 'pending') return handoff;
  return { ...handoff, status: resolution.status, resolvedAt: resolution.resolvedAt };
}

/** The card and the bar over the browser live in separate trees: whichever acted tells the other. */
const CHANGED = 'timon:browser-handoff-changed';

export function onBrowserHandoffChanged(missionId: string, listener: () => void): () => void {
  const onChanged = (event: Event) => { if ((event as CustomEvent<string>).detail === missionId) listener(); };
  window.addEventListener(CHANGED, onChanged);
  return () => window.removeEventListener(CHANGED, onChanged);
}

type HandoffRef = Pick<BrowserHandoffView, 'id' | 'missionId'>;

async function act({ id, missionId }: HandoffRef, verb: 'open' | 'done'): Promise<BrowserHandoffView | null> {
  try {
    return parseBrowserHandoff((await nativeBrowserRequest<{ handoff?: unknown }>(`handoffs/${encodeURIComponent(id)}/${verb}`, {})).handoff);
  } finally {
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: missionId }));
  }
}

/** Keeps the agents out and brings the page to the front, reloaded for a sign-in. */
export const openBrowserHandoff = (handoff: HandoffRef): Promise<BrowserHandoffView | null> => act(handoff, 'open');
/** Gives the browser back; the agent goes on in its conversation. */
export const finishBrowserHandoff = (handoff: HandoffRef): Promise<BrowserHandoffView | null> => act(handoff, 'done');

/** The handoff the person is in the middle of, for the browser window of `missionId`. */
export async function currentBrowserHandoff(missionId: string, signal?: AbortSignal): Promise<BrowserHandoffView | null> {
  return parseBrowserHandoff((await nativeBrowserRequest<{ handoff?: unknown }>(`handoffs/open?mission=${encodeURIComponent(missionId)}`, undefined, signal)).handoff);
}
