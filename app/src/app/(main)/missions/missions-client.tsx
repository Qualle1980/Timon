'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { missionDisplayTitle } from '@/lib/mission-title';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ChatLink } from '@/components/chat/chat-link';
import { Search, X } from 'lucide-react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { MissionTrace } from '@/plugins-client/workflows/mission-trace';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { ProjectBadge } from '@/components/project-badge';
import { MissionBadgeSlot } from '@/plugins-client/missions/mission-badge-slot';
import { toMissionItem, type MissionItem } from '@/lib/mission-liveness';
import { MissionOriginIcon } from '@/components/mission-origin-icon';
import { MISSION_ORIGIN_FILTERS, isMissionOrigin, type MissionOrigin } from '@/lib/mission-origin';
import { getLocale, t } from '@/lib/i18n';
import { dateTimeFormat, numberFormat } from '@/lib/intl';
import { resultCost, sumKnown } from '@/components/chat/turn-usage-footer';
import { chatHref } from '@/lib/chat-island-params';
import { forgetChatMission } from '@/lib/chat-mission-cache';
import { honestCount } from '@/lib/honest-count';
import { archiveMissions, finishedMissionIds, restoreMissions } from '@/lib/mission-archive';
import { mainAgentOf } from '@/lib/main-agent';
import { useBoardPick } from '@/lib/board-project';
import { missionInProject, missionProjectChoices, NO_PROJECT } from '@/lib/missions-project-filter';
import { useProjectMeta } from '@/hooks/use-project-meta';
import { confirmAction } from '@/components/confirm-dialog/confirm-dialog-context';

/** Count tiles and the list total: a value not read yet is "…", never a fake 0. */
export function missionCountLabel(
  loaded: boolean,
  count: number,
  format: (n: number) => string,
): string {
  return honestCount(loaded, count, format, '…');
}

type RawMission = {
  id: string;
  mission?: string;
  agent_name?: string;
  status?: string;
  running?: boolean;
  started_at: number;
  ended_at?: number | null;
  event_count?: number;
  source_channel?: string;
  origin?: string;
  total_cost_usd?: number;
  tokens_in?: number;
  tokens_out?: number;
  turn_active?: boolean;
  turn_complete?: boolean;
  liveness?: string | null;
  interrupted_reason?: string | null;
  pending_messages?: number;
  open_deliveries?: number;
  conversation_projects?: readonly string[] | null;
};

type Row = {
  /** The projects a chat with the main agent is filed under; an agent's mission has its agent's project. */
  projects: readonly string[];
  id: string;
  fullId: string;
  title: string;
  agent: string;
  status: 'running' | 'done' | 'terminated' | 'failed' | 'queued' | 'backlog';
  startedAt: number;
  duration: number;
  /** Null when the mission never reported a cost (show a dash, never $0.00). */
  cost: number | null;
  tokIn: number | null;
  tokOut: number | null;
  events: number;
  running: boolean;
  origin: MissionOrigin | null;
  item: MissionItem;
};

type Agent = { name: string; color?: string; project?: string | null; main?: boolean; role?: string | null };

type DetailEvent = { timestamp: number; type: string; payload?: unknown };

type Lineage = {
  parent_mission_id: string | null;
  parent_agent: string | null;
  task_id: string | null;
  routine_id: string | null;
  children: Array<{ id: string; agent_name: string; status: string; started_at: number }>;
};

const STATUS_TONE: Record<Row['status'], { chip: string; dot: string }> = {
  running: {
    chip: 'bg-primary/10 text-primary border-primary/30',
    dot: 'bg-primary animate-pulse shadow-[0_0_6px_hsl(var(--primary))]',
  },
  done: {
    chip: 'bg-[hsl(var(--success)/0.12)] text-[hsl(var(--success))] border-[hsl(var(--success)/0.25)]',
    dot: 'bg-[hsl(var(--success))]',
  },
  terminated: {
    chip: 'bg-muted-foreground/10 text-muted-foreground border-muted-foreground/25',
    dot: 'bg-muted-foreground/60',
  },
  failed: {
    chip: 'bg-destructive/10 text-destructive border-destructive/25',
    dot: 'bg-destructive',
  },
  queued: {
    chip: 'bg-[hsl(var(--info)/0.08)] text-[hsl(var(--info))] border-[hsl(var(--info)/0.25)]',
    dot: 'bg-[hsl(var(--info))]',
  },
  backlog: {
    chip: 'bg-muted text-muted-foreground border-border',
    dot: 'bg-muted-foreground/50',
  },
};

function paletteFor(name: string) {
  const c = [
    'hsl(var(--primary))',
    'hsl(var(--agenda-2))',
    'hsl(var(--agenda-3))',
    'hsl(var(--agenda-4))',
    'hsl(var(--agenda-5))',
    'hsl(var(--agenda-6))',
    'hsl(var(--salmon-2))',
    'hsl(var(--success))',
  ];
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return c[h % c.length]!;
}

function fmtDur(s: number, number: Intl.NumberFormat) {
  if (!s) return '—';
  if (s < 60) return t('missionsPage.duration.seconds', { seconds: number.format(s) });
  if (s < 3600) {
    return t('missionsPage.duration.minutesSeconds', {
      minutes: number.format(Math.floor(s / 60)),
      seconds: number.format(s % 60),
    });
  }
  return t('missionsPage.duration.hoursMinutes', {
    hours: number.format(Math.floor(s / 3600)),
    minutes: number.format(Math.floor((s % 3600) / 60)),
  });
}

function fmtTime(ms: number, time: Intl.DateTimeFormat, dateTime: Intl.DateTimeFormat) {
  if (!ms) return '—';
  return (Date.now() - ms < 24 * 3600e3 ? time : dateTime).format(ms);
}

function mapStatus(s: string | undefined, running?: boolean): Row['status'] {
  if (running || s === 'running') return 'running';
  if (s === 'completed' || s === 'done') return 'done';
  if (s === 'terminated') return 'terminated';
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'queued') return 'queued';
  return 'backlog';
}

function shape(m: RawMission): Row {
  const ended = m.ended_at ?? null;
  const dur = ended
    ? Math.floor((ended - m.started_at) / 1000)
    : Math.floor((Date.now() - m.started_at) / 1000);
  return {
    id: m.id.slice(0, 8),
    fullId: m.id,
    title: missionDisplayTitle(m, '').slice(0, 200),
    agent: m.agent_name || '—',
    status: mapStatus(m.status, m.running),
    startedAt: m.started_at,
    duration: Math.max(0, dur),
    cost: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : null,
    tokIn: typeof m.tokens_in === 'number' ? m.tokens_in : null,
    tokOut: typeof m.tokens_out === 'number' ? m.tokens_out : null,
    events: m.event_count || 0,
    running: !!m.running,
    origin: isMissionOrigin(m.origin) ? m.origin : null,
    item: toMissionItem(m),
    projects: m.conversation_projects ?? [],
  };
}

type SortKey = 'started' | 'duration' | 'cost';

export function MissionsClient() {
  const locale = getLocale();
  const formats = useMemo(() => ({
    number: numberFormat(undefined, locale),
    compact: numberFormat({ notation: 'compact', maximumFractionDigits: 1 }, locale),
    cost: numberFormat({ style: 'currency', currency: 'USD', minimumFractionDigits: 3, maximumFractionDigits: 3 }, locale),
    totalCost: numberFormat({ style: 'currency', currency: 'USD' }, locale),
    percent: numberFormat({ style: 'percent', maximumFractionDigits: 0 }, locale),
    time: dateTimeFormat({ hour: '2-digit', minute: '2-digit' }, locale),
    dateTime: dateTimeFormat({ month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }, locale),
  }), [locale]);
  const [missions, setMissions] = useState<Row[]>([]);
  /** False until the first missions list answer: the count tiles must not show 0 yet. */
  const [missionsLoaded, setMissionsLoaded] = useState(false);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [filters, setFilters] = useState({
    agent: 'all',
    project: 'all',
    status: 'all',
    origin: 'all',
    search: '',
  });
  // The project filter opens on the cockpit's pick and follows it while the page is open; a change
  // made here stays here and never touches the cockpit.
  const board = useBoardPick();
  useEffect(() => {
    if (!board.ready) return;
    const project = board.pick ?? 'all';
    setFilters((f) => (f.project === project ? f : { ...f, project }));
  }, [board.ready, board.pick]);
  const projectMeta = useProjectMeta();
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({
    key: 'started',
    dir: -1,
  });
  const [selected, setSelected] = useState<Row | null>(null);
  const router = useRouter();
  // `?selected=<id>` is how Messages, Pipelines and the lineage links of the
  // detail panel point at one mission (TIM-0100).
  const deepLinked = useSearchParams()?.get('selected') ?? null;
  const [detailEvents, setDetailEvents] = useState<DetailEvent[]>([]);
  const [lineage, setLineage] = useState<Lineage | null>(null);
  const [tab, setTab] = useState<'timeline' | 'output' | 'logs' | 'trace'>('timeline');

  // The origin filters on the daemon, before its limit: the user's own
  // conversations are a small share of the latest 200 missions.
  const originRef = useRef(filters.origin);
  originRef.current = filters.origin;
  // So does the project: among the latest 200 missions of everything, a quiet project had none.
  const projectRef = useRef(filters.project);
  projectRef.current = filters.project;
  const fetchAll = useCallback(async () => {
    const origin = originRef.current;
    const project = projectRef.current;
    const qs = new URLSearchParams({ limit: '200' });
    if (origin !== 'all') qs.set('origin', origin);
    if (project !== 'all' && project !== NO_PROJECT) qs.set('project', project);
    try {
      const [mr, ar] = await Promise.all([
        fetch(`/api/ui/missions?${qs}`, { cache: 'no-store' }).then((r) =>
          r.ok ? r.json() : { missions: [] },
        ),
        fetch('/api/ui/agents', { cache: 'no-store' }).then((r) =>
          r.ok ? r.json() : { agents: [] },
        ),
      ]);
      // A poll started before the filter changed must not overwrite its result.
      if (origin !== originRef.current || project !== projectRef.current) return;
      const shaped = (mr.missions || []).map((m: RawMission) => shape(m));
      setMissions(shaped);
      setAgents(ar.agents || []);
      setMissionsLoaded(true);
    } catch {
      /* keep state */
    }
  }, []);

  useEffect(() => {
    fetchAll();
    const id = setInterval(fetchAll, 3000);
    return () => clearInterval(id);
  }, [fetchAll, filters.origin, filters.project]);

  const missionsRef = useRef(missions);
  missionsRef.current = missions;
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selected?.fullId ?? null;
  useEffect(() => {
    if (!deepLinked || selectedIdRef.current === deepLinked) return;
    const listed = missionsRef.current.find((m) => m.fullId === deepLinked);
    if (listed) {
      setSelected(listed);
      return;
    }
    // Not among the latest 200 (or hidden by the origin filter, or the list
    // has not loaded yet): the detail route answers for any mission.
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/ui/missions/${encodeURIComponent(deepLinked)}?view=status`, {
          cache: 'no-store',
        });
        if (cancelled) return;
        if (!r.ok) {
          toast.error(t('missionsPage.notFound', { id: deepLinked.slice(0, 8) }));
          router.replace('/missions', { scroll: false });
          return;
        }
        const d = (await r.json()) as RawMission;
        if (!cancelled) setSelected(shape(d));
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, [deepLinked, router]);

  // The URL mirrors the open panel, so a lineage link back to the mission
  // already in the address bar still changes it, and a reload reopens it.
  const select = useCallback(
    (row: Row | null) => {
      setSelected(row);
      router.replace(row ? `/missions?selected=${encodeURIComponent(row.fullId)}` : '/missions', {
        scroll: false,
      });
    },
    [router],
  );

  useEffect(() => {
    if (!selected) return;
    const fresh = missions.find((m) => m.fullId === selected.fullId);
    if (fresh) setSelected(fresh);
  }, [missions, selected]);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`/api/ui/missions/${selected.fullId}`, {
          cache: 'no-store',
        });
        if (!r.ok) return;
        const d = await r.json();
        if (!cancelled && Array.isArray(d.events)) setDetailEvents(d.events);
        if (!cancelled) {
          setLineage({
            parent_mission_id: d.parent_mission_id ?? null,
            parent_agent: d.parent_agent ?? null,
            task_id: d.task_id ?? null,
            routine_id: d.routine_id ?? null,
            children: Array.isArray(d.children) ? d.children : [],
          });
        }
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const agentProject = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const a of agents) m.set(a.name, a.project ?? null);
    return m;
  }, [agents]);

  // Every project, also one without an agent of its own: its work is a chat with the main agent.
  // The filter in effect is always among them, so the field never stands empty over a short list.
  const projectName = useCallback((slug: string) => projectMeta.get(slug)?.name || slug, [projectMeta]);
  const projects = useMemo(
    () => missionProjectChoices([...projectMeta.keys()], agents.map((a) => a.project), filters.project)
      .sort((a, b) => projectName(a).localeCompare(projectName(b))),
    [agents, projectMeta, filters.project, projectName],
  );

  // A project that no longer exists falls back to all projects, once both lists have answered.
  useEffect(() => {
    const p = filters.project;
    if (p === 'all' || p === NO_PROJECT || projectMeta.size === 0 || agents.length === 0) return;
    if (!projectMeta.has(p) && !agents.some((a) => a.project === p)) setFilters((f) => ({ ...f, project: 'all' }));
  }, [filters.project, projectMeta, agents]);

  const rows = useMemo(() => {
    const f = filters;
    const q = f.search.trim().toLowerCase();
    const filtered = missions.filter((m) => {
      if (f.agent !== 'all' && m.agent !== f.agent) return false;
      if (f.status !== 'all' && m.status !== f.status) return false;
      if (!missionInProject(f.project, agentProject.get(m.agent), m.projects)) return false;
      if (q) {
        if (
          !m.title.toLowerCase().includes(q) &&
          !m.id.includes(q) &&
          !m.fullId.includes(q)
        )
          return false;
      }
      return true;
    });
    filtered.sort((a, b) => {
      const ka =
        sort.key === 'started'
          ? a.startedAt
          : sort.key === 'duration'
            ? a.duration
            : (a.cost ?? -1);
      const kb =
        sort.key === 'started'
          ? b.startedAt
          : sort.key === 'duration'
            ? b.duration
            : (b.cost ?? -1);
      return (ka < kb ? -1 : ka > kb ? 1 : 0) * sort.dir;
    });
    return filtered;
  }, [missions, filters, sort, agentProject]);

  const stats = useMemo(() => {
    const done = missions.filter((m) => m.status === 'done').length;
    const terminated = missions.filter((m) => m.status === 'terminated').length;
    const failed = missions.filter((m) => m.status === 'failed').length;
    // The rate only covers TERMINAL missions (running/queued/backlog excluded).
    // `terminated` (normal end via reaper/kill) counts as a non-failure, same
    // as `done` — only `failed` (an actual problem) penalizes the rate.
    const terminal = done + terminated + failed;
    return {
      count: missions.length,
      cost: sumKnown(missions.map((m) => m.cost)),
      tok: sumKnown(missions.flatMap((m) => [m.tokIn, m.tokOut])),
      succ: terminal ? (done + terminated) / terminal : null,
      failed,
    };
  }, [missions]);

  function toggleSort(k: SortKey) {
    setSort((cur) => (cur.key === k ? { key: k, dir: (cur.dir * -1) as 1 | -1 } : { key: k, dir: -1 }));
  }

  async function killSelected() {
    if (!selected) return;
    const r = await fetch(`/api/ui/missions/${selected.fullId}`, { method: 'DELETE' });
    if (r.ok) {
      forgetChatMission(selected.fullId);
      toast.success(t('missionsPage.terminated'));
      fetchAll();
    } else {
      toast.error(t('missionsPage.terminateFailed', { status: r.status }));
    }
  }

  const mainAgent = useMemo(() => mainAgentOf(agents), [agents]);
  const finishedIds = useMemo(
    () => finishedMissionIds(
      rows.map((m) => ({ id: m.fullId, running: m.running, status: m.status, agent: m.agent })),
      mainAgent,
    ),
    [rows, mainAgent],
  );

  async function archiveAllFinished() {
    const count = finishedIds.length;
    if (count === 0) return;
    if (!(await confirmAction({
      title: t('missionsPage.archiveFinishedConfirm', { count }),
      confirmLabel: t('missionsPage.archiveFinished'),
    }))) return;
    const { ok, failed } = await archiveMissions(finishedIds);
    if (ok.length === 0) {
      toast.error(t('missionsPage.archiveFinishedFailed'));
      return;
    }
    for (const id of ok) forgetChatMission(id);
    void fetchAll();
    toast.success(t('missionsPage.archiveFinishedDone', { count: ok.length }), {
      action: {
        label: t('missionsPage.archiveFinishedUndo'),
        onClick: () => {
          void (async () => {
            const restored = await restoreMissions(ok);
            void fetchAll();
            if (restored.ok.length === 0) toast.error(t('missionsPage.archiveFinishedUndoFailed'));
            else toast.success(t('missionsPage.archiveFinishedUndone', { count: restored.ok.length }));
          })();
        },
      },
    });
    if (failed.length > 0) toast.error(t('missionsPage.archiveFinishedPartial', { failed: failed.length, ok: ok.length }));
  }

  return (
    // The scroller lives here (not in page.tsx) so it can be locked while the
    // detail sheet is open: the Radix scroll lock misses it on Electron/Windows (TIM-0100).
    <div
      className={cn(
        'relative z-[1] h-full overscroll-contain px-6 pb-8 pt-5',
        selected ? 'overflow-hidden' : 'overflow-auto',
      )}
    >
      <h1 className="text-[22px] font-semibold -tracking-[0.01em]">{t('missionsPage.title')}</h1>
      <p className="mt-1 text-[13px] text-muted-foreground">
        {t('missionsPage.description')}
      </p>
      <div className="mt-4 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t('missionsPage.title')} value={missionCountLabel(missionsLoaded, stats.count, (n) => formats.number.format(n))} />
        <Stat label={t('missionsPage.stats.totalCost')} value={stats.cost !== null ? formats.totalCost.format(stats.cost) : '—'} unit="USD" />
        <Stat label={t('missionsPage.stats.tokens')} value={stats.tok !== null ? formats.compact.format(stats.tok) : '—'} unit={t('missionsPage.stats.inOut')} />
        <Stat
          label={t('missionsPage.stats.successRate')}
          value={stats.succ === null ? '—' : formats.percent.format(stats.succ)}
          accent
          delta={stats.failed ? t('missionsPage.stats.failed', { count: stats.failed, formattedCount: formats.number.format(stats.failed) }) : t('missionsPage.stats.allGreen')}
          bad={stats.failed > 0}
        />
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2 rounded-t-xl bg-card px-3.5 py-3">
        <FilterField label={t('missionOrigin.label')}>
          <Select
            value={filters.origin}
            onValueChange={(v) => setFilters((f) => ({ ...f, origin: v }))}
          >
            <SelectTrigger className="h-7 border-0 bg-transparent px-1 text-[12.5px] focus:ring-0 focus:ring-offset-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('missionOrigin.all')}</SelectItem>
              {MISSION_ORIGIN_FILTERS.map((o) => (
                <SelectItem key={o} value={o}>
                  {t(`missionOrigin.${o}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FilterField>
        <FilterField label={t('missionsPage.filters.project')}>
          <Select
            value={filters.project}
            onValueChange={(v) => setFilters((f) => ({ ...f, project: v }))}
          >
            <SelectTrigger
              data-missions-project-filter={filters.project}
              // The cockpit's pick sets it without a click here: in effect, it has to catch the eye.
              className={cn(
                'h-7 border-0 bg-transparent px-1 text-[12.5px] focus:ring-0 focus:ring-offset-0',
                filters.project !== 'all' && 'rounded-md bg-primary/15 px-2 font-semibold',
              )}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('missionsPage.filters.all')}</SelectItem>
              {projects.map((p) => (
                <SelectItem key={p} value={p}>
                  {projectName(p)}
                </SelectItem>
              ))}
              <SelectItem value={NO_PROJECT}>{t('missionsPage.filters.noProject')}</SelectItem>
            </SelectContent>
          </Select>
        </FilterField>
        <FilterField label={t('missionsPage.filters.agent')}>
          <Select
            value={filters.agent}
            onValueChange={(v) => setFilters((f) => ({ ...f, agent: v }))}
          >
            <SelectTrigger className="h-7 border-0 bg-transparent px-1 text-[12.5px] focus:ring-0 focus:ring-offset-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('missionsPage.filters.all')}</SelectItem>
              {agents.map((a) => (
                <SelectItem key={a.name} value={a.name}>
                  {a.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FilterField>
        <FilterField label={t('missionsPage.filters.status')}>
          <Select
            value={filters.status}
            onValueChange={(v) => setFilters((f) => ({ ...f, status: v }))}
          >
            <SelectTrigger className="h-7 border-0 bg-transparent px-1 text-[12.5px] focus:ring-0 focus:ring-offset-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('missionsPage.filters.all')}</SelectItem>
              <SelectItem value="running">{t('missionsPage.status.running')}</SelectItem>
              <SelectItem value="done">{t('missionsPage.status.done')}</SelectItem>
              <SelectItem value="terminated">{t('missionsPage.status.terminated')}</SelectItem>
              <SelectItem value="failed">{t('missionsPage.status.failed')}</SelectItem>
              <SelectItem value="queued">{t('missionsPage.status.queued')}</SelectItem>
              <SelectItem value="backlog">{t('missionsPage.status.backlog')}</SelectItem>
            </SelectContent>
          </Select>
        </FilterField>
        <div className="flex items-center gap-1.5 rounded-lg border border-transparent bg-foreground/[0.05] px-2.5 py-1.5 text-[12.5px] focus-within:border-ring/60">
          <Search className="size-3.5 text-muted-foreground" />
          <input
            value={filters.search}
            onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
            placeholder={t('missionsPage.filters.search')}
            aria-label={t('missionsPage.filters.search')}
            className="border-0 bg-transparent text-[12.5px] outline-none placeholder:text-muted-foreground/70"
          />
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="h-8 text-muted-foreground"
          onClick={() =>
            setFilters({ agent: 'all', project: 'all', status: 'all', origin: 'all', search: '' })
          }
        >
          {t('missionsPage.filters.clear')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-8 text-muted-foreground"
          disabled={finishedIds.length === 0}
          onClick={() => { void archiveAllFinished(); }}
          data-archive-finished=""
        >
          {t('missionsPage.archiveFinished')}
          {finishedIds.length > 0 ? ` (${formats.number.format(finishedIds.length)})` : ''}
        </Button>
        <div className="flex-1" />
        <span className="tabular-nums text-[12px] text-muted-foreground">
          {missionsLoaded ? (
            <>
              <b className="font-medium text-foreground">{formats.number.format(rows.length)}</b>{' '}
              {t('missionsPage.missionCount', { count: rows.length })}
            </>
          ) : (
            <b className="font-medium text-foreground">…</b>
          )}
        </span>
      </div>

      <div className="overflow-x-auto rounded-b-xl bg-card">
        <table className="w-full border-separate border-spacing-0 text-[12.5px]">
          <thead>
            <tr>
              <Th>{t('missionsPage.table.id')}</Th>
              <Th>{t('missionsPage.table.title')}</Th>
              <Th>{t('missionsPage.filters.agent')}</Th>
              <Th onClick={() => toggleSort('started')} active={sort.key === 'started'} dir={sort.dir}>
                {t('missionsPage.table.started')}
              </Th>
              <Th
                onClick={() => toggleSort('duration')}
                active={sort.key === 'duration'}
                dir={sort.dir}
                right
              >
                {t('missionsPage.table.duration')}
              </Th>
              <Th onClick={() => toggleSort('cost')} active={sort.key === 'cost'} dir={sort.dir} right>
                {t('missionsPage.table.cost')}
              </Th>
              <Th right>{t('missionsPage.table.tokens')}</Th>
              <Th>{t('missionsPage.filters.status')}</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m, i) => (
              <tr
                key={m.fullId}
                onClick={() => select(m)}
                className={cn(
                  'cursor-pointer transition-colors',
                  // The stripe that guides the eye across a wide row; at 1.5%
                  // it vanished on the dark card, so dark takes twice that.
                  i % 2 === 1 && 'bg-foreground/[0.015] dark:bg-foreground/[0.03]',
                  'hover:bg-muted/40',
                  selected?.fullId === m.fullId &&
                    'bg-primary/10 shadow-[inset_2px_0_0_hsl(var(--primary))]',
                )}
              >
                <Td className="text-[11.5px] text-muted-foreground">{m.id}</Td>
                <Td className="max-w-[380px] truncate font-medium text-foreground">
                  {m.origin && <MissionOriginIcon origin={m.origin} className="mr-1.5 align-[-1px]" />}
                  {m.title}
                </Td>
                <Td>
                  <span className="inline-flex items-center gap-1.5 text-[11.5px]">
                    <span
                      className="size-2 rounded-sm"
                      style={{ background: paletteFor(m.agent) }}
                    />
                    {m.agent}
                    <ProjectBadge
                      project={agentProject.get(m.agent) ?? m.projects[0] ?? null}
                      size="xs"
                      withIcon={false}
                    />
                  </span>
                </Td>
                <Td className="tabular-nums text-[11.5px] text-muted-foreground">
                  {fmtTime(m.startedAt, formats.time, formats.dateTime)}
                </Td>
                <Td right className="tabular-nums text-[12px]">
                  {fmtDur(m.duration, formats.number)}
                </Td>
                <Td right className="tabular-nums text-[12px]">
                  {m.cost !== null ? formats.cost.format(m.cost) : '—'}
                </Td>
                <Td right className="tabular-nums text-[11.5px] text-muted-foreground">
                  <b className="font-medium text-foreground">{m.tokIn !== null ? formats.compact.format(m.tokIn) : '—'}</b>
                  <span className="mx-1 text-muted-foreground/40">/</span>
                  <b className="font-medium text-foreground">{m.tokOut !== null ? formats.compact.format(m.tokOut) : '—'}</b>
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1">
                    <StatusBadge status={m.status} />
                    <MissionBadgeSlot mission={m.item} />
                  </div>
                </Td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td
                  colSpan={8}
                  className="py-10 text-center text-[12.5px] text-muted-foreground/70"
                >
                  {t('missionsPage.empty')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <Sheet open={!!selected} onOpenChange={(o) => !o && select(null)}>
        <SheetContent side="right" className="w-[560px] max-w-[96vw] p-0 sm:max-w-[560px]">
          {selected && (
            <div className="flex h-full flex-col">
              <SheetHeader className="space-y-2 px-5 py-4 text-left">
                <div className="flex items-center gap-2">
                  <SheetTitle className="text-[15px]">{selected.title}</SheetTitle>
                </div>
                <SheetDescription className="flex flex-wrap items-center gap-2.5 tabular-nums text-[11.5px]">
                  {selected.origin && <MissionOriginIcon origin={selected.origin} />}
                  <span>{selected.id}</span>
                  <span className="text-muted-foreground/40">·</span>
                  <span>{selected.agent}</span>
                  <ProjectBadge
                    project={agentProject.get(selected.agent) ?? selected.projects[0] ?? null}
                    size="xs"
                  />
                  <span className="text-muted-foreground/40">·</span>
                  <span>
                    {fmtTime(selected.startedAt, formats.time, formats.dateTime)}
                    {selected.duration ? ` · ${fmtDur(selected.duration, formats.number)}` : ''}
                  </span>
                  <span className="ml-auto flex items-center gap-2">
                    <StatusBadge status={selected.status} />
                    <MissionBadgeSlot mission={selected.item} />
                    <Button
                      asChild
                      size="sm"
                      variant="outline"
                      className="h-7 gap-1 px-2 text-[11px]"
                    >
                      <ChatLink
                        href={chatHref(selected.agent, selected.fullId)}
                      >
                        {t('missionsPage.detail.openChat')}
                      </ChatLink>
                    </Button>
                    {selected.running && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={killSelected}
                        className="h-7 border-destructive/40 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                      >
                        <X className="mr-1 size-3" /> {t('missionsPage.detail.kill')}
                      </Button>
                    )}
                  </span>
                </SheetDescription>
              </SheetHeader>

              {lineage && (lineage.parent_mission_id || lineage.task_id || lineage.routine_id || lineage.children.length > 0) && (
                <div className="mx-5 mb-3 space-y-1.5 rounded-lg bg-muted/30 px-3 py-2.5 text-[11.5px]">
                  {lineage.parent_mission_id && (
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <span>{t('missionsPage.detail.spawnedBy')}</span>
                      <Link
                        href={`/missions?selected=${lineage.parent_mission_id}`}
                        className="tabular-nums text-primary hover:underline"
                      >
                        {lineage.parent_mission_id.slice(0, 8)}
                      </Link>
                      {lineage.parent_agent && (
                        <span className="text-muted-foreground/70">({lineage.parent_agent})</span>
                      )}
                    </div>
                  )}
                  {lineage.task_id && (
                    <div className="flex items-center gap-2 text-muted-foreground">
                      <span>{t('missionsPage.detail.task')}</span>
                      <Link
                        href={`/kanban?task=${lineage.task_id}`}
                        className="tabular-nums text-[hsl(var(--info))] hover:underline"
                      >
                        {lineage.task_id.slice(0, 8)}
                      </Link>
                    </div>
                  )}
                  {lineage.children.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                      <span>{t('missionsPage.detail.spawned', { count: lineage.children.length, formattedCount: formats.number.format(lineage.children.length) })}</span>
                      {lineage.children.slice(0, 6).map((c) => (
                        <Link
                          key={c.id}
                          href={`/missions?selected=${c.id}`}
                          className="tabular-nums text-primary hover:underline"
                          title={`${c.agent_name} · ${missionStatusLabel(c.status)}`}
                        >
                          {c.id.slice(0, 6)}
                        </Link>
                      ))}
                      {lineage.children.length > 6 && (
                        <span className="text-muted-foreground/70">+{formats.number.format(lineage.children.length - 6)}</span>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-4 gap-2.5 px-5 pb-3.5">
                <MiniKpi label={t('missionsPage.table.cost')} value={selected.cost !== null ? formats.cost.format(selected.cost) : '—'} />
                <MiniKpi label={t('missionsPage.detail.tokensIn')} value={selected.tokIn !== null ? formats.compact.format(selected.tokIn) : '—'} />
                <MiniKpi label={t('missionsPage.detail.tokensOut')} value={selected.tokOut !== null ? formats.compact.format(selected.tokOut) : '—'} />
                <MiniKpi label={t('missionsPage.detail.events')} value={formats.number.format(detailEvents.length || selected.events)} />
              </div>

              <Tabs
                value={tab}
                onValueChange={(v) => setTab(v as typeof tab)}
                className="flex min-h-0 flex-1 flex-col"
              >
                <TabsList className="h-auto justify-start gap-0 rounded-none bg-transparent px-5 py-0">
                  <DrawerTab value="timeline">{t('missionsPage.detail.timeline')}</DrawerTab>
                  <DrawerTab value="output">{t('missionsPage.detail.output')}</DrawerTab>
                  <DrawerTab value="logs">{t('missionsPage.detail.logs')}</DrawerTab>
                  <DrawerTab value="trace">{t('missionsPage.detail.trace')}</DrawerTab>
                </TabsList>
                <div className="flex-1 overflow-auto px-5 py-4">
                  <TabsContent value="timeline" className="m-0">
                    <Timeline events={detailEvents} />
                  </TabsContent>
                  <TabsContent value="output" className="m-0">
                    <Output events={detailEvents} />
                  </TabsContent>
                  <TabsContent value="logs" className="m-0">
                    <Logs events={detailEvents} agent={selected.agent} />
                  </TabsContent>
                  <TabsContent value="trace" className="m-0">
                    <MissionTrace missionId={selected.id} />
                  </TabsContent>
                </div>
              </Tabs>
            </div>
          )}
        </SheetContent>
      </Sheet>

    </div>
  );
}

function Stat({
  label,
  value,
  unit,
  accent,
  delta,
  bad,
}: {
  label: string;
  value: React.ReactNode;
  unit?: React.ReactNode;
  accent?: boolean;
  delta?: React.ReactNode;
  bad?: boolean;
}) {
  return (
    <div
      className={cn(
        // Surface contrast instead of an outline; the accented figure keeps
        // its warm gradient. Lighter in light mode, where the copper wash at
        // 8% met the beige island and the card's top edge melted into it.
        'rounded-xl bg-card px-4 py-3.5',
        accent && 'bg-gradient-to-b from-primary/[0.04] to-transparent dark:from-primary/[0.08]',
      )}
    >
      <div className="text-[12.5px] font-medium text-muted-foreground">
        {label}
      </div>
      <div
        className={cn(
          'mt-1.5 flex items-baseline gap-2 tabular-nums text-[24px] font-semibold',
          accent && 'text-primary',
        )}
      >
        <span>{value}</span>
        {unit && (
          <span className="font-sans text-xs font-medium text-muted-foreground">{unit}</span>
        )}
        {delta && (
          <span
            className={cn(
              'font-sans text-xs font-medium',
              bad ? 'text-[hsl(var(--warning))]' : 'text-[hsl(var(--success))]',
            )}
          >
            {delta}
          </span>
        )}
      </div>
    </div>
  );
}

function FilterField({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5 rounded-lg bg-foreground/[0.05] px-2 py-0.5">
      <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function Th({
  children,
  onClick,
  active,
  dir,
  right,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  active?: boolean;
  dir?: 1 | -1;
  right?: boolean;
}) {
  return (
    <th
      onClick={onClick}
      className={cn(
        'sticky top-0 z-[1] bg-card px-3 py-2.5 text-[12px] font-medium text-muted-foreground',
        right ? 'text-right' : 'text-left',
        onClick && 'cursor-pointer select-none hover:text-foreground',
        active && 'text-foreground',
      )}
    >
      {children}
      {active && <span className="ml-1.5 text-[9px] text-primary/60">{dir === -1 ? '▼' : '▲'}</span>}
    </th>
  );
}

function Td({
  children,
  className,
  right,
}: {
  children: React.ReactNode;
  className?: string;
  right?: boolean;
}) {
  return (
    <td
      className={cn(
        'px-3 py-2.5 align-middle',
        right && 'text-right',
        className,
      )}
    >
      {children}
    </td>
  );
}

function missionStatusLabel(status: string) {
  if (Object.hasOwn(STATUS_TONE, status)) return t(`missionsPage.status.${status}`);
  if (status === 'completed') return t('missionsPage.status.done');
  if (status === 'error') return t('missionsPage.status.failed');
  return status;
}

function StatusBadge({ status }: { status: Row['status'] }) {
  const tone = STATUS_TONE[status];
  return (
    <Badge
      variant="outline"
      // Tint-only like every other badge: the status colour fills, no rim.
      className={cn('gap-1.5 border font-normal', tone.chip, 'border-transparent')}
    >
      <span className={cn('size-1.5 rounded-full', tone.dot)} />
      {missionStatusLabel(status)}
    </Badge>
  );
}

function MiniKpi({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border bg-muted/30 px-2.5 py-2">
      <div className="text-[9.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 tabular-nums text-[14px]">{value}</div>
    </div>
  );
}

function DrawerTab({
  value,
  children,
}: {
  value: string;
  children: React.ReactNode;
}) {
  return (
    <TabsTrigger
      value={value}
      className="relative h-auto rounded-none border-0 bg-transparent px-3.5 py-2.5 text-[12.5px] data-[state=active]:bg-transparent data-[state=active]:text-primary data-[state=active]:shadow-none data-[state=active]:after:absolute data-[state=active]:after:inset-x-0 data-[state=active]:after:bottom-0 data-[state=active]:after:h-0.5 data-[state=active]:after:bg-primary"
    >
      {children}
    </TabsTrigger>
  );
}

function classifyEvent(t: string) {
  if (t === 'user') return 'user';
  if (t === 'result' || t === 'system') return 'stop';
  if (t === 'assistant') return 'post';
  if (t.includes('tool')) return 'pre';
  return 'post';
}

const KIND_DOT: Record<string, string> = {
  user: 'bg-[hsl(var(--info))]',
  pre: 'bg-[hsl(var(--info))]',
  post: 'bg-[hsl(var(--success))]',
  stop: 'bg-primary',
};

function isPayloadRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function assistantBlocks(payload: unknown): Record<string, unknown>[] {
  if (!isPayloadRecord(payload) || !isPayloadRecord(payload.message)) return [];
  const content: unknown = payload.message.content;
  return Array.isArray(content) ? content.filter(isPayloadRecord) : [];
}

function eventTypeLabel(type: string): string {
  switch (type) {
    case 'user':
    case 'assistant':
    case 'system':
    case 'result':
    case 'tool_use':
    case 'tool_result':
      return t(`missionsPage.eventType.${type}`);
    default:
      return type;
  }
}

function summarizePayload(p: unknown, formatCost?: Intl.NumberFormat): string {
  if (!isPayloadRecord(p)) return '';
  if (p.type === 'assistant') {
    return assistantBlocks(p)
      .map((b) => {
        if (b.type === 'text') return typeof b.text === 'string' ? b.text.slice(0, 200) : '';
        if (b.type === 'tool_use') {
          const name = typeof b.name === 'string' ? b.name : '';
          return formatCost ? t('missionsPage.detail.toolUse', { name }) : 'tool_use(' + name + ')';
        }
        const type = typeof b.type === 'string' ? b.type : '';
        return formatCost ? eventTypeLabel(type) : type;
      })
      .join(' · ');
  }
  if (p.type === 'result') {
    const cost = resultCost(p);
    if (cost === null) {
      return formatCost ? t('missionsPage.detail.resultUnknownCost') : 'result · cost=—';
    }
    return formatCost
      ? t('missionsPage.detail.resultCost', { cost: formatCost.format(cost) })
      : 'result · cost=$' + cost.toFixed(4);
  }
  const type = typeof p.type === 'string' ? p.type : '';
  if (typeof p.subtype === 'string' && p.subtype) return type + ':' + p.subtype;
  return formatCost ? eventTypeLabel(type) : type;
}

function Timeline({ events }: { events: DetailEvent[] }) {
  const locale = getLocale();
  const formats = useMemo(() => ({
    time: dateTimeFormat({ hour: '2-digit', minute: '2-digit', second: '2-digit' }, locale),
    cost: numberFormat({ style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4 }, locale),
  }), [locale]);
  if (!events.length) {
    return (
      <div className="rounded-lg border border-dashed border-border p-6 text-center text-[12px] text-muted-foreground/70">
        {t('missionsPage.detail.noTrace')}
      </div>
    );
  }
  return (
    <div className="relative pl-5 before:absolute before:bottom-1.5 before:left-[5px] before:top-1.5 before:w-px before:bg-border">
      {events.map((e, i) => {
        const kind = classifyEvent(e.type);
        return (
          <div
            key={i}
            className="relative py-1.5 pl-3.5 tabular-nums text-[12px] text-foreground/80"
          >
            <span
              className={cn(
                'absolute left-[-15px] top-[11px] size-1.5 rounded-full ring-2 ring-card',
                KIND_DOT[kind] || 'bg-muted-foreground',
              )}
            />
            <span className="mr-2.5 text-muted-foreground/50">
              {formats.time.format(e.timestamp)}
            </span>
            <span
              className={cn(
                'mr-2 font-medium',
                kind === 'user' && 'text-[hsl(var(--info))]',
                kind === 'pre' && 'text-[hsl(var(--info))]',
                kind === 'post' && 'text-[hsl(var(--success))]',
                kind === 'stop' && 'text-primary',
              )}
            >
              {eventTypeLabel(e.type)}
            </span>
            <span className="text-muted-foreground">{summarizePayload(e.payload, formats.cost)}</span>
          </div>
        );
      })}
    </div>
  );
}

function extractAssistantText(events: DetailEvent[]) {
  const out: string[] = [];
  for (const e of events) {
    if (e.type !== 'assistant') continue;
    for (const b of assistantBlocks(e.payload)) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text) out.push(b.text);
    }
  }
  return out.join('\n').trim();
}

function Output({ events }: { events: DetailEvent[] }) {
  const text = extractAssistantText(events);
  if (!text) {
    return (
      <p className="text-[13px] italic text-muted-foreground/70">
        {t('missionsPage.detail.noOutput')}
      </p>
    );
  }
  return (
    <pre className="whitespace-pre-wrap rounded-lg border border-border bg-muted/30 p-4 text-[12px] leading-relaxed text-foreground/90">
      {text}
    </pre>
  );
}

function Logs({ events, agent }: { events: DetailEvent[]; agent: string }) {
  if (!events.length) {
    return (
      <pre /* code-font: raw log lines */ className="rounded-lg border border-border bg-muted/30 p-4 font-mono text-[11.5px] text-muted-foreground/70">
        {t('missionsPage.detail.noLogs')}
      </pre>
    );
  }
  return (
    <pre /* code-font: raw JSON log lines */ className="whitespace-pre-wrap break-all rounded-lg border border-border bg-muted/30 p-4 font-mono text-[11.5px] leading-relaxed text-foreground/85">
      {events
        .map(
          (e) =>
            `{"t":"${new Date(e.timestamp).toTimeString().slice(0, 8)}", "ev":"${e.type}", "agent":"${agent}", "msg":"${summarizePayload(e.payload).replace(/"/g, '\\"')}"}`,
        )
        .join('\n')}
    </pre>
  );
}
