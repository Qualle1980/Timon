/**
 * The sentence rendered in the thread when a backend CLI never started
 * (persisted `spawn_failed` event).
 *
 * A pure module, like `stream-delta.ts`: this is the ONLY thing the user will
 * read of that mission — it has no reply, no `result`, nothing else. A string
 * built in the middle of a 4000-line component is only ever checked by eye;
 * here a test locks it.
 */
import { t } from './i18n';

/** Payload of the `spawn_failed` event (orchestrator/src/agent.ts). */
export type SpawnFailedPayload = {
  backend?: unknown;
  binary?: unknown;
  cause?: unknown;
  /** The working directory refused before launch (`cwd_*` causes). */
  cwd?: unknown;
  /** A launch the launch boundary held back (`launch_refused`): why, and what to do. */
  reason?: unknown;
  next_step?: unknown;
};

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value : fallback;
}

/**
 * Text of the notice. The cause decides the repair gesture: a missing binary
 * gets installed, a non-executable one gets fixed — confusing the two sends
 * the tester reinstalling what they already have.
 */
export function spawnFailureNotice(payload: SpawnFailedPayload): string {
  const vars = {
    backend: text(payload.backend, '?'),
    binary: text(payload.binary, '?'),
  };
  // The folder, not the CLI: naming a binary here sent a tester reinstalling one
  // that was there (TIM-0148).
  const cwd = { cwd: text(payload.cwd, '?') };
  if (payload.cause === 'cwd_missing') return t('chatPage.spawnFailedCwdMissing', cwd);
  if (payload.cause === 'cwd_denied') return t('chatPage.spawnFailedCwdDenied', cwd);
  if (payload.cause === 'cwd_not_directory') return t('chatPage.spawnFailedCwdNotDirectory', cwd);
  // Held back, not broken (a worker slot taken, too little memory): the daemon's own sentence says why.
  if (payload.cause === 'launch_refused') {
    return t('chatPage.spawnFailedRefused', { reason: text(payload.reason, '?'), nextStep: text(payload.next_step, '?') });
  }
  if (payload.cause === 'missing') return t('chatPage.spawnFailedMissing', vars);
  if (payload.cause === 'not_executable') return t('chatPage.spawnFailedNotExecutable', vars);
  return t('chatPage.spawnFailedUnknown', vars);
}
