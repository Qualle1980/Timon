'use client';

/**
 * The project the "Git" stack's Kanban widgets (Pull requests, Jobs) talk
 * about, chosen once for both.
 *
 * In a chat's rail it is the conversation's project when the agent has one.
 * A project-less agent (the General) uses the projects of its running and
 * recent worker missions instead: one directly, several behind a picker
 * (same shape as the repo picker), none with today's empty note.
 *
 * On the cockpit's board focused on a project it is that one; with "All
 * projects" the stack reports `all: true` so Pull requests can aggregate and
 * Jobs keep listing every landing. Elsewhere a picker asks, and the choice
 * is remembered per browser and per machine.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ChangeEvent } from 'react';
import { useChatRail } from '@/components/chat/chat-rails';
import { WIDGET_SELECT } from '@/components/widget-toolbar';
import { useActiveAgents } from '@/lib/active-agents';
import { useBoardScope } from '@/lib/board-project';
import { machineScopedStorage } from '@/lib/machines/machine-storage';
import { BOARD_FOCUS_SSE_EVENT } from '@/lib/board-project';
import { onPlansChanged } from '@/lib/plans-realtime';
import { sharedGet } from '@/lib/shared-read';
import { sseOn } from '@/lib/sse-stream';
import { cn } from '@/lib/utils';
import { pickWorkProject, workProjectsOf, type WorkProjectHit } from '@/lib/work-projects';

const PROJECT_KEY = 'timon.git-stack.project';
const FORMER_KEY = 'timon.pull-requests.project';
/** Remembered pick among a project-less agent's work projects. */
const WORK_KEY = 'timon.git-stack.work-project';

const listeners = new Set<() => void>();

function storage(): Storage | null {
  return typeof window === 'undefined' ? null : machineScopedStorage(window.localStorage);
}

function readPicked(): string | null {
  const s = storage();
  return s ? s.getItem(PROJECT_KEY) || s.getItem(FORMER_KEY) || null : null;
}

function readWorkPicked(): string | null {
  const s = storage();
  return s ? s.getItem(WORK_KEY) || null : null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function pickStackProject(slug: string | null): void {
  const s = storage();
  if (!s) return;
  if (slug) s.setItem(PROJECT_KEY, slug);
  else s.removeItem(PROJECT_KEY);
  // An empty choice is a choice too: the former key must not bring an old
  // project back.
  s.removeItem(FORMER_KEY);
  for (const listener of listeners) listener();
}

export function pickWorkStackProject(slug: string | null): void {
  const s = storage();
  if (!s) return;
  if (slug) s.setItem(WORK_KEY, slug);
  else s.removeItem(WORK_KEY);
  for (const listener of listeners) listener();
}

type Project = { slug: string; name?: string | null };

export type StackProject = {
  /** The chat's project, when the widget sits in a chat's rail and the agent has one. */
  context: string | null;
  /** The cockpit board's project, when the board is focused on one. */
  board: string | null;
  /** True on `/general` with "All projects": widgets that can aggregate do so. */
  all: boolean;
  /** The project shown: chat, board, work, or pick; null with `all` or with none. */
  slug: string | null;
  /** The projects to pick from; empty when the chat, board or a single work project decides. */
  projects: Project[];
  /** True while a project-less agent's work projects drive the stack. */
  fromWork: boolean;
  /** True on the cockpit while "New project" is the board's state and the chat has no project:
   *  no project exists yet, so `slug` is null and nothing is aggregated or picked. */
  fresh: boolean;
};

type MissionRow = {
  id: string;
  agent_name: string;
  parent_mission_id?: string | null;
  last_event_at?: number | null;
  started_at?: number;
  status?: string;
  conversation_projects?: readonly string[] | null;
};

type TaskRow = { agent_name: string; project?: string | null };

export function useStackProject(): StackProject {
  const chat = useChatRail();
  const context = chat?.slug ?? null;
  const inChat = chat !== null;
  const boardScope = useBoardScope();
  const board = boardScope.kind === 'one' ? boardScope.project : null;
  const boardAll = boardScope.kind === 'all';
  const boardNew = boardScope.kind === 'new';
  const picked = useSyncExternalStore(subscribe, readPicked, () => null);
  const workPicked = useSyncExternalStore(subscribe, readWorkPicked, () => null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [workHits, setWorkHits] = useState<WorkProjectHit[]>([]);
  const [agentProjects, setAgentProjects] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [missions, setMissions] = useState<MissionRow[]>([]);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const active = useActiveAgents();

  // Project-less agent in a chat: resolve work projects (not on a focused board).
  const needsWork = inChat && !context && !board && !boardAll && !boardNew;
  // Nothing to pick while the chat (with a project), the board, "all" or "New project" decides.
  const decided = !!context || !!board || boardAll || boardNew;

  // Active mission ids: a new worker mission must refresh work projects (B6).
  const activeKey = useMemo(
    () => active.map((a) => a.mission_id || a.name).sort().join('|'),
    [active],
  );

  const reload = useCallback(async () => {
    if (decided && !needsWork) return;
    try {
      if (needsWork) {
        const [ar, mr, tr] = await Promise.all([
          sharedGet('/api/ui/agents'),
          fetch('/api/ui/missions?limit=200', { cache: 'no-store' }),
          fetch('/api/ui/tasks?status=PENDING', { cache: 'no-store' }),
        ]);
        if (ar.ok) {
          const aj = (await ar.json()) as { agents?: { name: string; project?: string | null }[] };
          setAgentProjects(new Map((aj.agents ?? []).map((a) => [a.name, a.project ?? null])));
        }
        if (mr.ok) {
          const mj = (await mr.json()) as { missions?: MissionRow[] };
          setMissions(mj.missions ?? []);
        }
        if (tr.ok) {
          const tj = (await tr.json()) as { tasks?: TaskRow[] };
          setTasks(tj.tasks ?? []);
        }
      } else {
        const r = await sharedGet('/api/ui/projects');
        const j = (await r.json()) as { projects?: Project[] };
        setProjects(j.projects ?? []);
      }
    } catch {
      // The picker stays empty: the widget says it waits for a project.
    }
  }, [decided, needsWork]);

  useEffect(() => {
    void reload();
    // plans.changed (Uhrwerk) and a new mission both may add a GitHub project
    // to the stack; without realtime here, listen for the fan-out event.
    const offPlans = onPlansChanged(() => { void reload(); });
    // A project the General just created links this conversation and focuses
    // the board: refresh so the chat's Git / Jobs stack shows it at once.
    const onProjects = () => { void reload(); };
    if (typeof window !== 'undefined') window.addEventListener('timon:projects-changed', onProjects);
    const offFocus = sseOn(BOARD_FOCUS_SSE_EVENT, onProjects);
    return () => {
      offPlans();
      offFocus();
      if (typeof window !== 'undefined') window.removeEventListener('timon:projects-changed', onProjects);
    };
  }, [reload, activeKey]);

  const work = useMemo(() => {
    if (!needsWork || !chat) return [] as WorkProjectHit[];
    // Prefer the page's mission row (polled with the chat) so a link written
    // while this page is open appears without waiting for the stack's own fetch.
    const fromChat = chat.missions.find((m) => m.id === chat.currentMissionId)?.conversation_projects;
    const fromFetch = missions.find((m) => m.id === chat.currentMissionId)?.conversation_projects;
    const conversationProjects = fromChat?.length ? fromChat : fromFetch;
    return workProjectsOf({
      agentName: chat.agentId,
      missionId: chat.currentMissionId,
      openConversation: true,
      conversationProjects,
      delegations: chat.delegations,
      missions,
      active,
      tasks,
      projectByAgent: agentProjects,
    });
  }, [needsWork, chat, missions, active, tasks, agentProjects]);

  useEffect(() => {
    if (needsWork) setWorkHits(work);
  }, [needsWork, work]);

  const fromWork = needsWork && workHits.length > 0;
  const workSlug = fromWork ? pickWorkProject(workHits, workPicked) : null;
  // A project-less agent's stack never falls back on the machine-wide pick:
  // that pick is for widgets outside a chat. No work → empty note.
  const slug = context
    ?? board
    ?? (needsWork ? workSlug : (decided ? null : picked));
  const fresh = boardNew && !context;

  const list: Project[] = decided
    ? []
    : fromWork
      ? workHits.map((h) => ({ slug: h.slug }))
      : needsWork
        ? []
        : projects;

  return {
    context,
    board,
    all: boardAll && !context,
    slug: boardAll && !context ? null : slug,
    projects: list,
    fromWork,
    fresh,
  };
}

/** The picker, outside a chat with a project and off a focused/"all" board. */
export function StackProjectPicker({ project, none, label, className }: {
  project: StackProject;
  none: string;
  label: string;
  className?: string;
}) {
  const onChange = useCallback((e: ChangeEvent<HTMLSelectElement>) => {
    const value = e.target.value || null;
    if (project.fromWork) pickWorkStackProject(value);
    else pickStackProject(value);
  }, [project.fromWork]);
  // Chat with a project, board focus, or board "all": nothing to ask.
  if (project.context || project.board || project.all || project.fresh) return null;
  // Work projects: show a picker only when several; one is already the slug.
  if (project.fromWork && project.projects.length < 2) return null;
  if (project.projects.length === 0 && !project.fromWork) {
    // Still loading the machine's projects: keep the empty select for widgets
    // that need a pick (Pull requests).
  }
  return (
    <select
      data-stack-project=""
      value={project.slug ?? ''}
      aria-label={label}
      title={label}
      onChange={onChange}
      className={cn(WIDGET_SELECT, 'max-w-[9rem]', className)}
    >
      {!project.fromWork && <option value="">{none}</option>}
      {project.projects.map((p) => <option key={p.slug} value={p.slug}>{p.name || p.slug}</option>)}
    </select>
  );
}

/** What `useGitStackProject()` gives a plugin's widget of the "Git" stack (client API 19). */
export type GitStackProject = {
  /** The project shown: the chat's, else the board's, else the one picked; null = none or all. */
  project: string | null;
  /** True in a chat's rail, where the project is the conversation's and nothing is asked. */
  inChat: boolean;
  /** True on `/general` with "All projects". */
  all: boolean;
};

/** The project the "Git" stack talks about, for a widget that is not the product's own. */
export function useGitStackProject(): GitStackProject {
  const { context, slug, all } = useStackProject();
  return { project: slug, inChat: context !== null, all };
}

/** The stack's project picker, for a plugin's widget header: nothing in a chat with a project. */
export function GitStackProjectPicker({ none, label, className }: { none: string; label: string; className?: string }) {
  const project = useStackProject();
  return <StackProjectPicker project={project} none={none} label={label} className={className} />;
}
