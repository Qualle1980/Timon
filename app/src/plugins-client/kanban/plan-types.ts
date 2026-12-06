/**
 * Mirror of `/api/plans` (daemon plan routes). Fields absent from an older
 * daemon must stay optional so the board keeps working without a plan view.
 */

/** Derived stage of one plan package (never stored; computed on each read). */
export type PlanItemStage =
  | 'todo'
  | 'in_progress'
  | 'review'
  | 'rework'
  | 'integrate'
  | 'done'
  | 'stuck'
  | 'dropped';

export type PlanItemKind = 'code' | 'research' | 'doc' | 'chore';

export type PlanState = 'open' | 'closed';

/** One package inside a plan (`project_todo` row with plan fields). */
export type PlanItem = {
  id: number;
  text: string;
  plan_id: string;
  plan_pos: number;
  /** 1–3 acceptance criteria; absent or empty on an older row. */
  acceptance?: string[] | null;
  kind?: PlanItemKind | null;
  /** Code packages carry the base branch / brief the worker starts from. */
  base?: string | null;
  status: 'open' | 'done' | 'promoted';
  promoted_task_id?: string | null;
  stage?: PlanItemStage;
  round?: number | null;
  max_rounds?: number | null;
  waiting_on?: string | null;
  reason?: string | null;
  /** Open draft / ready PR for this package or its plan; absent when none. */
  pr_url?: string | null;
  pr_number?: number | null;
  /** Who is working the package right now (agent name); absent when idle. */
  worker?: string | null;
};

export type Plan = {
  id: string;
  project: string;
  title: string;
  goal?: string | null;
  state: PlanState;
  report?: string | null;
  report_requested_at?: number | null;
  created_at: number;
  updated_at: number;
  closed_at?: number | null;
  items?: PlanItem[];
};

export type PlanListResponse = {
  plans?: Plan[];
};

export type PlanDetailResponse = {
  plan?: Plan;
  items?: PlanItem[];
};

/** Body of `POST /api/plans`. */
export type PlanSubmitBody = {
  title: string;
  project: string;
  goal?: string;
  items: Array<{
    text: string;
    acceptance: string[];
    kind: PlanItemKind;
    base?: string;
  }>;
};

/** How many open `todo`-stage packages the General next-widget shows. */
export const PLAN_NEXT_LIMIT = 3;

/** Open packages still at stage `todo`, in plan order, capped at `limit`. */
export function nextTodoItems(items: readonly PlanItem[], limit = PLAN_NEXT_LIMIT): PlanItem[] {
  return items
    .filter((item) => (item.stage ?? 'todo') === 'todo' && item.status !== 'done')
    .slice()
    .sort((a, b) => a.plan_pos - b.plan_pos)
    .slice(0, limit);
}

/** Done count over packages that are `done` or `dropped`. */
export function planProgress(items: readonly PlanItem[]): { done: number; total: number } {
  const total = items.length;
  const done = items.filter((item) => item.stage === 'done' || item.stage === 'dropped' || item.status === 'done').length;
  return { done, total };
}

export type PlanNextLoad =
  | { kind: 'empty' }
  /** No open plan; the last closed one with its closing report (plan 6.7: the person sees it). */
  | { kind: 'closed'; plan: Plan; report: string }
  | {
    kind: 'ready'; plan: Plan; next: PlanItem[]; done: number; total: number; more: number;
    /** Every package settled and the daemon asked the General for its closing report. */
    reporting: boolean;
  };

/** What the General "next packages" widget shows for a plans list. */
export function planNextLoad(plans: readonly Plan[]): PlanNextLoad {
  const plan = plans.find((p) => p.state === 'open') ?? null;
  if (!plan) {
    const last = plans
      .filter((p) => p.state === 'closed' && typeof p.report === 'string' && p.report.trim() !== '')
      .sort((a, b) => (b.closed_at ?? b.updated_at) - (a.closed_at ?? a.updated_at))[0];
    return last ? { kind: 'closed', plan: last, report: last.report!.trim() } : { kind: 'empty' };
  }
  const items = plan.items ?? [];
  const next = nextTodoItems(items, PLAN_NEXT_LIMIT);
  const { done, total } = planProgress(items);
  const todoCount = items.filter((i) => (i.stage ?? 'todo') === 'todo' && i.status !== 'done').length;
  return {
    kind: 'ready',
    plan,
    next,
    done,
    total,
    more: Math.max(0, todoCount - next.length),
    reporting: typeof plan.report_requested_at === 'number' && plan.report_requested_at > 0,
  };
}
