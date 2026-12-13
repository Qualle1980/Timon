/**
 * The clockwork's work plans (phase 3, 06/12/2026): before any worker starts,
 * the General writes a plan of 1-12 packages, each with 1-3 acceptance
 * criteria. The packages are ideas of the project's TO DO notebook, so they
 * show in the board's TO DO column and close only once their work landed.
 *
 * This is the clockwork's own small work plan. The dormant P13 General plan
 * system (`general_plans`, `/api/general/plans`, `TIMON_GENERAL` off) is a
 * separate thing and stays untouched.
 *
 * No approval by the person: a plan is visible at once, and the person may
 * strike a package. The General may add packages (with a reason) and strike
 * one with a reason; a running or finished package never changes. Ticking a
 * package by hand is impossible: its stage is read from its task chain
 * (`plan-stage.ts`), and only the closure of its idea makes it done.
 *
 * Writes: the General's own mission, a person with `kanban:write`, or the
 * operator's daemon token. Any other mission is refused: a worker never plans.
 */
import type express from 'express';
import type { Router } from 'express';
import { z } from 'zod';
import { dbApi, PLAN_ITEM_KINDS, planItemAssignment, type IntegrationRow, type PlanRow, type ProjectTodoRow } from '../../db.js';
import { forbidden, isMissionAuth, rejectIfDenied, requireAuth, viewerFromRequest } from '../../users/identity.js';
import { scopedDb, type ScopedDb } from '../../users/scoped-db.js';
import { apiError } from '../../api-error.js';
import { mainAgentName } from '../../main-agent.js';
import { isPlausibleGitRef } from '../../task-git.js';
import { createTaskFromBody } from './routes.js';
import { promoteTodoItem } from './todo-promote.js';
import { planItemView, planView, publishPlanChanged } from '../../plan-service.js';
import { requestPlanReportIfSettled, withPlanRecord } from '../../plan-report.js';
import { planBranchFor } from '../../plan-pr.js';
import { readProjectIntegration } from '../../project-integration.js';
import { integrationOfTask } from '../../chain-landing.js';
import { describeRouting, previewTaskRouting, resolveTaskLlm } from '../../dispatcher.js';
import { backendCatalog, catalogBackend, catalogClaimsModel } from '../../backends/index.js';
import { requestGeneralFreshOnProject } from '../../agent.js';

/** Packages in one plan, criteria in one package: small on purpose ("1 worker + 1 review"). */
export const PLAN_MAX_ITEMS = 12;
export const PLAN_MAX_CRITERIA = 3;
/** A criterion shorter than this cannot be checked by a reviewer. */
export const PLAN_CRITERION_MIN = 10;

const Criterion = z.string().trim().min(PLAN_CRITERION_MIN).max(500);
/** A local path in a text the pull request will show publicly. */
const LOCAL_PATH = /(?:^|[\s(`'"])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|mnt|tmp)\/)/;
/** Who the plan says builds the package: it goes into the pull request's first text, in public. */
const Assignment = z.object({
  worker: z.string().trim().min(1).max(200),
  backend: z.string().trim().min(1).max(100).optional(),
  model: z.string().trim().min(1).max(100).optional(),
  why: z.string().trim().min(5).max(500).refine((t) => !LOCAL_PATH.test(t), 'no local path: the pull request is public'),
}).strict();
const ItemSchema = z.object({
  text: z.string().trim().min(1).max(300),
  notes: z.string().max(8000).optional(),
  kind: z.enum(PLAN_ITEM_KINDS),
  acceptance: z.array(Criterion).min(1).max(PLAN_MAX_CRITERIA),
  base: z.string().trim().min(1).max(200).refine(isPlausibleGitRef, 'not a plausible git ref').optional(),
  assignment: Assignment.optional(),
}).strict().refine((item) => item.kind !== 'code' || !!item.base, { message: 'a code package needs its base', path: ['base'] });

const SubmitSchema = z.object({
  title: z.string().trim().min(1).max(200),
  project: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  goal: z.string().trim().max(2000).optional(),
  items: z.array(ItemSchema).min(1).max(PLAN_MAX_ITEMS),
  pr_confirmed: z.boolean().optional(),
}).strict();

const AddSchema = z.object({
  items: z.array(ItemSchema).min(1).max(PLAN_MAX_ITEMS),
  reason: z.string().trim().min(5).max(1000),
}).strict();
const StartSchema = z.object({
  agent_name: z.string().trim().min(1).max(200),
  priority: z.number().int().min(0).max(10).optional(),
  pr_confirmed: z.boolean().optional(),
}).strict();
const DropSchema = z.object({ reason: z.string().trim().min(5).max(1000) }).strict();
const ReportSchema = z.object({ report: z.string().trim().min(20).max(20000) }).strict();
const ListQuery = z.object({
  project: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
  state: z.enum(['open', 'closed']).optional(),
});
const PlanParam = z.string().uuid();
const TodoParam = z.coerce.number().int().positive();

function bodyInvalid(res: express.Response, error: z.ZodError): void {
  const issue = error.issues[0];
  const detail = issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid body';
  res.status(400).json(apiError('plan_body_invalid', detail, { detail }));
}

/**
 * Who may write a plan. A mission must be the General's own; a person or the
 * operator needs `kanban:write`. Answered once, true when the caller may go on.
 */
function mayWritePlans(req: express.Request, res: express.Response): boolean {
  const auth = requireAuth(req, res);
  if (!auth) return false;
  if (isMissionAuth(auth)) {
    const mission = scopedDb(viewerFromRequest(req)).getMission(auth.missionId!);
    const general = mainAgentName();
    if (!mission || !general || mission.agent_name.toLowerCase() !== general.toLowerCase()) {
      forbidden(req, res, {
        kind: 'denied',
        reason: 'only the General writes the work plan',
        hint: 'A worker works on the package it was started for; the General plans and starts packages.',
      });
      return false;
    }
    return true;
  }
  return !rejectIfDenied(req, res, 'kanban:write');
}

/** Reading: any signed-in caller within its owner scope; a person or token needs `kanban:read`. */
function mayReadPlans(req: express.Request, res: express.Response): boolean {
  const auth = requireAuth(req, res);
  if (!auth) return false;
  if (isMissionAuth(auth)) return true;
  return !rejectIfDenied(req, res, 'kanban:read');
}

/** The plan and the package named by the path, as this caller may see them. */
function planAndItem(req: express.Request, res: express.Response): { plan: PlanRow; item: ProjectTodoRow } | null {
  const id = PlanParam.safeParse(req.params.id);
  const todoId = TodoParam.safeParse(req.params.todoId);
  const scope = scopedDb(viewerFromRequest(req));
  const plan = id.success ? scope.getPlan(id.data) : undefined;
  if (!plan) { res.status(404).json(apiError('plan_not_found', 'Plan not found.')); return null; }
  const item = todoId.success ? scope.getProjectTodo(todoId.data) : undefined;
  if (!item || item.plan_id !== plan.id) {
    res.status(404).json(apiError('plan_item_not_found', 'This plan has no such package.'));
    return null;
  }
  return { plan, item };
}

/**
 * A project on pull-request mode makes every plan open a branch and a pull
 * request on the owner's remote. An agent can land there without noticing
 * (a project it created used to turn pr mode on by itself), so a plan or a
 * package start in such a project needs `pr_confirmed: true`, which only the
 * owner's own OK may set (the app proxies, a person, set it themselves).
 * Answered once, true when the request was refused.
 */
function refusePrModeUnconfirmed(project: string, confirmed: boolean | undefined, res: express.Response): boolean {
  if (confirmed === true) return false;
  let mode: string;
  try { mode = readProjectIntegration(project).integration.mode; } catch { return false; }
  if (mode !== 'pr') return false;
  res.status(409).json(apiError(
    'plan_pr_mode_unconfirmed',
    `project ${project} is on pull-request mode: set pr_confirmed only with the owner's explicit OK, otherwise run project_integration_set with reset: true`,
    { project },
  ));
  return true;
}

function refuseClosedPlan(plan: PlanRow, res: express.Response): boolean {
  if (plan.state === 'open') return false;
  res.status(409).json(apiError('plan_closed', 'The plan is closed: start a new plan for more work.'));
  return true;
}

/**
 * The closed integration of a package waiting in `integrate`, when nothing of
 * its chain can still run: the plan's pull request was closed without a merge
 * (the poller's `markIntegrationClosed`), so the work will never land.
 */
function closedPlanIntegration(item: ProjectTodoRow, scope: ScopedDb): IntegrationRow | undefined {
  const root = item.promoted_task_id ? scope.getTask(item.promoted_task_id) : undefined;
  if (!root) return undefined;
  const active = dbApi.listVerificationChain(root.id).concat(root)
    .some((t) => t.status === 'PENDING' || t.status === 'IN_PROGRESS');
  if (active) return undefined;
  const integration = integrationOfTask(root);
  return integration?.state === 'closed' ? integration : undefined;
}

/** The author of a package: the calling agent, else the person (`user`), as the notebook signs it. */
function authorOf(req: express.Request): string {
  return req.header('X-TIMON-Agent') ?? 'user';
}

export function registerPlanRoutes(app: Router): void {
  app.post('/api/plans', (req, res) => {
    if (!mayWritePlans(req, res)) return;
    const parsed = SubmitSchema.safeParse(req.body ?? {});
    if (!parsed.success) { bodyInvalid(res, parsed.error); return; }
    const body = parsed.data;
    if (!dbApi.getProjectRow(body.project)) {
      res.status(400).json(apiError('plan_project_unknown', `project "${body.project}" does not exist`, { project: body.project }));
      return;
    }
    if (refusePrModeUnconfirmed(body.project, body.pr_confirmed, res)) return;
    const auth = req.auth;
    const scope = scopedDb(viewerFromRequest(req));
    // First plan of this project: may start a fresh General session when its context is already large.
    const firstPlanForProject = scope.listPlans(body.project).length === 0;
    const { plan, items } = scope.createPlanWithItems({
      project: body.project,
      title: body.title,
      goal: body.goal ?? null,
      createdByMission: isMissionAuth(auth) ? auth!.missionId! : null,
      author: authorOf(req),
      items: body.items,
    });
    publishPlanChanged(plan);
    if (firstPlanForProject) {
      try { requestGeneralFreshOnProject(body.project); } catch (err) {
        console.warn(`[plans] fresh-on-project for ${body.project}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    res.status(201).json({ plan: planView(plan, items) });
  });

  app.get('/api/plans', (req, res) => {
    if (!mayReadPlans(req, res)) return;
    const query = ListQuery.safeParse(req.query);
    if (!query.success) { bodyInvalid(res, query.error); return; }
    const scope = scopedDb(viewerFromRequest(req));
    const plans = scope.listPlans(query.data.project ?? null, query.data.state);
    res.json({ plans: plans.map((p) => planView(p, scope.listPlanItems(p.id))) });
  });

  app.get('/api/plans/:id', (req, res) => {
    if (!mayReadPlans(req, res)) return;
    const id = PlanParam.safeParse(req.params.id);
    const scope = scopedDb(viewerFromRequest(req));
    const plan = id.success ? scope.getPlan(id.data) : undefined;
    if (!plan) { res.status(404).json(apiError('plan_not_found', 'Plan not found.')); return; }
    const view = planView(plan, scope.listPlanItems(plan.id));
    res.json({ plan: view, items: view.items });
  });

  /** More packages at the end of an open plan, each addition with its reason. */
  app.post('/api/plans/:id/items', (req, res) => {
    if (!mayWritePlans(req, res)) return;
    const id = PlanParam.safeParse(req.params.id);
    const scope = scopedDb(viewerFromRequest(req));
    const plan = id.success ? scope.getPlan(id.data) : undefined;
    if (!plan) { res.status(404).json(apiError('plan_not_found', 'Plan not found.')); return; }
    if (refuseClosedPlan(plan, res)) return;
    const parsed = AddSchema.safeParse(req.body ?? {});
    if (!parsed.success) { bodyInvalid(res, parsed.error); return; }
    const existing = scope.listPlanItems(plan.id).length;
    if (existing + parsed.data.items.length > PLAN_MAX_ITEMS) {
      res.status(409).json(apiError('plan_too_many_items', `a plan holds at most ${PLAN_MAX_ITEMS} packages: start a new plan`, { max: PLAN_MAX_ITEMS }));
      return;
    }
    const note = `Added to the plan: ${parsed.data.reason}`;
    for (const item of parsed.data.items) {
      dbApi.appendPlanItem(plan.id, { ...item, notes: item.notes ? `${item.notes}\n\n${note}` : note }, authorOf(req));
    }
    const fresh = scope.getPlan(plan.id) ?? plan;
    publishPlanChanged(fresh);
    res.status(201).json({ plan: planView(fresh, scope.listPlanItems(plan.id)) });
  });

  /**
   * Start one package: its task is created through the path of `POST /api/tasks`
   * (every guard included), carrying the package's idea and its criteria.
   */
  app.post('/api/plans/:id/items/:todoId/start', (req, res) => {
    if (!mayWritePlans(req, res)) return;
    const found = planAndItem(req, res);
    if (!found) return;
    const { plan, item } = found;
    if (refuseClosedPlan(plan, res)) return;
    const parsed = StartSchema.safeParse(req.body ?? {});
    if (!parsed.success) { bodyInvalid(res, parsed.error); return; }
    if (refusePrModeUnconfirmed(plan.project, parsed.data.pr_confirmed, res)) return;
    if (item.drop_reason) {
      res.status(409).json(apiError('plan_item_dropped', `package #${item.id} was struck: ${item.drop_reason}`, { id: String(item.id) }));
      return;
    }
    if (item.promoted_task_id) {
      res.status(409).json({
        ...apiError('plan_item_already_started', `package #${item.id} already runs as task ${item.promoted_task_id}`, { id: String(item.id) }),
        task_id: item.promoted_task_id,
      });
      return;
    }
    if (item.status === 'done') {
      res.status(409).json(apiError('plan_item_closed', `package #${item.id} is closed`, { id: String(item.id) }));
      return;
    }
    const kind = item.kind ?? 'code';
    // In a project that lands through pull requests, every code package goes to
    // the plan's one branch (one pull request per plan): the package's own base
    // names the target there, which a job never starts from.
    let base = item.base ?? null;
    if (kind === 'code') {
      const landing = planBranchFor(plan);
      if (landing.kind === 'refused') {
        res.status(409).json(apiError('plan_item_branch_unavailable', `package #${item.id} cannot start: ${landing.reason}`, { detail: landing.reason }));
        return;
      }
      if (landing.kind === 'pr') base = landing.branch;
    }
    // The plan's chosen LLM rides on the task: without a model the assignment
    // changes nothing (role / agent config decide). With backend+model, the
    // pair must belong to the catalogue — same rule as kanban_add.
    const assignment = planItemAssignment(item);
    const llmOverrides: { backend_override?: string; model_override?: string } = {};
    if (assignment?.model) {
      llmOverrides.model_override = assignment.model;
      if (assignment.backend) {
        if (!catalogBackend(assignment.backend)) {
          res.status(400).json(apiError(
            'plan_assignment_llm_invalid',
            `package #${item.id}: unknown backend "${assignment.backend}" `
              + `(available: ${backendCatalog().map((b) => b.id).join(' | ')})`,
            { detail: `unknown backend "${assignment.backend}"` },
          ));
          return;
        }
        if (!catalogClaimsModel(assignment.backend, assignment.model)) {
          res.status(400).json(apiError(
            'plan_assignment_llm_invalid',
            `package #${item.id}: model ${assignment.model} is not in the catalogue of backend ${assignment.backend}`,
            { detail: `model ${assignment.model} is not in the catalogue of backend ${assignment.backend}` },
          ));
          return;
        }
        llmOverrides.backend_override = assignment.backend;
      }
    }
    const outcome = promoteTodoItem(item, viewerFromRequest(req), plan.project, (spec) => createTaskFromBody(req, {
      title: spec.title,
      description: spec.description,
      agent_name: parsed.data.agent_name,
      type: kind,
      // A code package always goes through its review: the full pipeline.
      ...(kind === 'code' ? { pipeline: 'full' } : {}),
      ...(base ? { base } : {}),
      ...(parsed.data.priority !== undefined ? { priority: parsed.data.priority } : {}),
      project: plan.project,
      todo_id: spec.todoId,
      ...llmOverrides,
    }));
    if (!outcome.ok) { res.status(outcome.status).json(outcome.json); return; }
    publishPlanChanged(plan);
    const scope = scopedDb(viewerFromRequest(req));
    const fresh = scope.getProjectTodo(item.id) ?? item;
    const runsAs = runsAsOf(scope, (outcome.task as { id?: unknown } | undefined)?.id, parsed.data.agent_name);
    res.status(201).json({ task: outcome.task, item: planItemView(fresh), ...(runsAs ? { runs_as: runsAs } : {}) });
  });

  /** Strike a package that is not running, with its reason (named in the closing report). */
  app.post('/api/plans/:id/items/:todoId/drop', (req, res) => {
    if (!mayWritePlans(req, res)) return;
    const found = planAndItem(req, res);
    if (!found) return;
    const { plan, item } = found;
    if (refuseClosedPlan(plan, res)) return;
    const parsed = DropSchema.safeParse(req.body ?? {});
    if (!parsed.success) { bodyInvalid(res, parsed.error); return; }
    const view = planItemView(item);
    if (view.stage === 'done' || view.stage === 'dropped') {
      res.status(409).json(apiError('plan_item_closed', `package #${item.id} is closed`, { id: String(item.id) }));
      return;
    }
    const closedPr = view.stage === 'integrate' ? closedPlanIntegration(item, scopedDb(viewerFromRequest(req))) : undefined;
    if (view.stage !== 'todo' && view.stage !== 'stuck' && !closedPr) {
      // in_progress / review / rework: strike when no worker runs (every card
      // PENDING, BLOCKED or DONE). Same chain as closeStruckPackageChain.
      const startedWaiting = view.stage === 'in_progress' || view.stage === 'review' || view.stage === 'rework';
      const roots = new Set<string>(dbApi.listTasksByTodo(item.id).map((t) => t.id));
      if (item.promoted_task_id) roots.add(item.promoted_task_id);
      let workerRunning = false;
      for (const rootId of roots) {
        if (dbApi.listVerificationChain(rootId).some((t) => t.status === 'IN_PROGRESS')) {
          workerRunning = true;
          break;
        }
      }
      if (!startedWaiting || workerRunning) {
        res.status(409).json(apiError('plan_item_running', `package #${item.id} is running (${view.stage}): stop its work first`, {
          id: String(item.id), stage: view.stage,
        }));
        return;
      }
    }
    const dropped = dbApi.dropPlanItem(item.id, parsed.data.reason) ?? item;
    // Its chain goes with it: a blocked review or a waiting card stayed on the board.
    const chain = dbApi.closeStruckPackageChain(item.id, parsed.data.reason);
    if (chain.running.length) {
      console.warn(`[plans] package #${item.id} struck: task(s) ${chain.running.map((id) => id.slice(0, 8)).join(', ')} still running, left as they are`);
    }
    // A commit still waiting for the closed pull request has nowhere to go.
    if (closedPr?.publish_pending_sha) dbApi.clearIntegrationPublishPending(closedPr.id, closedPr.publish_pending_sha);
    publishPlanChanged(plan);
    // The last open package struck: the plan has settled, the General reports.
    requestPlanReportIfSettled(plan.id);
    res.json({ item: planItemView(dropped) });
  });

  /** The General's closing report: it names every package, then the plan closes. */
  app.post('/api/plans/:id/report', (req, res) => {
    if (!mayWritePlans(req, res)) return;
    const id = PlanParam.safeParse(req.params.id);
    const scope = scopedDb(viewerFromRequest(req));
    const plan = id.success ? scope.getPlan(id.data) : undefined;
    if (!plan) { res.status(404).json(apiError('plan_not_found', 'Plan not found.')); return; }
    if (refuseClosedPlan(plan, res)) return;
    const parsed = ReportSchema.safeParse(req.body ?? {});
    if (!parsed.success) { bodyInvalid(res, parsed.error); return; }
    const view = planView(plan, scope.listPlanItems(plan.id));
    if (!view.summary.settled) {
      res.status(409).json(apiError('plan_not_settled', 'packages are still moving: report once every package is done, struck or stuck'));
      return;
    }
    const report = parsed.data.report;
    const missing = view.items.filter((i) => !reportNames(report, i));
    if (missing.length > 0) {
      const ids = missing.map((i) => `#${i.id}`).join(', ');
      res.status(409).json(apiError('plan_report_incomplete', `the report does not name every package: ${ids}`, { missing: ids }));
      return;
    }
    // The detail tables stay on record with the report, out of the General's chat.
    const closed = dbApi.setPlanReport(plan.id, withPlanRecord(report, view.items)) ?? plan;
    publishPlanChanged(closed);
    res.json({ plan: planView(closed, scope.listPlanItems(plan.id)) });
  });
}

/** A package is named by its number (`#12`) or its exact title. */
export function reportNames(report: string, item: Pick<ProjectTodoRow, 'id' | 'text'>): boolean {
  if (new RegExp(`#${item.id}(?!\\d)`).test(report)) return true;
  return report.toLowerCase().includes(item.text.trim().toLowerCase());
}

/**
 * Who really runs a started package when it is not the agent the General named (Testlauf
 * 09/12/2026, T-2): a role pinned in roles.json took a package meant for another worker, and
 * the General told the person the wrong worker built it. Null when the named agent runs it.
 */
function runsAsOf(scope: ScopedDb, taskId: unknown, named: string): { agent: string; backend: string; model: string | null; why: string } | null {
  if (typeof taskId !== 'string') return null;
  try {
    const task = scope.getTask(taskId);
    if (!task) return null;
    const routing = previewTaskRouting(task);
    if (routing.agent.toLowerCase() === named.toLowerCase()) return null;
    const llm = resolveTaskLlm(task, undefined, routing.agent);
    return { agent: routing.agent, backend: llm.backend, model: llm.model, why: describeRouting(named, routing) };
  } catch {
    return null;
  }
}
