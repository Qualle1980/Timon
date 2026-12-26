/**
 * The end of a work plan (phase 3): once every package is done or struck, or
 * the rest hangs (stuck), the daemon asks the General ONCE for its closing
 * report, `PLAN-REPORT <id>`, naming every package. `plan_report` (route
 * `POST /api/plans/:id/report`) stores the report only when it names every
 * package, with the plan's record (review, merge, times, builders) below it,
 * then closes the plan.
 *
 * Once, durably: `plans.report_requested_at` is set BEFORE the General is
 * woken, so neither a restart nor the next closure asks twice.
 *
 * This is the clockwork's own plan (table `plans`). The dormant P13 General
 * plan system (`general_plans`, `TIMON_GENERAL` off) is a separate thing.
 */
import { dbApi, type MissionRow, type PlanRow, type TaskRow } from './db.js';
import { planView, planItemOfTask, type PlanItemView } from './plan-service.js';
import { mainAgentName } from './main-agent.js';
import { sendDaemonRecap } from './wake.js';
import { bus, type BusEvent } from './bus.js';
import { parseReviewDecision } from './review-verdict.js';

/** The table cells of one package: stage, the review that judged it, the merge. */
function packageRow(item: PlanItemView): string {
  const chain = item.task_id ? dbApi.listVerificationChain(item.task_id) : [];
  const latest = (type: string): TaskRow | undefined => chain
    .filter((t) => t.type === type && t.status === 'DONE')
    .sort((a, b) => b.iteration - a.iteration || b.updated_at - a.updated_at)[0];
  const review = latest('review');
  const merge = latest('merge');
  const reviewCell = review ? `\`${review.id}\`${review.reviewed_commit_sha ? ` @ ${review.reviewed_commit_sha.slice(0, 12)}` : ''}` : '-';
  const mergeCell = merge?.merged_commit_sha ? merge.merged_commit_sha.slice(0, 12) : '-';
  const open = item.stage === 'done' ? '' : (item.drop_reason ?? item.reason ?? '');
  const cell = (text: string) => text.replace(/\|/g, '/').replace(/\s+/g, ' ').trim() || '-';
  return `| #${item.id} | ${cell(item.text)} | ${item.stage} | ${reviewCell} | ${mergeCell} | ${cell(open)} |`;
}

/** What the stamps say a package took, in milliseconds; null = not measured. */
export interface PackageTimes {
  /** Sum of the code runs of every round. */
  build: number | null;
  /** Sum of the review runs. */
  review: number | null;
  /** Code rounds the chain went through. */
  rounds: number | null;
  /** First run of the chain to its merge, or to its last run without a merge. */
  total: number | null;
  totalUntil: 'merge' | 'last run' | null;
}

/**
 * The measured times of one package, from its chain and the missions that ran
 * it. Livetest 06/12/2026: asked for the duration of each part, the General
 * estimated them although the stamps were there. A value the stamps cannot
 * prove (a run still going, a task that started without a recorded mission)
 * stays null instead of being extrapolated.
 */
export function packageTimes(chain: readonly TaskRow[], missionsOf: (taskId: string) => readonly MissionRow[]): PackageTimes {
  const runs = new Map(chain.map((t) => [t.id, missionsOf(t.id)]));
  const sumRuns = (type: string): number | null => {
    const tasks = chain.filter((t) => t.type === type);
    let total = 0;
    let measured = false;
    for (const task of tasks) {
      const missions = runs.get(task.id) ?? [];
      // Started but no run on record: part of the time is missing.
      if (missions.length === 0) {
        if (task.started_at != null) return null;
        continue;
      }
      for (const m of missions) {
        if (m.ended_at == null) return null;
        total += Math.max(0, m.ended_at - m.started_at);
        measured = true;
      }
    }
    return measured ? total : null;
  };
  const code = chain.filter((t) => t.type === 'code');
  const rounds = code.length > 0 ? Math.max(...code.map((t) => t.iteration)) : null;
  const all = [...runs.values()].flat();
  const start = all.length > 0 ? Math.min(...all.map((m) => m.started_at)) : null;
  const merge = chain
    .filter((t) => t.type === 'merge' && t.status === 'DONE')
    .sort((a, b) => b.updated_at - a.updated_at)[0];
  let end: number | null = null;
  let totalUntil: PackageTimes['totalUntil'] = null;
  if (merge) {
    end = merge.updated_at;
    totalUntil = 'merge';
  } else if (all.length > 0 && all.every((m) => m.ended_at != null)
    && chain.every((t) => t.status !== 'PENDING' && t.status !== 'IN_PROGRESS')) {
    end = Math.max(...all.map((m) => m.ended_at as number));
    totalUntil = 'last run';
  }
  const total = start != null && end != null && end >= start ? end - start : null;
  return { build: sumRuns('code'), review: sumRuns('review'), rounds, total, totalUntil: total == null ? null : totalUntil };
}

/** 73 000 ms -> `1:13`, an hour and more -> `1:02:05`. */
function clock(ms: number | null): string {
  if (ms == null) return 'not measured';
  const s = Math.round(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** The measured-times row of one package. */
function timesRow(item: PlanItemView): string {
  const chain = item.task_id ? dbApi.listVerificationChain(item.task_id) : [];
  const times = packageTimes(chain, (id) => dbApi.listMissionsByTask(id));
  const total = times.total == null ? 'not measured' : `${clock(times.total)} to ${times.totalUntil}`;
  return `| #${item.id} | ${clock(times.build)} | ${clock(times.review)} | ${times.rounds ?? 'not measured'} | ${total} |`;
}

/**
 * Who the plan said builds the package, and who its code runs really were
 * (G4, the maintainer 07/12/2026: the wish goes into the pull request, what ran into the
 * report). A run's model is only known when it was set for that mission; else
 * it ran on its agent's own setting, and the row says so rather than guessing.
 */
function whoRow(item: PlanItemView): string {
  const planned = item.assignment
    ? `${item.assignment.worker}${item.assignment.model ? ` (${item.assignment.model})` : ''}`
    : 'not planned';
  const chain = item.task_id ? dbApi.listVerificationChain(item.task_id) : [];
  const ran = new Set<string>();
  for (const task of chain.filter((t) => t.type === 'code')) {
    for (const m of dbApi.listMissionsByTask(task.id)) {
      ran.add(`${m.agent_name} (${m.model_override ?? 'agent\'s default model'})`);
    }
  }
  return `| #${item.id} | ${planned} | ${ran.size > 0 ? [...ran].join(', ') : 'no code run'} |`;
}

/**
 * The plan's record: every package with its review and merge, the measured
 * times, and who built it. Stored with the General's report (`withPlanRecord`),
 * so the board keeps the full data; never sent into the General's chat (the maintainer,
 * 09/12/2026: no detail tables in the General chat, the data stays on record).
 */
export function planReportRecord(items: readonly PlanItemView[]): string {
  return [
    `| Package | Title | Stage | Review @ commit | Merge commit | Why open |`,
    `|---|---|---|---|---|---|`,
    ...items.map(packageRow),
    ``,
    `Measured times, read from TIMON's own task and run stamps (minutes:seconds); "not measured" is not estimated.`,
    ``,
    `| Package | Build (code runs) | Review (review runs) | Rounds | Total (first run to merge or last run) |`,
    `|---|---|---|---|---|`,
    ...items.map(timesRow),
    ``,
    `Who built each package: what the plan said, and the code runs on record.`,
    ``,
    `| Package | Planned | Ran |`,
    `|---|---|---|`,
    ...items.map(whoRow),
    ...decisionsSection(items),
  ].join('\n');
}

/**
 * The reviews the General settled (`review_decide`), with its decision and reason: a review is
 * advice and the General has the final word, so that word stays on the plan's record.
 */
function decisionsSection(items: readonly PlanItemView[]): string[] {
  const cell = (text: string) => text.replace(/\|/g, '/').replace(/\s+/g, ' ').trim() || '-';
  const rows: string[] = [];
  for (const item of items) {
    const chain = item.task_id ? dbApi.listVerificationChain(item.task_id) : [];
    for (const review of chain.filter((t) => t.type === 'review')) {
      const decided = parseReviewDecision(review.review_decision);
      if (!decided) continue;
      const what = decided.decision === 'accept' ? 'accepted' : 'sent back';
      rows.push(`| #${item.id} | \`${review.id}\` (round ${review.iteration}) | ${what} by ${cell(decided.by)} | ${cell(decided.reason)} |`);
    }
  }
  if (rows.length === 0) return [];
  return [
    ``,
    `Reviews the General decided: the review is advice, the General's decision and reason are final.`,
    ``,
    `| Package | Review | Decision | Reason |`,
    `|---|---|---|---|`,
    ...rows,
  ];
}

/** The General's report with the plan's record below it, as the plan stores it. */
export function withPlanRecord(report: string, items: readonly PlanItemView[]): string {
  return `${report.trimEnd()}\n\n## Record (written by TIMON)\n\n${planReportRecord(items)}`;
}

/** One line per package for the request: number, title, and a stage that is not done. */
function packageLine(item: PlanItemView): string {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const why = item.stage === 'done' ? '' : flat(item.drop_reason ?? item.reason ?? '');
  const open = item.stage === 'done' ? '' : ` (${item.stage}${why ? `: ${why.length > 120 ? `${why.slice(0, 119)}…` : why}` : ''})`;
  // The last review decision of the package, so the report can name it with its reason.
  const chain = item.task_id ? dbApi.listVerificationChain(item.task_id) : [];
  const decided = chain.filter((t) => t.type === 'review')
    .map((t) => parseReviewDecision(t.review_decision))
    .filter((d): d is NonNullable<typeof d> => d !== null)
    .sort((a, b) => b.at - a.at)[0];
  const reason = decided ? flat(decided.reason) : '';
  const decision = decided
    ? ` [review ${decided.decision === 'accept' ? 'accepted' : 'sent back'} by the General: ${reason.length > 120 ? `${reason.slice(0, 119)}…` : reason}]`
    : '';
  return `- #${item.id} ${flat(item.text)}${open}${decision}`;
}

/** The request the General reads: what to write, and the packages to name. */
export function planReportRequest(plan: PlanRow, items: readonly PlanItemView[]): string {
  return [
    `PLAN-REPORT ${plan.id}`,
    ``,
    `Your work plan "${plan.title}" (project \`${plan.project}\`) has settled. Write the closing report with plan_report:`,
    `one sentence per package below, named by its number: what was delivered, or why it stopped. No tables:`,
    `TIMON stores the reviews, commits, measured times and builders with the report itself. The plan closes with it.`,
    `Then tell the person in the chat, in two or three plain sentences, what was delivered and what stays open.`,
    ``,
    ...items.map(packageLine),
  ].join('\n');
}

/**
 * Ask the General for the closing report if the plan has settled and was not
 * asked yet. Returns whether it asked.
 */
export function requestPlanReportIfSettled(planId: string): boolean {
  const plan = dbApi.getPlan(planId);
  if (!plan || plan.state !== 'open' || plan.report_requested_at) return false;
  const view = planView(plan, dbApi.listPlanItems(plan.id));
  if (!view.summary.settled) return false;
  const general = mainAgentName();
  // No General seated: nobody could write the report, ask once one is.
  if (!general) return false;
  if (!dbApi.markPlanReportRequested(plan.id)) return false;
  const creator = plan.created_by_mission ? dbApi.getMission(plan.created_by_mission) : undefined;
  const toMission = creator && creator.agent_name.toLowerCase() === general.toLowerCase() ? creator.id : null;
  sendDaemonRecap(general, `PLAN-REPORT ${plan.id}: ${plan.title}`, planReportRequest(plan, view.items), {
    toMission,
    ownerUserId: plan.owner_user_id,
    fields: { wake_reason: 'plan_report', plan_id: plan.id },
  });
  console.log(`[plans] plan ${plan.id} settled (${view.summary.done} done, ${view.summary.dropped} struck, ${view.summary.stuck} stuck) → closing report asked`);
  return true;
}

/** Same, from any task of the plan's chains; anything else is ignored. */
export function requestPlanReportForTask(task: TaskRow): boolean {
  const found = planItemOfTask(task);
  return found ? requestPlanReportIfSettled(found.plan.id) : false;
}

/**
 * Watches what can settle a plan: a package closed by the daemon (`todo_done`,
 * from every closure path: the chain, a landing, a merge marked by the person)
 * and a task that blocked (its package hangs). Returns the stop.
 */
export function watchPlanSettling(): () => void {
  const onEvent = (ev: BusEvent) => {
    let check: (() => boolean) | null = null;
    if (ev.kind === 'todo_done') {
      const { todoId } = ev;
      check = () => {
        const planId = dbApi.getProjectTodo(todoId)?.plan_id;
        return planId ? requestPlanReportIfSettled(planId) : false;
      };
    } else if (ev.kind === 'task_blocked') {
      const { taskId } = ev;
      check = () => {
        const task = dbApi.getTask(taskId);
        return task ? requestPlanReportForTask(task) : false;
      };
    }
    if (!check) return;
    const run = check;
    // Off the write that published the event.
    setImmediate(() => {
      try { run(); } catch (err) {
        console.warn(`[plans] closing report check failed: ${(err as Error).message}`);
      }
    });
  };
  bus.on('event', onEvent);
  return () => void bus.off('event', onEvent);
}
