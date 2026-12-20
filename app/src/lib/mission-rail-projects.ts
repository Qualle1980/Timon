import { missionRoots, type RailEntry, type RailMission } from './mission-rail-groups';

/**
 * The chat list by project: which rows a picked project shows, and the sections
 * of the list without one. A row belongs to a project by the link the daemon
 * reports (`conversation_projects`, newest link first), and a mission started
 * by a chat follows that chat.
 */

export type ProjectRow = RailMission & {
  conversation_projects?: readonly string[] | null;
  source_channel?: string | null;
  turn_active?: boolean;
  pending_action_at?: number | null;
};

/** The channel of a chat Timon opened by itself to deliver a message. */
const WAKE_CHANNEL = 'wake';

function projectsOf(m: ProjectRow): readonly string[] {
  return m.conversation_projects ?? [];
}

/** The rows of `project`: its chats, and the missions listed under one of them. */
export function missionsOfProject<M extends ProjectRow>(missions: readonly M[], project: string): M[] {
  const roots = missionRoots(missions);
  const linked = new Set(missions.filter((m) => projectsOf(m).includes(project)).map((m) => m.id));
  return missions.filter((m) => linked.has(m.id) || linked.has(roots.get(m.id)!));
}

/** `extra` rows the list does not hold yet, added in the list's order (latest activity first). */
export function mergeMissions<M extends { id: string; started_at: number; last_event_at?: number | null }>(
  missions: readonly M[],
  extra: readonly M[],
): M[] {
  const known = new Set(missions.map((m) => m.id));
  const added = extra.filter((m) => !known.has(m.id));
  if (!added.length) return [...missions];
  const at = (m: M) => m.last_event_at ?? m.started_at;
  return [...missions, ...added].sort((a, b) => at(b) - at(a));
}

export type RailSectionKind = 'project' | 'none' | 'automatic';

export type RailSection<M> = {
  /** Stable across polls: what a fold is remembered by. */
  key: string;
  kind: RailSectionKind;
  /** The slug, for a project's section only. */
  project: string | null;
  entries: RailEntry<M>[];
  /** Folded unless the person opens it: chats nobody asked for. */
  startsFolded: boolean;
  /** Holds the open chat, or one waiting for the person: it is never hidden behind a fold. */
  forced: boolean;
  working: boolean;
};

/**
 * The sections of the whole list: one per project in the order of its latest
 * activity, then the chats without a project, then those Timon opened by
 * itself. A chat of several projects stands once, under its newest link. Null
 * when there is nothing to tell apart: the list then stays flat.
 */
export function railSections<M extends ProjectRow>(
  entries: readonly RailEntry<M>[],
  openMissionId: string | null,
): RailSection<M>[] | null {
  const projects = new Map<string, RailEntry<M>[]>();
  const none: RailEntry<M>[] = [];
  const automatic: RailEntry<M>[] = [];
  for (const entry of entries) {
    const project = projectsOf(entry.mission)[0];
    if (project) {
      const rows = projects.get(project);
      if (rows) rows.push(entry);
      else projects.set(project, [entry]);
    } else if (entry.mission.source_channel === WAKE_CHANNEL) automatic.push(entry);
    else none.push(entry);
  }
  if (projects.size === 0 && automatic.length === 0) return null;
  const section = (key: string, kind: RailSectionKind, project: string | null, rows: RailEntry<M>[]): RailSection<M> => {
    const all = rows.flatMap((e) => [e.mission, ...e.children]);
    return {
      key,
      kind,
      project,
      entries: rows,
      startsFolded: kind === 'automatic',
      forced: all.some((m) => m.id === openMissionId || Boolean(m.pending_action_at)),
      working: all.some((m) => m.turn_active === true),
    };
  };
  return [
    ...[...projects].map(([slug, rows]) => section(`project:${slug}`, 'project', slug, rows)),
    ...(none.length ? [section('none', 'none', null, none)] : []),
    ...(automatic.length ? [section('automatic', 'automatic', null, automatic)] : []),
  ];
}
