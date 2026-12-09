/**
 * The General never changes provider on its own (LT8 2026-12-08).
 *
 * A worker or a task may fall back onto another backend when its own is dry:
 * that is what keeps a series moving. The General is different: it is the
 * person's conversation, its rules, hooks and memory are written for one CLI,
 * and a silent switch mid-plan (L8-1: Claude → Codex after a misread
 * `/context`) changes who the person is talking to. So every AUTOMATIC
 * fallback path skips the General and tells the person once instead; the
 * manual switch (the provider picker in the chat, `switchMissionBackend`
 * through its route) stays open.
 */
import { dbApi } from './db.js';
import { mainAgentName } from './main-agent.js';
import { notifyUser } from './notify.js';
import { messageDateTime } from './message-dates.js';

/** True when `agentName` holds the General's seat. */
export function isGeneralSeat(agentName: string | null | undefined): boolean {
  const general = mainAgentName();
  return !!general && !!agentName && general.toLowerCase() === agentName.toLowerCase();
}

/** Per backend, the reopening last announced: one notice per hold, not per turn. */
const announced = new Map<string, number | null>();

/**
 * True when an automatic fallback must NOT move this agent (it is the General);
 * the person is then told once per hold that the switch is theirs to make.
 */
export function generalKeepsBackend(agentName: string | null | undefined, backend: string | null | undefined): boolean {
  if (!isGeneralSeat(agentName)) return false;
  const name = backend ?? 'default backend';
  const row = backend ? dbApi.getBackendCooldown(backend) : undefined;
  const until = row?.until ?? null;
  console.warn(`[fallback] General ${agentName} stays on ${name}: automatic fallback is off for the General`);
  if (announced.has(name) && announced.get(name) === until) return true;
  announced.set(name, until);
  notifyUser(
    `General: ${name} blocked${until ? ` until ${messageDateTime(until)}` : ''}`,
    [
      `The General's provider \`${name}\` is blocked${until ? ` until ${messageDateTime(until)}` : ''}.`,
      '',
      'Timon does not switch the General to another provider on its own.',
      'Switch it by hand in the chat if you want to go on now; otherwise the General resumes when the provider reopens.',
    ].join('\n'),
    { type: 'action_required' },
  );
  return true;
}

/** Test hook: forget the notices already sent. */
export function resetGeneralFallbackNoticesForTest(): void {
  announced.clear();
}
