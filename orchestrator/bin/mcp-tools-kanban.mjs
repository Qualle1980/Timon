/**
 * MCP tools mirroring the CLI commands around the Kanban: `task get`,
 * `task attach`, `series … clear`, `worktree`, `pr open`, `pipeline`, `routine`.
 */

const enc = encodeURIComponent;
const series_id = { type: 'string', description: 'Series id; defaults to THIS mission\'s series.' };
const group = { type: 'string', minLength: 1, maxLength: 60, description: 'Group of volets of the series plan; omitted = the series-wide rule.' };
const TASK_TYPES = ['code', 'review', 'merge', 'research', 'doc', 'chore'];
const id = (what) => ({ type: 'string', description: `${what} id.` });
/**
 * Copied onto every task the routine opens: a task starts with zero MCP server
 * by default, so an agent outside any project role needs them to reach its tools.
 */
const ROUTINE_EXTRAS = {
  extra_mcp_servers: {
    type: ['array', 'null'], items: { type: 'string' },
    description: 'MCP server ids given to every task this routine opens (see mcp_server_list); [] or null clears. From a mission, no stdio server the agent does not already hold.',
  },
  extra_skills: {
    type: ['array', 'null'], items: { type: 'string' },
    description: 'Skill ids injected into every task this routine opens; [] or null clears. From a mission, no skill whose `allowed-tools` the agent does not already hold.',
  },
  extra_allowed_tools: {
    type: ['array', 'null'], items: { type: 'string' },
    description: 'Tool patterns pre-allowed for every task this routine opens; [] or null clears. From a mission, only tools the agent already holds.',
  },
};
const ROUTINE_EXTRA_KEYS = Object.keys(ROUTINE_EXTRAS);

export const tools = [
  {
    name: 'kanban_get',
    title: 'Read a Kanban task',
    description:
      'Reads one Kanban task as a short summary (id, title, status, type, agent, verdict, truncated done comment, branch, sha, iteration, project; CLI `timon task get`). '
      + 'Pass `full: true` for every field including description and attachments. '
      + 'A running task whose mission waits on an Allow / Deny card or a question carries `pending_permission` (tool, since, time left).',
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Task'),
        full: { type: 'boolean', description: 'When true, return every task field instead of the short summary.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'kanban_attach_series',
    title: 'Attach a task chain to a series',
    description:
      'Attaches a task and its whole chain (the root it comes from, its reviews, merge, doc and repair iterations) ' +
      'to a series and its current pilot (CLI `timon task attach`). For a chain created outside a mission ' +
      '(a `curl`, the board): without a series its returns reach no pilot and its reviews ignore the series roles. ' +
      'A task created with `kanban_add` or `timon task create` from inside a mission already belongs to its series.',
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Task (any task of the chain)'),
        series_id: { type: 'string', description: 'Series id, or the id of the mission piloting it; defaults to THIS mission (`current`).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'task_integrate',
    title: 'Integrate a reviewed task branch',
    description:
      'General only (CLI `timon task integrate`): opens the person\'s merge card and returns waiting_for_person; MERGE-ANSWER wakes you; on yes the daemon merges --no-ff, CAS-moves the base, closes with the sha. '
      + 'Conflict leaves the task blocked — worker updates the branch, then call again. IS the question: do not ask first. '
      + 'Answer `{ sha, published, note }` (+ waiting/error); `full: true` for the raw body.',
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Merge task'),
        summary: {
          type: 'string',
          maxLength: 1200,
          description: 'For the person, in plain words: what lands, the checks you ran yourself with their results, your recommendation. No tables, no commit hashes.',
        },
        full: { type: 'boolean', description: 'When true, return the raw integrate response instead of the short summary.' },
      },
      required: ['id', 'summary'],
    },
  },
  {
    name: 'review_decide',
    title: 'Decide a review',
    description:
      'General only: a review is advice, you decide. `accept` sends the reviewed commit to merge as on a pass (drops a waiting correction); '
      + '`send_back` starts the next round with your `instructions`, past the round cap too. The reason goes on record and into the plan report.',
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Review task'),
        decision: { type: 'string', enum: ['accept', 'send_back'] },
        reason: { type: 'string', minLength: 10, maxLength: 2000, description: 'Why, in one or two sentences: what real use the findings do or do not touch.' },
        instructions: { type: 'string', maxLength: 8000, description: 'For send_back: exact instructions for the coder.' },
      },
      required: ['id', 'decision', 'reason'],
    },
  },
  // The clockwork's work plan (phase 3): only the General plans; ordinary missions never see these.
  {
    name: 'plan_submit',
    title: 'Submit a work plan',
    description:
      'Before any worker starts, write the plan of the job: 1-12 packages, each with 1-3 checkable acceptance criteria '
      + '(at least 10 characters; the review judges each one). A `code` package names its git `base`. The packages appear '
      + 'at once in the project\'s TO DO column; no approval is needed. Start them one by one with `plan_item_start`. '
      + 'With `plan_id` and `reason`: add packages to an open plan instead.',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: { type: 'string', description: 'Add to this open plan instead of creating one (needs `reason`).' },
        reason: { type: 'string', minLength: 5, description: 'Why packages are added to an existing plan.' },
        title: { type: 'string', description: 'Short title of the plan (new plan only).' },
        project: { type: 'string', description: 'Project slug (new plan only).' },
        goal: { type: 'string', description: 'What the whole plan achieves (new plan only).' },
        pr_confirmed: { type: 'boolean', description: 'Set true ONLY with the owner\'s explicit OK, when the project is on pull-request mode (new plan only). Without it the daemon refuses with plan_pr_mode_unconfirmed; the alternative is project_integration_set with reset: true.' },
        items: {
          type: 'array', minItems: 1, maxItems: 12,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Title of the package.' },
              notes: { type: 'string', description: 'The brief for the worker (markdown).' },
              kind: { type: 'string', enum: ['code', 'research', 'doc', 'chore'] },
              acceptance: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', minLength: 10 } },
              base: { type: 'string', description: 'Git base branch; required for `code`.' },
              assignment: {
                type: 'object',
                description: 'Who you plan to build it: worker, backend, model, and why. Written into the plan\'s pull request (public: no local paths). '
                  + 'When you name a model (and its backend), plan_item_start puts them on the task as backend_override/model_override.',
                properties: {
                  worker: { type: 'string', description: 'The agent you will start it with (plan_item_start agent_name).' },
                  backend: { type: 'string', description: 'LLM backend id from backends_list (e.g. "codex"); with model, becomes the task\'s backend_override.' },
                  model: { type: 'string', description: 'Model slug from backends_list (e.g. "gpt-6.2-astra"); becomes the task\'s model_override.' },
                  why: { type: 'string', minLength: 5, description: 'Why this worker and model fit the package.' },
                },
                required: ['worker', 'why'],
              },
            },
            required: ['text', 'kind', 'acceptance'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'plan_get',
    title: 'Read a work plan',
    description: 'Reads a plan as a short summary (id, title, project, state, stage counts, one line per package). '
      + 'Pass `full: true` for the complete plan body with briefs and acceptance. Without `id`: the open plans of `project` as the same short list.',
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Plan'),
        project: { type: 'string', description: 'Project slug, to list its open plans.' },
        full: { type: 'boolean', description: 'When true with `id`, return the complete plan body instead of the short summary.' },
      },
    },
  },
  {
    name: 'plan_item_start',
    title: 'Start a plan package',
    description: 'Starts one package of a plan: its task is created with the package\'s brief and acceptance criteria, a code '
      + 'package always with its review. The only way to give a worker work while you lead: a task without a package is refused.',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: id('Plan'),
        item_id: { type: 'integer', description: 'Package id (`id` of the item in plan_get).' },
        agent_name: { type: 'string', description: 'Agent that runs the task.' },
        priority: { type: 'integer', minimum: 0, maximum: 10 },
        pr_confirmed: { type: 'boolean', description: 'Set true ONLY with the owner\'s explicit OK, when the project is on pull-request mode (the package would open a branch and a pull request). Without it the daemon refuses with plan_pr_mode_unconfirmed; the alternative is project_integration_set with reset: true.' },
      },
      required: ['plan_id', 'item_id', 'agent_name'],
    },
  },
  {
    name: 'plan_item_drop',
    title: 'Strike a plan package',
    description: 'Strikes a package no worker is running on (to do, stuck, or started with only waiting cards), with the reason you will name in the closing report. '
      + 'Stop a package first only when a card is in progress; a done one never changes. Nobody ticks a package done: the daemon does, once its work landed.',
    inputSchema: {
      type: 'object',
      properties: { plan_id: id('Plan'), item_id: { type: 'integer' }, reason: { type: 'string', minLength: 5 } },
      required: ['plan_id', 'item_id', 'reason'],
    },
  },
  {
    name: 'plan_report',
    title: 'Close a plan with its report',
    description: 'The closing report of a plan, asked for by PLAN-REPORT once nothing moves any more. Name every package '
      + '(`#<id>` or its title) with its outcome: review and merge for code, your evidence for research, docs and chores, '
      + 'the reason for a struck or stuck one. Then the plan closes. '
      + 'Default answer is `{ id, state }`; pass `full: true` for the raw plan body.',
    inputSchema: {
      type: 'object',
      properties: {
        plan_id: id('Plan'),
        report: { type: 'string', minLength: 20 },
        full: { type: 'boolean', description: 'When true, return the raw plan response instead of `{ id, state }`.' },
      },
      required: ['plan_id', 'report'],
    },
  },
  {
    name: 'series_fallback_clear',
    title: 'Clear a series fallback',
    description: 'Removes the fallback rule of one scope for a series (CLI `timon series fallback clear`).',
    inputSchema: {
      type: 'object',
      properties: { scope: { type: 'string', description: 'orchestrator, code, review, merge, doc, chore or *.' }, group, series_id },
      required: ['scope'],
    },
  },
  {
    name: 'series_role_clear',
    title: 'Clear a series role choice',
    description: 'Removes the role choice of one scope for a series, so project roles apply again (CLI `timon series role clear`).',
    inputSchema: {
      type: 'object',
      properties: { scope: { type: 'string', description: 'code, review, merge, research, doc or chore.' }, group, series_id },
      required: ['scope'],
    },
  },
  {
    name: 'worktree_info',
    title: 'Read a task worktree',
    description: 'Shows the worktree, branch, base branch and merged sha of a code task (CLI `timon worktree info`).',
    inputSchema: { type: 'object', properties: { task_id: id('Task') }, required: ['task_id'] },
  },
  {
    name: 'worktree_create',
    title: 'Create a task worktree',
    description: 'Force-creates the git worktree of a task (the dispatcher already does it for `code` tasks). CLI `timon worktree create`.',
    inputSchema: {
      type: 'object',
      properties: { task_id: id('Task'), base: { type: 'string', description: 'Base branch of the worktree.' } },
      required: ['task_id'],
    },
  },
  {
    name: 'worktree_dispose',
    title: 'Dispose of a task worktree',
    description:
      'Unmounts a task\'s worktree and deletes its local branch (CLI `timon worktree dispose`). ' +
      'Only for a DONE task whose worktree is clean and whose HEAD is merged: anything else is refused and kept.',
    inputSchema: {
      type: 'object',
      properties: { task_id: id('Task'), force: { type: 'boolean', description: 'Ignored, kept for older callers: a removal is never forced.' } },
      required: ['task_id'],
    },
  },
  {
    name: 'pr_open',
    title: 'Open a job\'s pull request',
    description:
      'Opens the pull request of a Kanban job whose project lands through pull requests (CLI `timon pr open`). ' +
      'The daemon checks first, and pushes nothing if one check fails: gh signs in as the project\'s account, the remote ' +
      'pushes to the expected URL, every commit has the repository\'s identity, no task id or TODO number in a commit ' +
      'message, the title or the body, no ignored file (docs/) in the diff, the repository\'s public tree check passes, ' +
      'and a branch already pushed only moves forward (never forced). Then it pushes the integration branch and opens ' +
      'the pull request. A sec/ branch (embargo) is always refused. Title and body in English, without attribution. ' +
      'Needs projects:manage.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'A task of the job, or its series id.' },
        title: { type: 'string', description: 'Title of the pull request.' },
        body: { type: 'string', description: 'Description of the pull request (markdown).' },
      },
      required: ['id', 'title'],
    },
  },
  {
    name: 'pr_land',
    title: 'Land a job kept on its branch',
    description:
      'Lands a Kanban job whose plan kept its work on its branch (CLI `timon pr land`). In a project that merges ' +
      'locally, the daemon merges the branch into the local target: a fast-forward, else a merge commit written by git ' +
      'without a working tree; a conflict is refused with its files, never resolved; when the target is checked out, ' +
      'its working directory must be clean. In a project that lands through pull requests, it opens the job\'s pull ' +
      'request with the checks of `pr_open` (a title is then required); when its previous pull request was closed ' +
      'without a merge, it opens a new one. The job\'s ideas close and its doc task is ' +
      'created once the branch is in the target. Refused while a task of the job still waits or runs. A second call ' +
      'answers that the job already landed. Needs projects:manage.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The job\'s id (Jobs widget, `/api/kanban/landings`), or its series id when it has one job.' },
        title: { type: 'string', description: 'Pull request projects: title of the pull request.' },
        body: { type: 'string', description: 'Pull request projects: description (markdown).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'pr_branch',
    title: 'Prepare a sequential job\'s branch',
    description:
      'For a job coded in a mission (`kanban_plan` modes sequential-here / sequential-new-mission) whose project lands ' +
      'through pull requests (CLI `timon pr branch`): the daemon cuts the job\'s integration branch from the remote\'s ' +
      'target (never from the local one, never checked out), records it for the series, and returns a worktree of your ' +
      'own, detached on its tip. Code and commit only there, then move the branch by reference. Run the command ' +
      '`kanban_plan` gave, with its branch name. Needs kanban:write.',
    inputSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string', description: 'The integration branch the plan named (`feat/<topic>`).' },
        series_id: { type: 'string', description: 'Series id, or the id of the mission piloting it; defaults to THIS mission (`current`).' },
      },
      required: ['branch'],
    },
  },
  { name: 'pipeline_list', title: 'List pipelines', description: 'Lists the multi-agent pipeline templates (CLI `timon pipeline list`).', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'pipeline_get',
    title: 'Read a pipeline',
    description: 'Reads one pipeline template (CLI `timon pipeline get`).',
    inputSchema: { type: 'object', properties: { id: id('Pipeline') }, required: ['id'] },
  },
  {
    name: 'pipeline_create',
    title: 'Create a pipeline',
    description: 'Creates a pipeline template (CLI `timon pipeline create`). `definition` is `{ steps: [...] }`.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        definition: { type: 'object', description: 'The pipeline definition: { steps: [...] }.' },
      },
      required: ['name', 'definition'],
    },
  },
  {
    name: 'pipeline_run',
    title: 'Run a pipeline',
    description: 'Runs a pipeline; it produces Kanban tasks (CLI `timon pipeline run`). Follow it with pipeline_run_status.',
    inputSchema: {
      type: 'object',
      properties: { id: id('Pipeline'), input: { type: 'object', description: 'Input of the run.' } },
      required: ['id'],
    },
  },
  {
    name: 'pipeline_run_status',
    title: 'Read a pipeline run',
    description: 'State of a pipeline run (CLI `timon pipeline run-status`).',
    inputSchema: { type: 'object', properties: { run_id: id('Run') }, required: ['run_id'] },
  },
  {
    name: 'pipeline_delete',
    title: 'Delete a pipeline',
    description: 'Deletes a pipeline template (CLI `timon pipeline delete`).',
    inputSchema: { type: 'object', properties: { id: id('Pipeline') }, required: ['id'] },
  },
  { name: 'routine_list', title: 'List routines', description: 'Lists the routines: a cron expression that creates a Kanban task on each tick (CLI `timon routine list`).', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'routine_create',
    title: 'Create a routine',
    description: 'Creates a routine (CLI `timon routine create`): each due tick creates a Kanban task for `agent_name`. ' +
      'Created by you, it is SAVED SWITCHED OFF: it runs only once the user switches it on in the Triggers page — tell them. ' +
      'You cannot switch a routine on, and changing what an enabled one does switches it off.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        agent_name: { type: 'string' },
        cron: { type: 'string', description: 'Cron expression.' },
        prompt: { type: 'string', description: 'Brief of the task created at each tick.' },
        task_type: { type: 'string', enum: TASK_TYPES },
        project: { type: 'string', description: 'Project slug.' },
        enabled: { type: 'boolean', description: 'Default true; ignored from an agent (always switched off).' },
        ...ROUTINE_EXTRAS,
      },
      required: ['name', 'agent_name', 'cron', 'prompt'],
    },
  },
  {
    name: 'routine_update',
    title: 'Edit a routine',
    description: 'Edits a routine (CLI `timon routine update`); pass only what changes. `project: null` detaches it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Routine'),
        name: { type: 'string' },
        agent_name: { type: 'string' },
        cron: { type: 'string' },
        prompt: { type: 'string' },
        task_type: { type: 'string', enum: TASK_TYPES },
        project: { type: ['string', 'null'] },
        enabled: { type: 'boolean' },
        ...ROUTINE_EXTRAS,
      },
      required: ['id'],
    },
  },
  {
    name: 'routine_delete',
    title: 'Delete a routine',
    description: 'Deletes a routine (CLI `timon routine delete`).',
    inputSchema: { type: 'object', properties: { id: id('Routine') }, required: ['id'] },
  },
];

/** Stages a plan package can stand at (`planItemView.stage`); used for compact counts. */
const PLAN_ITEM_STAGES = ['todo', 'in_progress', 'review', 'rework', 'integrate', 'done', 'stuck', 'dropped'];
const PLAN_TITLE_MAX = 80;
const PLAN_REASON_MAX = 160;

/** Counts of packages per `stage` from a plan view's items. */
function stageCounts(items) {
  const counts = Object.fromEntries(PLAN_ITEM_STAGES.map((s) => [s, 0]));
  for (const it of items ?? []) {
    const s = it?.stage;
    if (typeof s === 'string' && Object.prototype.hasOwnProperty.call(counts, s)) counts[s] += 1;
    else if (typeof s === 'string') counts[s] = (counts[s] ?? 0) + 1;
  }
  return counts;
}

/**
 * One package line for the General: id, short title, stage as `state`, task/worker
 * when set, drop_reason when struck, review round, what it waits on and why, its pull
 * request number. Source fields are `planItemView` (`text`, `stage`, …).
 */
function compactPlanItem(item) {
  if (!item || typeof item !== 'object') return item;
  const title = String(item.text ?? '').slice(0, PLAN_TITLE_MAX);
  const out = { id: item.id, title, state: item.stage };
  if (item.task_id) out.task_id = item.task_id;
  const worker = item.worker ?? (item.assignment && typeof item.assignment === 'object' ? item.assignment.worker : null);
  if (worker) out.worker = worker;
  if (item.drop_reason) out.drop_reason = item.drop_reason;
  // Why a package waits and where it stands stay in: the General acts on them.
  if (item.round != null) out.round = item.round;
  if (item.waiting_on) out.waiting_on = item.waiting_on;
  if (item.reason) out.reason = String(item.reason).slice(0, PLAN_REASON_MAX);
  if (item.pr_number != null) out.pr_number = item.pr_number;
  return out;
}

/** Compact plan for plan_submit / plan_get: meta, stage counts, one line per package. */
function compactPlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const items = Array.isArray(plan.items) ? plan.items : [];
  return {
    id: plan.id,
    title: plan.title,
    project: plan.project,
    state: plan.state,
    counts: stageCounts(items),
    items: items.map(compactPlanItem),
  };
}

/** Compact list entry (no package lines) for plan_get without id. */
function compactPlanListEntry(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const items = Array.isArray(plan.items) ? plan.items : [];
  return {
    id: plan.id,
    title: plan.title,
    project: plan.project,
    state: plan.state,
    counts: stageCounts(items),
  };
}

/** plan_item_start / plan_item_drop: changed item plus plan id/state and counts. */
function compactPlanChange(plan, item) {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  return {
    plan_id: plan?.id,
    state: plan?.state,
    counts: stageCounts(items),
    item: compactPlanItem(item),
  };
}

const DONE_COMMENT_MAX = 1500;
const DONE_COMMENT_MARKER = '… (full: true for all)';

/** Verdict line from a review done_comment (`verdict: pass` …), when present. */
function verdictOf(task) {
  if (typeof task?.verdict === 'string' && task.verdict) return task.verdict;
  const line = String(task?.done_comment ?? '').split(/\r?\n/, 1)[0] ?? '';
  const m = /^verdict:\s*(\S+)/i.exec(line.trim());
  return m ? m[1] : undefined;
}

/** Drop null/empty; keep only the short kanban_get fields. */
function compactKanbanTask(task) {
  if (!task || typeof task !== 'object') return task;
  const out = {};
  const put = (key, value) => {
    if (value === undefined || value === null || value === '') return;
    out[key] = value;
  };
  put('id', task.id);
  put('title', task.title);
  put('status', task.status);
  put('type', task.type ?? task.kind);
  put('agent', task.agent_name ?? task.agent);
  put('verdict', verdictOf(task));
  if (typeof task.done_comment === 'string' && task.done_comment) {
    out.done_comment = task.done_comment.length > DONE_COMMENT_MAX
      ? `${task.done_comment.slice(0, DONE_COMMENT_MAX).trimEnd()}${DONE_COMMENT_MARKER}`
      : task.done_comment;
  }
  put('branch', task.branch_name ?? task.branch);
  put('sha', task.merged_commit_sha ?? task.reviewed_commit_sha ?? task.sha);
  if (task.iteration != null) out.iteration = task.iteration;
  put('project', task.project);
  // The honest stage of a chain (routes.ts chainStageFields): the General decides on it.
  put('chain_stage', task.chain_stage);
  if (task.round != null) out.round = task.round;
  if (task.max_rounds != null) out.max_rounds = task.max_rounds;
  put('plan', task.plan);
  put('landing_state', task.landing_state);
  if (typeof task.blocked_reason === 'string' && task.blocked_reason) {
    out.blocked_reason = task.blocked_reason.length > DONE_COMMENT_MAX
      ? `${task.blocked_reason.slice(0, DONE_COMMENT_MAX).trimEnd()}${DONE_COMMENT_MARKER}`
      : task.blocked_reason;
  }
  // Operational: a waiting Allow/Deny card — callers act on it without full: true.
  if (task.pending_permission) out.pending_permission = task.pending_permission;
  return out;
}

/** Integrate answer without the fat task row; keep waiting/error fields. */
function compactIntegrate(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  if (raw.error != null || raw.code != null) {
    const err = {};
    for (const key of ['error', 'code', 'message', 'detail', 'hint', 'sha', 'published', 'note']) {
      if (raw[key] !== undefined && raw[key] !== null) err[key] = raw[key];
    }
    return err;
  }
  const out = {};
  for (const key of [
    'sha', 'published', 'note', 'message', 'status', 'request_id', 'reused',
    'waiting_for_person', 'routine', 'base', 'branch',
  ]) {
    if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
  }
  return out;
}

export const handlers = {
  async kanban_get(args, { call }) {
    const task = (await call('GET', `/api/tasks/${enc(args.id)}`)).task;
    if (args.full === true) return task;
    return compactKanbanTask(task);
  },
  async kanban_attach_series(args, { call }) {
    return await call('POST', `/api/tasks/${enc(args.id)}/attach-series`, { series: args.series_id ?? 'current' });
  },
  async task_integrate(args, { call }) {
    const raw = await call('POST', `/api/tasks/${enc(args.id)}/integrate`, { summary: String(args.summary ?? '').slice(0, 1200) });
    if (args.full === true) return raw;
    return compactIntegrate(raw);
  },
  async review_decide(args, { call }) {
    const body = { decision: args.decision, reason: String(args.reason ?? '') };
    if (args.instructions !== undefined) body.instructions = String(args.instructions);
    const raw = await call('POST', `/api/tasks/${enc(args.id)}/review-decision`, body);
    if (!raw || typeof raw !== 'object') return raw;
    const out = {};
    for (const key of ['decision', 'mergeId', 'codeId', 'message', 'error', 'code']) {
      if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key];
    }
    return out;
  },
  async plan_submit(args, { call }) {
    let raw;
    if (args.plan_id) {
      raw = await call('POST', `/api/plans/${enc(args.plan_id)}/items`, { items: args.items, reason: args.reason });
    } else {
      const body = { title: args.title, project: args.project, items: args.items };
      if (args.pr_confirmed !== undefined) body.pr_confirmed = args.pr_confirmed;
      if (args.goal !== undefined) body.goal = args.goal;
      raw = await call('POST', '/api/plans', body);
    }
    return { plan: compactPlan(raw.plan) };
  },
  async plan_get(args, { call }) {
    if (args.id) {
      const raw = await call('GET', `/api/plans/${enc(args.id)}`);
      if (args.full === true) return raw;
      return { plan: compactPlan(raw.plan) };
    }
    const query = args.project ? `?state=open&project=${enc(args.project)}` : '?state=open';
    const raw = await call('GET', `/api/plans${query}`);
    return { plans: (raw.plans ?? []).map(compactPlanListEntry) };
  },
  async plan_item_start(args, { call }) {
    const body = { agent_name: args.agent_name };
    if (args.priority !== undefined) body.priority = args.priority;
    if (args.pr_confirmed !== undefined) body.pr_confirmed = args.pr_confirmed;
    const started = await call('POST', `/api/plans/${enc(args.plan_id)}/items/${enc(String(args.item_id))}/start`, body);
    const got = await call('GET', `/api/plans/${enc(args.plan_id)}`);
    const change = compactPlanChange(got.plan, started.item);
    // Another agent than the one named runs it (a pinned role): say who, so the report is true.
    return started.runs_as ? { ...change, runs_as: started.runs_as } : change;
  },
  async plan_item_drop(args, { call }) {
    const dropped = await call('POST', `/api/plans/${enc(args.plan_id)}/items/${enc(String(args.item_id))}/drop`, { reason: args.reason });
    const got = await call('GET', `/api/plans/${enc(args.plan_id)}`);
    return compactPlanChange(got.plan, dropped.item);
  },
  async plan_report(args, { call }) {
    const raw = await call('POST', `/api/plans/${enc(args.plan_id)}/report`, { report: args.report });
    if (args.full === true) return raw;
    const plan = raw?.plan ?? raw;
    if (!plan || typeof plan !== 'object') return raw;
    return { id: plan.id, state: plan.state };
  },
  async series_fallback_clear(args, { call }) {
    const query = args.group ? `?group=${enc(args.group)}` : '';
    return await call('DELETE', `/api/series/${enc(args.series_id ?? 'current')}/fallbacks/${enc(args.scope)}${query}`);
  },
  async series_role_clear(args, { call }) {
    const query = args.group ? `?group=${enc(args.group)}` : '';
    return await call('DELETE', `/api/series/${enc(args.series_id ?? 'current')}/roles/${enc(args.scope)}${query}`);
  },
  async worktree_info(args, { call }) {
    const t = (await call('GET', `/api/tasks/${enc(args.task_id)}`)).task;
    if (!t) throw new Error('task not found');
    return {
      task_id: t.id, worktree_path: t.worktree_path, branch_name: t.branch_name,
      base_branch: t.base_branch, merged_commit_sha: t.merged_commit_sha,
    };
  },
  async worktree_create(args, { call }) {
    const r = await call('POST', `/api/tasks/${enc(args.task_id)}/worktree`, args.base ? { base: args.base } : {});
    return r.worktree;
  },
  async pr_open(args, { call }) {
    const payload = { title: args.title, body: args.body ?? '' };
    // The id names a task of the job or its series: the series is asked only
    // when the task route says no task has it (never after any other refusal,
    // which would run the checks and the push a second time).
    try {
      return await call('POST', `/api/tasks/${enc(args.id)}/pull-request`, payload);
    } catch (err) {
      if (!/ → 404 .*\[pr_target_not_found\]/.test(String(err?.message))) throw err;
      return await call('POST', `/api/series/${enc(args.id)}/pull-request`, payload);
    }
  },
  async pr_land(args, { call }) {
    const payload = {};
    if (args.title !== undefined) payload.title = args.title;
    if (args.body !== undefined) payload.body = args.body;
    return await call('POST', `/api/kanban/landings/${enc(args.id)}/land`, payload);
  },
  async pr_branch(args, { call }) {
    return await call('POST', `/api/series/${enc(args.series_id ?? 'current')}/integration-branch`, { branch: args.branch });
  },
  async worktree_dispose(args, { call }) {
    const r = await call('DELETE', `/api/tasks/${enc(args.task_id)}/worktree${args.force ? '?force=1' : ''}`);
    return { task_id: args.task_id, disposed: Boolean(r.disposed) };
  },
  async pipeline_list(_args, { call }) {
    return (await call('GET', '/api/pipelines')).pipelines ?? [];
  },
  async pipeline_get(args, { call }) {
    return (await call('GET', `/api/pipelines/${enc(args.id)}`)).pipeline;
  },
  async pipeline_create(args, { call }) {
    const body = { name: args.name, definition: args.definition };
    if (args.description !== undefined) body.description = args.description;
    return (await call('POST', '/api/pipelines', body)).pipeline;
  },
  async pipeline_run(args, { call }) {
    return await call('POST', `/api/pipelines/${enc(args.id)}/run`, { input: args.input ?? {} });
  },
  async pipeline_run_status(args, { call }) {
    return await call('GET', `/api/pipelines/runs/${enc(args.run_id)}`);
  },
  async pipeline_delete(args, { call }) {
    await call('DELETE', `/api/pipelines/${enc(args.id)}`);
    return { id: args.id, deleted: true };
  },
  async routine_list(_args, { call }) {
    return (await call('GET', '/api/routines')).routines ?? [];
  },
  async routine_create(args, { call }) {
    const body = {
      name: args.name, agent_name: args.agent_name, prompt: args.prompt, cron_expr: args.cron,
      enabled: args.enabled !== false,
    };
    if (args.task_type !== undefined) body.task_type = args.task_type;
    if (args.project !== undefined) body.project = args.project;
    for (const key of ROUTINE_EXTRA_KEYS) {
      if (args[key] !== undefined) body[key] = args[key];
    }
    const created = await call('POST', '/api/routines', body);
    // The agent must read that its routine waits for the user.
    return created.needs_activation ? { ...created.routine, needs_activation: true, message: created.message } : created.routine;
  },
  async routine_update(args, { call }) {
    const fields = {};
    for (const [from, to] of [['name', 'name'], ['agent_name', 'agent_name'], ['cron', 'cron_expr'], ['prompt', 'prompt'],
      ['task_type', 'task_type'], ['project', 'project'], ['enabled', 'enabled'],
      ...ROUTINE_EXTRA_KEYS.map((key) => [key, key])]) {
      if (args[from] !== undefined) fields[to] = args[from];
    }
    const updated = await call('PUT', `/api/routines/${enc(args.id)}`, fields);
    return updated.needs_activation ? { ...updated.routine, needs_activation: true, message: updated.message } : updated.routine;
  },
  async routine_delete(args, { call }) {
    await call('DELETE', `/api/routines/${enc(args.id)}`);
    return { id: args.id, deleted: true };
  },
};
