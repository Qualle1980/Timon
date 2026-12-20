/**
 * Tells the person when a check turns red: once, not at every look. What is red is kept in the settings table, so a
 * restart does not tell it again. A check that cannot be measured is still red: the fault did not go away.
 */
import { daemonMessage, type DaemonMessage } from '../daemon-message.js';
import { localDay } from '../daily-briefing.js';
import { dbApi } from '../db.js';
import { seatOwner } from '../jobs-briefing.js';
import { createNotification, resolveAnchor } from '../notifications.js';
import type { HealthCheck, HealthReport } from './types.js';

export const HEALTH_RED_KEY = 'health.red';
/** `day`: when it was last told; at most once a day, also for one that comes and goes. */
type RedState = Record<string, { day: string; open: boolean }>;

function readState(): RedState {
  try {
    const v = JSON.parse(dbApi.getAllSettings()[HEALTH_RED_KEY] ?? '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as RedState : {};
  } catch { return {}; }
}

const titleOf = (check: HealthCheck): { text: string; message: DaemonMessage } => (
  { text: 'Timon needs a look', message: { ...daemonMessage('health_red'), body: check.message } }
);

export function tellRed(report: HealthReport): void {
  const state = readState();
  const day = localDay(report.at);
  let changed = false;
  for (const check of report.checks) {
    const known = state[check.id];
    if (check.status === 'red') {
      if (known?.open) continue;
      if (known?.day !== day) {
        const owner = seatOwner();
        // Nobody to tell yet (the first start): told at a later look.
        if (!owner) continue;
        const { text, message } = titleOf(check);
        createNotification({ type: 'alert', title: text, body: check.text, anchor: `health:${check.id}`, ownerUserId: owner, message });
      }
      state[check.id] = { day, open: true };
      changed = true;
    } else if (known?.open && check.status !== 'unknown') {
      resolveAnchor(`health:${check.id}`, 'alert');
      state[check.id] = { ...known, open: false };
      changed = true;
    }
  }
  if (changed) dbApi.setSetting(HEALTH_RED_KEY, JSON.stringify(state));
}
