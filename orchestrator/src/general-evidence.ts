/**
 * P13 S3b — the General's evidence tools and plan submission (design Kap. 4, 3).
 *
 * The daemon writes the evidence, not the model: memory and inventory searches run here and
 * their query and result are stored. The model only contributes license verdicts and its own
 * judgement of upstream sources (stored as `attestation`, which never counts as a search).
 * Evidence binds to the plan's current version and scope digest; only a plan in `draft` takes
 * new evidence. `submitPlan` creates or revises a plan and runs the PlanGate; a pass moves the
 * plan to `researched` with its `evidenceSetId`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { dbApi, generalStore } from './db.js';
import { getHost } from './host/index.js';
import { searchMemoryHits } from './memory-queries.js';
import { configuredVaultRoot, searchVault, type VaultTrust } from './vault.js';
import { resolveProjectCwd } from './project-cwd.js';
import { loadConfig } from './agent-config.js';
import { INVENTORY_FORMAT, planGate } from './general/plan-gate.js';
import { deriveScope, scopeDigest } from './general/scope.js';
import { validateSteps, PlanGraphError } from './general/plan-graph.js';
import type { Actor } from './general/store.js';
import type { Evidence, EvidenceKind, GateResult, Plan, PlanStep } from './general/types.js';

export type EvidenceFailure = {
  ok: false;
  status: number;
  code: 'general_only' | 'general_plan_not_found' | 'general_plan_not_editable' | 'general_plan_changed' | 'general_evidence_invalid' | 'general_plan_invalid'
    | 'general_repo_not_in_scope' | 'general_repo_unavailable' | 'general_branch_unknown' | 'general_inventory_failed';
  message: string;
};
export type EvidenceOk = { ok: true; evidence: readonly { id: string; kind: EvidenceKind; subject: string }[]; summary: unknown };
export type EvidenceResult = EvidenceOk | EvidenceFailure;

function fail(status: number, code: EvidenceFailure['code'], message: string): EvidenceFailure {
  return { ok: false, status, code, message };
}

/** The General behind a mission: its instance id and owner, or null when the mission is no General mission. */
export function generalContext(missionId: string): { generalId: string; ownerUserId: string; missionId: string } | null {
  const generalId = generalStore.generalOfMission(missionId);
  if (!generalId) return null;
  const instance = generalStore.getInstance(generalId);
  return instance ? { generalId, ownerUserId: instance.ownerUserId, missionId } : null;
}

type Ctx = NonNullable<ReturnType<typeof generalContext>>;

function actorOf(ctx: Ctx): Actor {
  return { kind: 'general', id: ctx.generalId };
}

/** A plan of this General that takes evidence now (draft, current version). */
function draftPlan(ctx: Ctx, planId: unknown): Plan | EvidenceFailure {
  if (typeof planId !== 'string' || !planId) return fail(400, 'general_evidence_invalid', 'planId is required');
  const plan = generalStore.getPlan(planId);
  if (!plan || plan.generalId !== ctx.generalId) return fail(404, 'general_plan_not_found', 'no such plan of this General');
  if (plan.state !== 'draft') return fail(409, 'general_plan_not_editable', `the plan is ${plan.state}; evidence is recorded for a draft`);
  return plan;
}

function digestOf(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex');
}

/**
 * Null when `plan` is still the current draft (same version and scope): evidence binds to the
 * plan the request started from, never to a revision made while a search was running.
 */
function movedSince(plan: Plan): EvidenceFailure | null {
  const cur = generalStore.getPlan(plan.id);
  if (cur && cur.state === 'draft' && cur.version === plan.version && cur.scopeDigest === plan.scopeDigest) return null;
  return fail(409, 'general_plan_changed', 'the plan changed while the search ran; search again for its current version');
}

function record(plan: Plan, kind: EvidenceKind, subject: string, payload: unknown, recordedBy: 'daemon' | 'model', headSha: string | null = null): Evidence {
  const e: Evidence = {
    id: `ev_${randomUUID()}`, planId: plan.id, planVersion: plan.version, kind, subject,
    scopeDigest: plan.scopeDigest, headSha, payload, digest: digestOf(payload), recordedBy, createdAt: Date.now(),
  };
  generalStore.addEvidence(e);
  return e;
}

const queriesSchema = z.array(z.string().trim().min(3).max(200)).min(1).max(5);

function badInput(err: z.ZodError): EvidenceFailure {
  const issue = err.issues[0];
  return fail(400, 'general_evidence_invalid', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid body');
}

// ── memory ────────────────────────────────────────────────────────────────

/** `general_memory_check`: the daemon searches memory as the General's agent reads it; 0 hits is a recorded empty finding. */
export function recordMemoryEvidence(ctx: Ctx, body: Record<string, unknown>): EvidenceResult {
  const plan = draftPlan(ctx, body.planId);
  if ('ok' in plan) return plan;
  const parsed = queriesSchema.safeParse(body.queries);
  if (!parsed.success) return badInput(parsed.error);
  const mission = dbApi.getMission(ctx.missionId);
  const agent = mission?.agent_name ?? '';
  let role: string | null = null;
  try { role = loadConfig(agent).role ?? null; } catch { role = null; }
  // Each project of the scope, as a mission of that project reads it; none = global, agent and
  // role rules only. A project filter is always set: without one the reader filter is not applied.
  const projects: (string | null)[] = plan.scope.repos.length ? [...new Set(plan.scope.repos.map((r) => r.repo))].sort() : [null];
  const searches = parsed.data.flatMap((q) => projects.map((project) => {
    const r = searchMemoryHits(q, undefined, { project, includeGlobal: true, reader: { agent, role } });
    return { query: q, project, count: r.count, hits: r.hits.map((h) => ({ id: h.id, scope: h.scope, file: h.file ?? null })) };
  }));
  // The person's knowledge vault (`TIMON_VAULT_PATH`), when one is set: the same queries, a few
  // hits each. Path and a short excerpt come back in this answer, so the General reads a note
  // only when an excerpt is not enough, and never the whole vault. Each hit names its trust, so
  // a note an agent wrote unreviewed (`agent`) is not read as the person's word.
  const vault = vaultSearches(parsed.data);
  const payload = {
    searches,
    ...(vault ? { vault: vault.map((v) => ({ query: v.query, count: v.count, paths: v.hits.map((h) => h.path), trust: v.hits.map((h) => h.trust) })) } : {}),
    at: Date.now(),
  };
  const e = record(plan, 'memory', '', payload, 'daemon');
  const summary = [
    ...searches.map((s) => ({ query: s.query, project: s.project, count: s.count })),
    ...(vault ?? []).map((v) => ({ source: 'vault' as const, query: v.query, count: v.count, hits: v.hits })),
  ];
  return { ok: true, evidence: [{ id: e.id, kind: e.kind, subject: e.subject }], summary };
}

/** Hits of the configured vault per query (at most `VAULT_HITS_PER_QUERY`), or null when no vault is set. */
const VAULT_HITS_PER_QUERY = 3;
function vaultSearches(queries: readonly string[]): { query: string; count: number; hits: { path: string; snippet: string; trust: VaultTrust }[] }[] | null {
  const root = configuredVaultRoot();
  if (!root) return null;
  return queries.map((query) => {
    const r = searchVault(root, query, { limit: VAULT_HITS_PER_QUERY });
    return { query, count: r.count, hits: r.hits.map((h) => ({ path: h.path, snippet: h.snippet, trust: h.trust })) };
  });
}

// ── inventory ("already solved?") ─────────────────────────────────────────

const BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/**
 * Git on exactly the project's own repository: `--git-dir` is fixed, so neither a parent folder
 * nor a `.git` file pointing elsewhere is consulted (`projectPath` requires a real `.git` folder).
 * `completed` is false when the command did not give its own answer: the timeout or another signal
 * stopped it, its output overran the cap, or the host's git guard refused to run it. The host
 * reports all of them with exit code 1, the code `git grep` uses for "no match".
 */
async function git(repoPath: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; completed: boolean }> {
  const r = await getHost().execAsync('git', ['--git-dir', join(repoPath, '.git'), '--work-tree', repoPath, ...args], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
  const completed = r.timedOut !== true && r.outputCapped !== true && r.refused !== true && r.signalled !== true;
  return { code: r.code ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', completed };
}

/**
 * Whether a `git grep` answered "no match" and nothing else: exit 1 from a completed command with
 * no output and no message. Anything else with exit 1 (a capped output still carries lines, a
 * refusal carries its reason) is no answer.
 */
function grepFoundNothing(r: { code: number; stdout: string; stderr: string; completed: boolean }): boolean {
  return r.code === 1 && r.completed && r.stdout === '' && !r.stderr.trim();
}

/** HEAD of a local branch of a project, or null (unknown branch, no repo). */
export async function branchHead(repoPath: string, branch: string): Promise<string | null> {
  if (!BRANCH_RE.test(branch)) return null;
  const r = await git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]).catch(() => null);
  const sha = r && r.code === 0 && r.completed ? r.stdout.trim() : '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/**
 * The project's working directory as a canonical path, or null. Only a checkout with its own
 * `.git` folder: a `.git` file (linked worktree, or a pointer to another checkout) or a link is
 * refused, and so is a `.git` folder with a `commondir` (git takes refs and objects from the
 * repository it names, even with `--git-dir` fixed), so the evidence is read from the project's
 * repository and no other.
 */
export function projectPath(slug: string): string | null {
  try {
    const cwd = resolveProjectCwd(slug).cwd;
    if (!cwd) return null;
    const path = realpathSync.native(cwd);
    const dotGit = join(path, '.git');
    if (!lstatSync(dotGit).isDirectory()) return null;
    return existsSync(join(dotGit, 'commondir')) ? null : path;
  } catch {
    return null;
  }
}

/**
 * What the model does after `general_repo_unavailable`: the project state does not change between
 * two calls, so a retry is a lost round (genmodels-s2: the same submit four times in one turn). A
 * code step needs a registered checkout (`validateSteps`), the other kinds may go without a repo;
 * the General registers no project itself.
 */
function repoUnavailableWayOut(repo: string): string {
  return `Sending the same repo again fails the same way. A code step needs a registered project: ask the person to register project ${repo} `
    + '(or name a registered one from project_list); you cannot create it. Research, doc and chore steps may leave repo and targetBranch out.';
}

/** A path pattern the General may name: relative, no option, no parent step. */
function safePathspec(p: string): boolean {
  return p.length > 0 && p.length <= 200 && !p.startsWith('-') && !p.startsWith('/') && !/^[A-Za-z]:/.test(p)
    && !p.split(/[\\/]/).includes('..') && !p.includes(':');
}

/** `general_inventory_check`: per repo in scope, `git grep` at the branch HEAD over its paths, plus the person's own tasks. */
export async function recordInventoryEvidence(ctx: Ctx, body: Record<string, unknown>): Promise<EvidenceResult> {
  const plan = draftPlan(ctx, body.planId);
  if ('ok' in plan) return plan;
  const parsed = queriesSchema.safeParse(body.queries);
  if (!parsed.success) return badInput(parsed.error);
  const repo = typeof body.repo === 'string' ? body.repo : '';
  const entries = plan.scope.repos.filter((r) => r.repo === repo);
  if (entries.length === 0) return fail(400, 'general_repo_not_in_scope', `repo ${repo || '(none)'} is not in the plan's scope`);
  const repoPath = planRepoPath(plan, repo);
  if (!repoPath) {
    // A registered project whose checkout moved: revising the plan with the same repo binds it to the current one (toSteps).
    const wayOut = projectPath(repo) !== null
      ? `Its checkout moved since the plan was made: revise the plan with the same repo ${repo} to bind it to the current checkout, then search again.`
      : repoUnavailableWayOut(repo);
    return fail(409, 'general_repo_unavailable', `the working directory of project ${repo} is not reachable or is not the checkout the plan was made for. ${wayOut}`);
  }
  const tasks = dbApi.listTasks(undefined, { id: ctx.ownerUserId, isSuperadmin: false });
  const out: { id: string; kind: EvidenceKind; subject: string }[] = [];
  const summary: unknown[] = [];
  for (const entry of entries) {
    if (!entry.paths.every(safePathspec)) return fail(400, 'general_evidence_invalid', 'paths must be relative patterns inside the repo');
    const head = await branchHead(repoPath, entry.targetBranch);
    if (!head) return fail(409, 'general_branch_unknown', `branch ${entry.targetBranch} has no commit in ${repo}`);
    const searches = [];
    for (const q of parsed.data) {
      const args = ['grep', '-n', '-I', '-i', '-F', '--max-count=3', '-e', q, head, '--', ...entry.paths];
      const r = await git(repoPath, args).catch(() => ({ code: 2, stdout: '', stderr: '', completed: false }));
      // 0 = hits, 1 = none; anything else (timeout, output cap, refused, git error) is no search.
      if (!((r.code === 0 && r.completed) || grepFoundNothing(r))) {
        return fail(502, 'general_inventory_failed', `the code search for "${q}" in ${repo} did not complete; try again`);
      }
      const lines = r.code === 0 ? r.stdout.split('\n').filter(Boolean) : [];
      const needle = q.toLowerCase();
      const taskHits = tasks
        .filter((t) => t.title.toLowerCase().includes(needle) || (t.description ?? '').toLowerCase().includes(needle))
        .slice(0, 10).map((t) => ({ id: t.id, title: t.title, status: t.status }));
      searches.push({
        query: q, codeHits: lines.length, code: lines.slice(0, 20).map((l) => l.slice(head.length + 1, head.length + 1 + 300)),
        tasks: taskHits,
      });
    }
    // `format`: this record was written by a daemon that counts only a completed search as one.
    const payload = { format: INVENTORY_FORMAT, targetBranch: entry.targetBranch, paths: entry.paths, headSha: head, searches, at: Date.now() };
    const moved = movedSince(plan);
    if (moved) return moved;
    const e = record(plan, 'inventory', repo, payload, 'daemon', head);
    out.push({ id: e.id, kind: e.kind, subject: e.subject });
    summary.push({ repo, targetBranch: entry.targetBranch, headSha: head, searches: searches.map((s) => ({ query: s.query, codeHits: s.codeHits, tasks: s.tasks.length })) });
  }
  return { ok: true, evidence: out, summary };
}

// ── upstream: the model's verdict (search and fetch are the daemon's, `general-upstream.ts`) ──

const upstreamRecordSchema = z.union([
  z.object({
    none: z.literal(true),
    reason: z.string().trim().min(10).max(1000),
  }).strict(),
  z.object({
    sources: z.array(z.object({
      url: z.string().url().max(500),
      verdict: z.enum(['adopt', 'idea', 'reject']),
      note: z.string().max(1000).optional(),
    }).strict()).min(1).max(20),
  }).strict(),
]);

/** `general_upstream_record`: the model's judgement — `attestation` — or `{none, reason}` (decision 2). */
export function recordUpstreamVerdict(ctx: Ctx, body: Record<string, unknown>): EvidenceResult {
  const plan = draftPlan(ctx, body.planId);
  if ('ok' in plan) return plan;
  const { planId: _p, ...rest } = body;
  const parsed = upstreamRecordSchema.safeParse(rest);
  if (!parsed.success) return badInput(parsed.error);
  const payload = 'none' in parsed.data
    ? { none: true as const, reason: parsed.data.reason }
    : { mode: 'attestation' as const, sources: parsed.data.sources };
  const e = record(plan, 'upstream', '', payload, 'model');
  return { ok: true, evidence: [{ id: e.id, kind: e.kind, subject: e.subject }], summary: payload };
}

/** A daemon-run upstream search or fetch, stored as `search` (counts), `search_failed` or `check` (both do not). */
export function recordUpstreamRun(plan: Plan, mode: 'search' | 'search_failed' | 'check', result: unknown): EvidenceResult {
  const moved = movedSince(plan);
  if (moved) return moved;
  const e = record(plan, 'upstream', '', { mode, result, at: Date.now() }, 'daemon');
  return { ok: true, evidence: [{ id: e.id, kind: e.kind, subject: e.subject }], summary: result };
}

/** The plan a daemon upstream run will bind to, read before the network is used. */
export function upstreamTarget(ctx: Ctx, planId: unknown): Plan | EvidenceFailure {
  return draftPlan(ctx, planId);
}

// ── license ───────────────────────────────────────────────────────────────

const licenseSchema = z.union([
  z.object({ noForeignCode: z.literal(true) }).strict(),
  z.object({
    entries: z.array(z.object({
      dependency: z.string().trim().min(1).max(200),
      spdx: z.string().trim().min(1).max(100),
      compatible: z.boolean(),
      provenanceRequired: z.boolean(),
    }).strict()).min(1).max(50),
  }).strict(),
]);

/** `general_license_record`: one record per dependency, or `{noForeignCode}` (valid only without dependencies, the gate checks). */
export function recordLicenseEvidence(ctx: Ctx, body: Record<string, unknown>): EvidenceResult {
  const plan = draftPlan(ctx, body.planId);
  if ('ok' in plan) return plan;
  const { planId: _p, ...rest } = body;
  const parsed = licenseSchema.safeParse(rest);
  if (!parsed.success) return badInput(parsed.error);
  if ('noForeignCode' in parsed.data) {
    const e = record(plan, 'license', '', { noForeignCode: true }, 'model');
    return { ok: true, evidence: [{ id: e.id, kind: e.kind, subject: e.subject }], summary: { noForeignCode: true } };
  }
  const out = parsed.data.entries.map((entry) => {
    const e = record(plan, 'license', entry.dependency, { spdx: entry.spdx, compatible: entry.compatible, provenanceRequired: entry.provenanceRequired }, 'model');
    return { id: e.id, kind: e.kind, subject: e.subject };
  });
  return { ok: true, evidence: out, summary: parsed.data.entries };
}

// ── plan submission + gate ────────────────────────────────────────────────

const stepSchema = z.object({
  id: z.string().trim().min(1).max(60).regex(/^[A-Za-z0-9._-]+$/),
  title: z.string().trim().min(1).max(200),
  kind: z.enum(['code', 'research', 'doc', 'chore']),
  repo: z.string().trim().min(1).max(100).nullable().optional(),
  targetBranch: z.string().regex(BRANCH_RE).nullable().optional(),
  paths: z.array(z.string().refine(safePathspec, 'a relative pattern inside the repo')).max(30).optional(),
  acceptance: z.string().trim().min(10).max(2000),
  dependsOn: z.array(z.string().max(60)).max(30).optional(),
}).strict();

const contentSchema = z.object({
  goal: z.string().trim().min(3).max(2000),
  steps: z.array(stepSchema).min(1).max(30),
  dependencies: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
}).strict();

export type SubmitPlanResult =
  | { ok: true; plan: { id: string; version: number; state: Plan['state']; scopeDigest: string; evidenceSetId: string | null }; gate: GateResult }
  | EvidenceFailure;

function toSteps(input: z.infer<typeof stepSchema>[]): PlanStep[] | EvidenceFailure {
  const steps: PlanStep[] = [];
  for (const s of input) {
    const repo = s.repo ?? null;
    // A repo without its branch would fall out of the scope and skip the inventory (any kind of step).
    if ((repo === null) !== ((s.targetBranch ?? null) === null)) {
      return fail(400, 'general_plan_invalid', `step ${s.id}: repo and targetBranch go together`);
    }
    const repoPath = repo ? projectPath(repo) : null;
    if (repo && !repoPath) return fail(400, 'general_repo_unavailable', `project ${repo} is unknown or its working directory is not reachable. ${repoUnavailableWayOut(repo)}`);
    steps.push({
      id: s.id, title: s.title, kind: s.kind, repo, repoPath, targetBranch: s.targetBranch ?? null, baseSha: null,
      paths: s.paths ?? [], agentName: null, acceptance: s.acceptance, dependsOn: s.dependsOn ?? [], userOverride: null, taskId: null,
    });
  }
  try {
    validateSteps(steps);
  } catch (err) {
    if (err instanceof PlanGraphError) return fail(400, 'general_plan_invalid', err.message);
    throw err;
  }
  return steps;
}

/** All evidence of the plan up to its current version (the gate carries same-binding records over). */
function evidenceOf(plan: Plan): Evidence[] {
  const all: Evidence[] = [];
  for (let v = 1; v <= plan.version; v++) all.push(...generalStore.listEvidence(plan.id, v));
  return all;
}

/**
 * The checkout a repo of the plan is read from now, or null when its project no longer resolves
 * to the folder the plan's steps were stored with: the gate must judge the checkout the agents
 * are chosen for (`stepAgent` compares against the stored `repoPath`), not another one at the
 * same commit.
 */
export function planRepoPath(plan: Plan, repo: string): string | null {
  const path = projectPath(repo);
  const stored = plan.steps.filter((s) => s.repo === repo).map((s) => s.repoPath);
  return path !== null && stored.length > 0 && stored.every((p) => p === path) ? path : null;
}

const headKey = (repo: string, branch: string): string => `${repo}\0${branch}`;

/** Every branch HEAD of the scope, read in parallel; null for an unknown branch or a moved checkout. */
async function readHeads(plan: Plan): Promise<Map<string, string | null>> {
  const entries = plan.scope.repos;
  const heads = await Promise.all(entries.map(async (entry) => {
    const path = planRepoPath(plan, entry.repo);
    return path ? await branchHead(path, entry.targetBranch) : null;
  }));
  return new Map(entries.map((entry, i) => [headKey(entry.repo, entry.targetBranch), heads[i] ?? null]));
}

/**
 * The PlanGate with the state of now: branch HEADs read before the pure check (also at approval,
 * 3.3 step 4). The HEADs are read twice and only a HEAD both rounds agree on counts: a branch that
 * moved while another repo was still being read is unknown, so its inventory is stale. The caller
 * runs no other await between this and what it records.
 */
export async function runGate(plan: Plan): Promise<GateResult> {
  const first = await readHeads(plan);
  const second = plan.scope.repos.length > 0 ? await readHeads(plan) : first;
  const head = (repo: string, branch: string): string | null => {
    const a = first.get(headKey(repo, branch)) ?? null;
    return a !== null && a === (second.get(headKey(repo, branch)) ?? null) ? a : null;
  };
  return planGate(plan, evidenceOf(plan), Date.now(), head);
}

function view(plan: Plan): Extract<SubmitPlanResult, { ok: true }>['plan'] {
  return { id: plan.id, version: plan.version, state: plan.state, scopeDigest: plan.scopeDigest, evidenceSetId: plan.evidenceSetId };
}

/**
 * `general_plan_submit`. Without `planId`: a new plan in `draft`. With `planId` + `baseVersion`
 * and content: a revision (version+1, `draft`, evidence must cover the new scope). With `planId`
 * + `baseVersion` and no content: the gate only, after evidence was recorded. A gate pass moves a
 * draft to `researched`; a refusal lists what is missing and the plan stays a draft.
 */
export async function submitPlan(ctx: Ctx, body: Record<string, unknown>): Promise<SubmitPlanResult> {
  const { planId, baseVersion, ...content } = body;
  const hasContent = Object.keys(content).length > 0;
  let plan: Plan;
  if (planId === undefined || planId === null) {
    const parsed = contentSchema.safeParse(content);
    if (!parsed.success) return { ...badInput(parsed.error), code: 'general_plan_invalid' };
    const steps = toSteps(parsed.data.steps);
    if ('ok' in steps) return steps;
    const dependencies = parsed.data.dependencies ?? [];
    const scope = deriveScope({ goal: parsed.data.goal, steps, dependencies });
    plan = {
      id: `gp_${randomUUID()}`, generalId: ctx.generalId, goal: parsed.data.goal, state: 'draft', version: 1,
      evidenceSetId: null, scope, scopeDigest: scopeDigest(scope), steps, blockedReason: null, followsPlanId: null,
    };
    const r = generalStore.insertPlan(plan, actorOf(ctx), Date.now());
    if (r.kind !== 'ok') return fail(409, 'general_plan_changed', 'the plan could not be stored; submit again');
  } else {
    if (typeof planId !== 'string') return fail(400, 'general_plan_invalid', 'planId must be a string');
    const cur = generalStore.getPlan(planId);
    if (!cur || cur.generalId !== ctx.generalId) return fail(404, 'general_plan_not_found', 'no such plan of this General');
    if (typeof baseVersion !== 'number' || baseVersion !== cur.version) {
      return fail(409, 'general_plan_changed', `the plan is at version ${cur.version}; read it and submit against that version`);
    }
    if (hasContent) {
      const parsed = contentSchema.safeParse(content);
      if (!parsed.success) return { ...badInput(parsed.error), code: 'general_plan_invalid' };
      const steps = toSteps(parsed.data.steps);
      if ('ok' in steps) return steps;
      const r = generalStore.revisePlan({
        planId, expectedVersion: baseVersion,
        edit: { goal: parsed.data.goal, steps, dependencies: parsed.data.dependencies ?? [] },
        actor: actorOf(ctx), now: Date.now(),
      });
      if (r.kind === 'conflict') return fail(409, 'general_plan_changed', `the plan is at version ${r.currentVersion}`);
      if (r.kind === 'not_editable') return fail(409, 'general_plan_not_editable', `the plan is ${r.state}; a follow-up plan is needed`);
      if (r.kind === 'not_found') return fail(404, 'general_plan_not_found', 'no such plan of this General');
      plan = r.plan;
    } else {
      if (cur.state !== 'draft') return { ok: true, plan: view(cur), gate: await runGate(cur) };
      plan = cur;
    }
  }
  const gate = await runGate(plan);
  if (!gate.ok) return { ok: true, plan: view(plan), gate };
  const t = generalStore.transition({
    planId: plan.id, expectedVersion: plan.version, expectedState: 'draft', to: 'researched', actor: actorOf(ctx),
    now: Date.now(), evidenceSetId: gate.evidenceSetId, progress: { phase: 'researched' },
  });
  if (t.kind !== 'ok') {
    const now = generalStore.getPlan(plan.id);
    return fail(409, 'general_plan_changed', `the plan changed while the gate ran (${now ? `version ${now.version}, ${now.state}` : 'gone'})`);
  }
  return { ok: true, plan: view(t.plan), gate };
}
