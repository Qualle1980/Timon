/**
 * The night's conversation, on the paths every conversation of the main agent takes: `spawnAgent`
 * (the General's own place), a steer or follow-up for the reminder, `killAgent` for the end. Its
 * limits hang on the mission id, which the night's record names before the launch.
 */
import {
  killAgent, missionLiveness, missionNeedsWorkdayWait, pauseRestingGeneralChats, sendToAgent, spawnAgent, steerMission,
  turnPreparing,
} from './agent.js';
import { dbApi } from './db.js';
import { seatOwner } from './jobs-briefing.js';
import { mainAgentName } from './main-agent.js';
import type { UserEventOrigin } from './user-origin.js';

export const NIGHT_CHANNEL = 'night-shift';
/** How long a start waits for the General's place when another conversation still holds it. */
const PLACE_WAIT_MS = 30 * 60_000;
const ORIGIN: UserEventOrigin = { kind: 'system', from: 'timon' };

export type NightConversation = {
  /** Resolves once it runs. `aborted` stops a launch that still waits for its place. */
  start: (input: { missionId: string; prompt: string; title: string; deadline: number; aborted: () => boolean }) => Promise<void>;
  send: (missionId: string, text: string) => Promise<void>;
  /** Whether it still works: a turn, queued work or a helper. */
  busy: (missionId: string) => boolean;
  /** Ends it and everything it runs. Safe to call twice. */
  stop: (missionId: string) => void;
  /** The last thing it answered. */
  answer: (missionId: string) => string;
  /** Why it ended by itself without doing its work, when the daemon knows. */
  trouble: (missionId: string) => 'quota' | null;
};

function textOf(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as { message?: { content?: unknown } };
    const content = parsed.message?.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.flatMap((b: { type?: unknown; text?: unknown }) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n');
  } catch {
    return '';
  }
}

export const nightConversation: NightConversation = {
  async start({ missionId, prompt, title, deadline, aborted }) {
    const agent = mainAgentName();
    if (!agent) throw new Error('no main agent is set up');
    const ownerUserId = seatOwner();
    // A resting chat still holds the General's place; a working one is left alone and waited for.
    await pauseRestingGeneralChats(ownerUserId ?? null, agent, missionId);
    await spawnAgent(agent, prompt, { channel: NIGHT_CHANNEL }, {
      missionId,
      title,
      ownerUserId,
      // Timon's words, not the person's: the fact capture must not learn from them.
      origin: ORIGIN,
      explicitResume: null,
      launchWaitMs: Math.max(0, Math.min(PLACE_WAIT_MS, deadline - Date.now())),
      beforeLaunch: () => { if (aborted()) throw new Error('the night ended before the conversation started'); },
    });
  },
  async send(missionId, text) {
    const steered = await steerMission(missionId, text, ORIGIN);
    if (steered.outcome !== 'steered') await sendToAgent(missionId, text, undefined, ORIGIN);
  },
  busy(missionId) {
    return missionLiveness(missionId) ? missionNeedsWorkdayWait(missionId) : turnPreparing(missionId);
  },
  stop(missionId) {
    const children = dbApi.listRunningMissions().filter((m) => m.parent_mission_id === missionId);
    // A person's kind of stop: never requeued or resumed, also after a restart.
    for (const id of [...children.map((m) => m.id), missionId]) {
      killAgent(id, { source: 'night shift', reason: 'user_stop' });
    }
  },
  answer(missionId) {
    const events = dbApi.listEvents(missionId);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const text = events[i]!.type === 'assistant' ? textOf(events[i]!.payload).trim() : '';
      if (text) return text;
    }
    return '';
  },
  trouble(missionId) {
    const reason = dbApi.getMission(missionId)?.interrupted_reason;
    return reason === 'rate_limit' || reason === 'exhausted' || reason === 'backend_unavailable' ? 'quota' : null;
  },
};
