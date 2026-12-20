'use client';

/**
 * The default Agents view: one readable row per agent, grouped by project.
 * Opens the same chat a graph node click would. Data comes from the same
 * UI routes the constellation already uses.
 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ListTodo, ListTree, MessageSquare, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { AgentAvatar, agentIdentity } from '@/components/agent-avatar';
import { usePlainBackdrop } from '@/components/background/plain-backdrop';
import { openAgentEditor } from '@/components/agent-editor/agent-editor-modal';
import { DuplicateAgentDialog } from '@/components/duplicate-agent-dialog';
import { Button } from '@/components/ui/button';
import { TaskFormModal } from '@/components/task-form-modal';
import { onAgentStateEvent } from '@/lib/active-agents';
import { STATE_VISUALS, type ActiveAgent, type ActiveState } from '@/lib/agent-state';
import { AGENTS_CHANGED_EVENT } from '@/lib/agents-changed';
import { openChat } from '@/lib/chat-navigation';
import { chatHref } from '@/lib/chat-island-params';
import { resolveHierarchy } from '@/lib/hierarchy';
import { planDrop, type DropPlan } from '@/lib/hierarchy-drop';
import { useProjectMeta } from '@/hooks/use-project-meta';
import { t } from '@/lib/i18n';
import { formatWorkerJobTokens } from '@/lib/worker-jobs';
import { mainAgentOf, mainSeatCandidates } from '@/lib/main-agent';
import { SlotRegion } from '@/lib/plugin-host/render';
import { missionStatusLabel } from '@/lib/mission-status-label';
import { cn } from '@/lib/utils';
import { agentIsListLead, groupAgentsForList, type AgentListRow } from './agents-list-order';
import { applyPlan, setProjectPole, setReportsTo, type MoveSnapshot } from './hierarchy-actions';
import { MainSeatNotice } from './main-seat-notice';
import { NodeMenu, type MenuTarget } from './node-menu';
import { ORG_ROOT, OrgTree } from './org-tree';
import { PoleDialog } from './pole-dialog';
import type { PoleRecord } from './agents-client';

type LiveAgent = {
  name: string;
  main?: boolean;
  role?: string | null;
  model?: string;
  project?: string | null;
  reports_to?: string | null;
  emoji?: string | null;
  color?: string | null;
  icon_url?: string | null;
  look?: unknown;
  avatar?: unknown;
  ephemeral?: boolean;
};

type MissionRow = {
  id: string;
  agent_name?: string;
  status?: string;
  tokens_in?: number | null;
  tokens_out?: number | null;
  created_at?: string | number;
  updated_at?: string | number;
  started_at?: string | number;
};

function tokensText(n: number): string {
  return n > 0 ? t('workerJobs.tokensOnly', { tokens: formatWorkerJobTokens(n) }) : '—';
}

function missionTime(m: MissionRow): number {
  for (const raw of [m.updated_at, m.started_at, m.created_at]) {
    if (raw == null) continue;
    const n = typeof raw === 'number' ? raw : Date.parse(String(raw));
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function truncateAction(text: string, max = 72): string {
  const clean = text.trim() || '—';
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

export function AgentsListView() {
  // A list of rows over a texture: the texture loses, as on the Projects page.
  usePlainBackdrop();
  const router = useRouter();
  const projects = useProjectMeta();
  const [loading, setLoading] = useState(true);
  const [agentNames, setAgentNames] = useState<string[]>([]);
  const [graphAgents, setGraphAgents] = useState<LiveAgent[]>([]);
  const [poles, setPoles] = useState<PoleRecord[]>([]);
  const [mainAgent, setMainAgent] = useState<string | null>(null);
  const [orgOpen, setOrgOpen] = useState(false);
  const [showNewTask, setShowNewTask] = useState(false);
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [poleDialog, setPoleDialog] = useState<{ pole: PoleRecord | null } | null>(null);
  const [duplicateOf, setDuplicateOf] = useState<string | null>(null);

  const [live, setLive] = useState<LiveAgent[]>([]);
  const [activeByName, setActiveByName] = useState<Map<string, ActiveAgent>>(() => new Map());
  const [missions, setMissions] = useState<MissionRow[]>([]);

  // The agents, their live state and the poles are small and answer at once:
  // the list paints from them. The last 500 missions (tokens, last action) are
  // the heavy read: they come after, and are read again far less often, so the
  // page never waits ~10 s on them before showing a single row.
  const refresh = useCallback(async () => {
    try {
      const [agentsRes, activeRes, polesRes] = await Promise.all([
        fetch('/api/ui/agents', { cache: 'no-store' }),
        fetch('/api/ui/agents/active', { cache: 'no-store' }),
        fetch('/api/ui/workspaces', { cache: 'no-store' }),
      ]);
      const agentsJson = agentsRes.ok ? await agentsRes.json() : { agents: [] };
      const activeJson = activeRes.ok ? await activeRes.json() : { agents: [] };
      const polesJson = polesRes.ok ? await polesRes.json() : { workspaces: [] };
      const liveList = (agentsJson.agents ?? []) as LiveAgent[];
      const polesList = (polesJson.workspaces ?? []) as PoleRecord[];
      setLive(liveList);
      setActiveByName(new Map(((activeJson.agents ?? []) as ActiveAgent[]).map((a) => [a.name, a])));
      setAgentNames(liveList.map((a) => a.name));
      setGraphAgents(liveList);
      setPoles(polesList);
      setMainAgent(mainAgentOf(liveList, polesList.map((p) => p.lead_agent)));
    } catch {
      /* keep previous rows */
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshMissions = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/missions?limit=500', { cache: 'no-store' });
      if (!res.ok) return;
      const json = await res.json();
      setMissions((json.missions ?? []) as MissionRow[]);
    } catch {
      /* keep previous missions */
    }
  }, []);

  useEffect(() => {
    void refresh();
    void refreshMissions();
    const timer = setInterval(() => { void refresh(); }, 5000);
    const missionTimer = setInterval(() => { void refreshMissions(); }, 30_000);
    // A state change is a mission starting or ending: its tokens and status move.
    const stopState = onAgentStateEvent(() => { void refresh(); void refreshMissions(); });
    const onChanged = () => { void refresh(); };
    window.addEventListener(AGENTS_CHANGED_EVENT, onChanged);
    return () => {
      clearInterval(timer);
      clearInterval(missionTimer);
      stopState();
      window.removeEventListener(AGENTS_CHANGED_EVENT, onChanged);
    };
  }, [refresh, refreshMissions]);

  const rows = useMemo<AgentListRow[]>(() => {
    const missionsByAgent = new Map<string, MissionRow[]>();
    for (const m of missions) {
      const name = m.agent_name;
      if (!name) continue;
      const list = missionsByAgent.get(name);
      if (list) list.push(m);
      else missionsByAgent.set(name, [m]);
    }
    const leadNames = new Set(
      poles.map((p) => p.lead_agent).filter((n): n is string => !!n).map((n) => n.toLowerCase()),
    );
    return live.map((a) => {
      const mine = missionsByAgent.get(a.name) ?? [];
      const last = mine[0];
      const tokens = mine.reduce((sum, m) => sum + (m.tokens_in || 0) + (m.tokens_out || 0), 0);
      const lastActivityAt = mine.reduce((max, m) => Math.max(max, missionTime(m)), 0);
      const state: ActiveState = activeByName.get(a.name)?.state ?? 'idle';
      const isMain = a.name === mainAgent || a.main === true;
      return {
        name: a.name,
        role: a.role ?? null,
        project: a.project ?? null,
        model: a.model ?? null,
        reports_to: a.reports_to ?? null,
        emoji: a.emoji,
        color: a.color,
        icon_url: a.icon_url,
        look: a.look,
        avatar: a.avatar,
        main: isMain,
        isLead: agentIsListLead({ main: isMain, role: a.role, leadOfProject: leadNames.has(a.name.toLowerCase()) }),
        status: state,
        lastAction: last
          ? t('agentsList.lastMission', { id: last.id.slice(0, 8), status: last.status ? missionStatusLabel(last.status) : '—' })
          : '—',
        lastActivityAt,
        tokens,
      };
    });
  }, [live, activeByName, missions, poles, mainAgent]);

  const groups = useMemo(() => groupAgentsForList(rows), [rows]);
  const hierarchy = useMemo(
    () => resolveHierarchy(graphAgents, poles, graphAgents.length ? mainAgent : null),
    [graphAgents, poles, mainAgent],
  );
  const seatCandidates = useMemo(
    () => (graphAgents.length && !mainAgent ? mainSeatCandidates(graphAgents) : null),
    [graphAgents, mainAgent],
  );

  const snapshotOf = useCallback((agent: string): MoveSnapshot => {
    const a = graphAgents.find((x) => x.name === agent);
    const project = a?.project?.toLowerCase();
    const slug = project ? hierarchy.workspaceOfProject.get(project) : undefined;
    return { reportsTo: a?.reports_to ?? null, projectPole: slug ? poles.find((p) => p.slug === slug)?.name ?? null : null };
  }, [graphAgents, hierarchy, poles]);

  const runMove = useCallback(
    async (message: string, run: () => Promise<{ error: string | null; undo?: () => Promise<string | null> }>) => {
      const { error, undo } = await run();
      void refresh();
      if (error) {
        toast.error(t('agentsPage.actionFailed', { error }));
        return;
      }
      toast.success(message, undo ? {
        action: {
          label: t('agentsPage.undo'),
          onClick: () => {
            void undo().then((failed) => {
              void refresh();
              if (failed) toast.error(t('agentsPage.actionFailed', { error: failed }));
              else toast(t('agentsPage.undone'));
            });
          },
        },
      } : undefined);
    },
    [refresh],
  );

  const runPlan = useCallback((plan: DropPlan) => {
    if (plan.kind === 'none') {
      if (plan.reason === 'not-a-project') toast.info(t('agentsPage.dropNotProject'));
      if (plan.reason === 'not-the-lead') toast.info(t('agentsPage.dropNotLead'));
      return;
    }
    const before = snapshotOf(plan.agent);
    const message = plan.kind === 'reportsTo'
      ? t('agentsPage.movedReports', { agent: plan.agent, manager: plan.manager })
      : t('agentsPage.movedProject', { project: plan.project, pole: plan.pole.name });
    void runMove(message, () => applyPlan(plan, before));
  }, [runMove, snapshotOf]);

  const resetManager = useCallback((agent: string) => {
    const before = snapshotOf(agent);
    if (!before.reportsTo) return;
    void runMove(t('agentsPage.movedDefault', { agent }), async () => ({
      error: await setReportsTo(agent, null),
      undo: () => setReportsTo(agent, before.reportsTo),
    }));
  }, [runMove, snapshotOf]);

  const onDrop = useCallback((source: string, target: string) => {
    if (target === ORG_ROOT) { resetManager(source); return; }
    runPlan(planDrop(source, target, graphAgents, poles, hierarchy));
  }, [graphAgents, poles, hierarchy, runPlan, resetManager]);

  const onReportsTo = useCallback((agent: string, manager: string | null) => {
    if (manager === null) resetManager(agent);
    else runPlan({ kind: 'reportsTo', agent, manager });
  }, [resetManager, runPlan]);

  const onMovePole = useCallback((agent: string, project: string, pole: PoleRecord | null) => {
    if (pole) {
      const a = graphAgents.find((x) => x.name === agent);
      runPlan({ kind: 'moveProject', agent, project, pole, clearReportsTo: !!a?.reports_to });
      return;
    }
    const before = snapshotOf(agent);
    if (!before.projectPole) return;
    void runMove(t('agentsPage.removedProject', { project }), async () => ({
      error: await setProjectPole(project, null),
      undo: () => setProjectPole(project, before.projectPole),
    }));
  }, [graphAgents, runPlan, runMove, snapshotOf]);

  const openRow = (name: string) => {
    openChat(chatHref(name), router);
  };

  return (
    <div
      className="absolute inset-0 flex flex-col overflow-hidden"
      style={{ paddingTop: 'calc(var(--timon-topbar-h) + 12px)' }}
      data-agents-list-view
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-24 sm:px-5">
        {loading && rows.length === 0 ? (
          <div className="mx-auto flex max-w-5xl flex-col gap-3 pt-2" aria-busy="true" aria-label={t('agentsList.loading')}>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="h-14 animate-pulse rounded-xl bg-muted/40" />
            ))}
          </div>
        ) : (
          <div className="mx-auto flex max-w-5xl flex-col gap-6 pt-1">
            {groups.map((group) => (
              <section key={group.project ?? '__general'} className="flex flex-col gap-1.5">
                <h2 className="px-1 text-[12.5px] font-semibold text-muted-foreground">
                  {group.project ?? t('agentsList.general')}
                </h2>
                <ul className="flex flex-col gap-1">
                  {group.agents.map((agent) => {
                    const state = STATE_VISUALS[agent.status as ActiveState] ?? STATE_VISUALS.idle;
                    const identity = agentIdentity(agent, agent.project ? projects.get(agent.project) ?? null : null);
                    const action = truncateAction(agent.lastAction);
                    return (
                      <li key={agent.name}>
                        <button
                          type="button"
                          onClick={() => openRow(agent.name)}
                          className="flex w-full items-center gap-3 rounded-xl bg-card/80 px-3 py-2.5 text-left shadow-elev-1 transition-colors hover:bg-card"
                        >
                          <AgentAvatar identity={identity} size="sm" live={false} />
                          <span className="min-w-0 flex-1">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-[13px] font-medium text-foreground">{agent.name}</span>
                              <span className="hidden items-center gap-1.5 sm:inline-flex">
                                <span
                                  className={cn('size-1.5 shrink-0 rounded-full', state.pulse && 'animate-pulse')}
                                  style={{ background: state.colorVar }}
                                  aria-hidden
                                />
                                <span className={cn('text-[11px]', state.textClass)}>{t(state.labelKey)}</span>
                              </span>
                            </span>
                            <span className="mt-0.5 flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
                              <span className="hidden truncate sm:inline">{agent.role || '—'}</span>
                              <span className="hidden truncate md:inline">{agent.project || t('agentsList.general')}</span>
                              <span className="truncate" title={agent.lastAction}>{action}</span>
                            </span>
                          </span>
                          <span className="flex shrink-0 flex-col items-end gap-0.5 sm:hidden">
                            <span className="flex items-center gap-1.5">
                              <span className="size-1.5 rounded-full" style={{ background: state.colorVar }} aria-hidden />
                              <span className={cn('text-[10.5px]', state.textClass)}>{t(state.labelKey)}</span>
                            </span>
                          </span>
                          <span className="hidden shrink-0 tabular-nums text-[11px] text-muted-foreground md:inline">
                            {tokensText(agent.tokens)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>

      {seatCandidates && !orgOpen && (
        <MainSeatNotice candidates={seatCandidates} className="fixed bottom-16 left-4 z-[5] w-[min(18rem,calc(100%-6rem))]" />
      )}

      <div className="fixed bottom-4 left-1/2 z-[5] flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-2 overflow-x-auto rounded-xl bg-card/90 px-2 py-1.5 shadow-elev-2 backdrop-blur scrollbar-none [&_[data-slot-region]_button]:border-transparent [&_[data-slot-region]_button]:bg-transparent [&_[data-slot-region]_button]:shadow-none">
        <Button
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 gap-1.5 px-2.5 text-[11.5px] font-medium"
          onClick={() => setShowNewTask(true)}
        >
          <ListTodo className="size-3.5" />
          {t('agentsPage.graph.newTask')}
        </Button>
        <Button size="sm" variant="ghost" className="h-7 shrink-0 gap-1.5 px-2.5 text-[11.5px] font-medium" asChild>
          <Link
            href="/edit?new=1"
            onClick={(e) => {
              e.preventDefault();
              openAgentEditor({ isNew: true });
            }}
          >
            <UserPlus className="size-3.5" />
            {t('agentsPage.graph.newAgent')}
          </Link>
        </Button>
        <SlotRegion name="agents.toolbar" className="flex shrink-0 items-center gap-2" />
        <Button
          size="sm"
          variant={orgOpen ? 'default' : 'ghost'}
          className="h-7 shrink-0 gap-1.5 px-2.5 text-[11.5px] font-medium"
          onClick={() => setOrgOpen((v) => !v)}
          aria-pressed={orgOpen}
        >
          <ListTree className="size-3.5" />
          {t('agentsPage.orgTitle')}
        </Button>
        <Button size="sm" variant="ghost" className="h-7 shrink-0 gap-1.5 px-2.5 text-[11.5px] font-medium" asChild>
          <Link href="/chat">
            <MessageSquare className="size-3.5" />
            {t('chatEntry.openMain')}
          </Link>
        </Button>
      </div>

      {showNewTask && (
        <TaskFormModal
          agents={agentNames.map((n) => ({ name: n }))}
          onClose={() => setShowNewTask(false)}
          onSaved={() => { setShowNewTask(false); }}
        />
      )}

      <OrgTree
        open={orgOpen}
        onOpenChange={setOrgOpen}
        agents={graphAgents}
        poles={poles}
        hierarchy={hierarchy}
        main={mainAgent}
        notice={seatCandidates ? <MainSeatNotice candidates={seatCandidates} /> : null}
        menuOpen={!!menu}
        onDrop={onDrop}
        onMenu={setMenu}
      />
      {menu && (
        <NodeMenu
          target={menu}
          agents={graphAgents}
          poles={poles}
          hierarchy={hierarchy}
          mainAgent={mainAgent}
          fold={null}
          pinned={false}
          onClose={() => setMenu(null)}
          onReportsTo={onReportsTo}
          onMovePole={onMovePole}
          onEditPole={(pole) => setPoleDialog({ pole })}
          onDuplicate={setDuplicateOf}
        />
      )}
      {duplicateOf && <DuplicateAgentDialog source={duplicateOf} onClose={() => setDuplicateOf(null)} />}
      {poleDialog && (
        <PoleDialog
          pole={poleDialog.pole}
          agents={agentNames}
          onClose={() => setPoleDialog(null)}
          onSaved={() => { void refresh(); }}
        />
      )}
    </div>
  );
}
