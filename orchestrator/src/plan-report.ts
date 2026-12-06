/**
 * The end of a work plan (phase 3): once every package is done or struck, or
 * the rest hangs (stuck), the daemon asks the General ONCE for its closing
 * report, `PLAN-REPORT <id>`, with a table of every package. `plan_report`
 * (route `POST /api/plans/:id/report`) stores the report only when it names
 * every package, then closes the plan.
 *
 * Once, durably: `plans.report_requested_at` is set BEFORE the General is
 * woken, so neither a restart nor the next closure asks twice.
 *
 * This is the clockwork's own plan (table `plans`). The dormant P13 General
 * plan system (`general_plans`, `TIMON_GENERAL` off) is a separate thing.
 */
import { dbApi, type PlanRow, type TaskRow } from './db.js';
import { planView, planItemOfTask, type PlanItemView } from './plan-service.js';
import { mainAgentName } from './main-agent.js';
import { sendDaemonRecap } from './wake.js';
import { bus, type BusEvent } from './bus.js';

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

/** The request the General reads: what to write, and the table to start from. */
export function planReportRequest(plan: PlanRow, items: readonly PlanItemView[]): string {
  return [
    `PLAN-REPORT ${plan.id}`,
    ``,
    `Your work plan "${plan.title}" (project \`${plan.project}\`) has settled: nothing in it moves on its own any more.`,
    `Write the closing report with plan_report: name EVERY package below by its number, say what was delivered`,
    `and with which evidence, and for each package not done why it stopped. The plan closes with the report.`,
    `Then tell the person in the chat, in two or three plain sentences, what was delivered and what stays open`,
    `(their board shows the full report): this is the end of the plan, not a question.`,
    ``,
    `| Package | Title | Stage | Review @ commit | Merge commit | Why open |`,
    `|---|---|---|---|---|---|`,
    ...items.map(packageRow),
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
