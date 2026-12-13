/**
 * The one line on top of the General's board that says what runs right now
 * (the person, 13/12/2026: "I see only that the General thinks"). Pure: it
 * reads the same running missions the Jobs tab reads, so the line and the
 * tab never disagree, and it is tested headless.
 */
import { workerJobHelpers, workerJobTitle, type WorkerJobMission } from './worker-jobs';

export type BoardActivity =
  | { kind: 'idle' }
  | {
      kind: 'busy';
      /** The agent whose mission runs (the General, a worker). */
      agent: string;
      /** A helper of that mission, when one runs: what it is and does. */
      helper: { role: string; step: string | null; description: string } | null;
      /** The mission's own title when no helper runs. */
      title: string;
      /** Minutes since the helper, else the mission, started. */
      minutes: number;
      /** Running missions beyond the one shown. */
      more: number;
    };

/**
 * The mission worth one line: one with a helper first (that is where the
 * waiting comes from), the most recently started one among them; else the
 * most recent running mission.
 */
export function boardActivity(missions: readonly WorkerJobMission[], now: number): BoardActivity {
  const running = missions.filter((m) => !m.status || m.status === 'running');
  if (running.length === 0) return { kind: 'idle' };
  const byRecent = [...running].sort((a, b) => b.started_at - a.started_at);
  const withHelper = byRecent.find((m) => workerJobHelpers(m).length > 0);
  const shown = withHelper ?? byRecent[0]!;
  const helpers = workerJobHelpers(shown).sort((a, b) => b.startedAt - a.startedAt);
  const helper = helpers[0] ?? null;
  const since = helper ? helper.startedAt : shown.started_at;
  return {
    kind: 'busy',
    agent: shown.agent_name,
    helper: helper ? { role: helper.role, step: helper.step, description: helper.description } : null,
    title: workerJobTitle(shown, 60),
    minutes: Math.max(0, Math.floor((now - since) / 60_000)),
    more: running.length - 1,
  };
}
