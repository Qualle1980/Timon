/**
 * Which open pull requests a running worker mission is working on.
 *
 * Match only from data the UI already has: the PR's forge links (series /
 * pilot mission) and the running mission's task. No branch name is invented
 * when the list has none; no mark when nothing matches.
 */

export type PrWorkingMission = {
  id: string;
  agent_name: string;
  task_id?: string | null;
  status?: string;
  source_channel?: string | null;
};

export type PrWorkingTask = {
  id: string;
  series_id?: string | null;
  status?: string;
};

export type PrWorkingPull = {
  number: number;
  /** Forge URL of the pull request; needed when the Jobs card links to it. */
  url?: string | null;
  links?: {
    series_id?: string | null;
    pilot_mission_id?: string | null;
  } | null;
};

export type PrWorkingMark = {
  pullNumber: number;
  agent: string;
  missionId: string;
};

/** Open pull request a running Jobs card may link to. */
export type PrWorkingLink = {
  number: number;
  url: string;
};

function isRunningMission(m: PrWorkingMission): boolean {
  if (m.source_channel === 'wake') return false;
  return !m.status || m.status === 'running';
}

/**
 * One mark per pull request that a live worker mission belongs to.
 * Preference: the series pilot when it is running, else the oldest worker
 * whose task shares the pull request's series.
 */
export function prWorkingMarks(
  pulls: readonly PrWorkingPull[],
  missions: readonly PrWorkingMission[],
  tasks: readonly PrWorkingTask[],
): Map<number, PrWorkingMark> {
  const running = missions.filter(isRunningMission);
  const byMissionId = new Map(running.map((m) => [m.id, m]));
  const taskById = new Map(
    tasks
      .filter((t) => !t.status || t.status === 'IN_PROGRESS')
      .map((t) => [t.id, t]),
  );

  const bySeries = new Map<string, PrWorkingMission[]>();
  for (const m of running) {
    if (!m.task_id) continue;
    const series = taskById.get(m.task_id)?.series_id;
    if (!series) continue;
    const list = bySeries.get(series);
    if (list) list.push(m);
    else bySeries.set(series, [m]);
  }
  for (const list of bySeries.values()) {
    list.sort((a, b) => a.id.localeCompare(b.id));
  }

  const out = new Map<number, PrWorkingMark>();
  for (const pull of pulls) {
    const links = pull.links;
    if (!links) continue;

    if (links.pilot_mission_id) {
      const pilot = byMissionId.get(links.pilot_mission_id);
      if (pilot) {
        out.set(pull.number, { pullNumber: pull.number, agent: pilot.agent_name, missionId: pilot.id });
        continue;
      }
    }

    if (links.series_id) {
      const worker = bySeries.get(links.series_id)?.[0];
      if (worker) {
        out.set(pull.number, { pullNumber: pull.number, agent: worker.agent_name, missionId: worker.id });
      }
    }
  }
  return out;
}

/**
 * Same match as {@link prWorkingMarks}, keyed by mission id for the Jobs card.
 * A pull without a usable `url` is skipped so the card never invents a link.
 */
export function prWorkingByMission(
  pulls: readonly PrWorkingPull[],
  missions: readonly PrWorkingMission[],
  tasks: readonly PrWorkingTask[],
): Map<string, PrWorkingLink> {
  const marks = prWorkingMarks(pulls, missions, tasks);
  const urlByNumber = new Map<number, string>();
  for (const pull of pulls) {
    const url = typeof pull.url === 'string' ? pull.url.trim() : '';
    if (url) urlByNumber.set(pull.number, url);
  }
  const out = new Map<string, PrWorkingLink>();
  for (const mark of marks.values()) {
    const url = urlByNumber.get(mark.pullNumber);
    if (!url) continue;
    out.set(mark.missionId, { number: mark.pullNumber, url });
  }
  return out;
}
