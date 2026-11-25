/**
 * One-shot backfill / cleanup of the EXISTING rule corpus (distinct from the
 * nightly curation that starts from raw facts). Per scope (a project, or the global
 * scope), the model is given ALL the active rules of the scope with their [id],
 * and it decides for each: update (re-tier / re-scope), merge (into another one),
 * archive (trivial/obsolete), or keep. Every decision but `keep` becomes a
 * proposal: the rules are text a mission may have influenced, and the model
 * reads them, so nothing it answers changes a rule until a person accepts it.
 *
 * Also serves to fix the historical problem of `global` rules that are in
 * fact project-specific (re-scope to the right project).
 *
 * `dryRun` returns the decisions without storing a proposal. Per scope (never a
 * single prompt over 924 rules).
 *
 * One-shot Sonnet under a CLI subscription (not the API). Triggered manually via
 * POST /api/memory/backfill — no nightly job.
 */
import { randomUUID } from 'node:crypto';
import { db, dbApi, memoryRuleState, type MemoryRuleChange, type MemoryRuleRow } from './db.js';
import { loadConfig, type AgentConfig } from './agent.js';
import { readMeta, listProjects } from './projects.js';
import { oneShotPrompt } from './summary.js';
import { getRole } from './agent-roles.js';
import { settingNum, settingStr } from './settings.js';
import { oneShotTarget } from './backends/index.js';

const MAX_RULES_PER_SCOPE = 80; // bounds the prompt; beyond that, processed in batches

type BackfillAction = 'update' | 'merge' | 'archive' | 'keep';
export type BackfillDecision = {
  id: number;
  action: BackfillAction;
  tier?: 'core' | 'normal';
  scope?: 'project' | 'role' | 'global' | 'agent';
  project?: string | null;
  role?: string;
  intoId?: number;
  rationale?: string;
};

export type BackfillScopeResult = {
  scope: string;
  label: string;
  ruleCount: number;
  decisions: Array<BackfillDecision & { ruleText: string }>;
  /** Proposals were stored; false on a dry run. */
  proposed: boolean;
  stats: { updated: number; merged: number; archived: number; kept: number };
};

const SYSTEM_PROMPT = `You are the CURATOR who CLEANS UP an existing corpus of memory rules (dev/ops). You are given every ACTIVE rule of a scope, each with [id], tier (core/normal) and support. For EACH rule, emit a decision:

- "keep": the rule is useful, well scoped, not redundant → change nothing.
- "update": the rule stays but changes "tier" and/or "scope" classification. Give the fields to change.
- "merge": DUPLICATE of another one in the batch → "into_id" (the id to keep). The current one is archived, its support carried over.
- "archive": trivial, obvious, obsolete, or contradicted by a better one → archived. For a contradiction, archive the WORSE one.

CLASSIFICATION (the most important part of this cleanup) — pick the right "scope":
- "role": a JOB rule (workflow/process of a role), valid for ALL projects. E.g. merge procedure, SHA capture, Kanban blocking, dispatch routing, review conventions → scope="role" + "role" = an id among: coder, reviewer, merger, orchestrator, ops, librarian, research. ⚠️ MANY rules currently under "global" or "project" are actually job rules: a merger of ANOTHER project needs them → "role":"merger". Re-scope them aggressively to "role".
- "project": specific to the CODE/domain of ONE project → scope="project" + "project"=<slug> from the list.
- "global": TRULY universal (all roles AND projects), rare.

Rules:
- Conservative on archive/merge (when in doubt, keep), but ACTIVE on role re-classification (that is the point).
- "core" sparingly (≤ ${settingNum('TIMON_MEMORY_CORE_CAP')}). Project slug EXACTLY from the list. "into_id" only if it is in the batch.

Produce ONLY a JSON array (omit the "keep" entries if you want it lighter):
[{"id":N,"action":"keep|update|merge|archive","tier":"core|normal","scope":"project|role|global","project":"slug-ou-null","role":"merger","into_id":N,"rationale":"…"}]`;

function baseCfg(slug: string | null): { name: string; cfg: AgentConfig } {
  let cfg: AgentConfig;
  try { cfg = loadConfig(settingStr('TIMON_MEMORY_SYNTH_AGENT')); } catch { cfg = {}; }
  const cwd = (slug ? readMeta(slug).cwd : null) ?? cfg.cwd;
  return { name: settingStr('TIMON_MEMORY_SYNTH_AGENT'), cfg: { ...cfg, ...oneShotTarget(settingStr('TIMON_MEMORY_SYNTH_MODEL')), cwd: cwd ?? undefined } };
}

function parseDecisions(out: string): BackfillDecision[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(out);
  const body = (fenced ? fenced[1]! : out).trim();
  const start = body.indexOf('[');
  const end = body.lastIndexOf(']');
  if (start < 0 || end < start) return [];
  let arr: unknown;
  try { arr = JSON.parse(body.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const out2: BackfillDecision[] = [];
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const id = typeof o.id === 'number' ? o.id : undefined;
    const action = o.action;
    if (id === undefined) continue;
    if (action !== 'update' && action !== 'merge' && action !== 'archive' && action !== 'keep') continue;
    out2.push({
      id, action,
      tier: o.tier === 'core' ? 'core' : o.tier === 'normal' ? 'normal' : undefined,
      scope: o.scope === 'project' || o.scope === 'role' || o.scope === 'global' || o.scope === 'agent' ? o.scope : undefined,
      project: typeof o.project === 'string' ? o.project : o.project === null ? null : undefined,
      role: typeof o.role === 'string' ? o.role.trim() : undefined,
      intoId: typeof o.into_id === 'number' ? o.into_id : undefined,
      rationale: typeof o.rationale === 'string' ? o.rationale.trim() : undefined,
    });
  }
  return out2;
}

/** Backfill of ONE scope. `dryRun` → decisions returned, NO write. */
export async function backfillScope(
  scope: 'project' | 'global',
  slug: string | null,
  opts: { dryRun?: boolean; runId?: string } = {},
): Promise<BackfillScopeResult> {
  const label = slug ?? '(global)';
  const rules = (slug
    ? dbApi.listRules({ scope: 'project', project: slug })
    : dbApi.listRules({ scope: 'global', project: null })
  ).filter((r) => r.status === 'active').slice(0, MAX_RULES_PER_SCOPE);

  const empty: BackfillScopeResult = {
    scope, label, ruleCount: rules.length, decisions: [], proposed: false,
    stats: { updated: 0, merged: 0, archived: 0, kept: 0 },
  };
  if (rules.length === 0) return empty;

  const validSlugs = new Set(listProjects().map((s) => s.toLowerCase()));
  const projectList = [...validSlugs].sort().join(', ');
  const corpus = rules.map((r) => `[${r.id}] (${r.tier}, support ${r.support}) ${r.text}`).join('\n');
  const userMsg = `# Valid projects (for re-scoping): ${projectList}\n\n# Rules of scope "${label}" to curate:\n${corpus}`;

  const { name, cfg } = baseCfg(slug);
  let outText: string;
  try {
    outText = await oneShotPrompt(name, cfg, userMsg, SYSTEM_PROMPT);
  } catch (err) {
    console.warn(`[memory-backfill] ${label}: extraction failed — ${(err as Error).message}`);
    return empty;
  }
  const byId = new Map(rules.map((r) => [r.id, r]));
  const decisions = parseDecisions(outText).filter((d) => byId.has(d.id));
  const withText = decisions.map((d) => ({ ...d, ruleText: byId.get(d.id)!.text }));

  if (opts.dryRun) {
    return { ...empty, decisions: withText };
  }

  const runId = opts.runId ?? randomUUID();
  const stats = applyBackfillDecisions(decisions, rules, scope, slug, validSlugs, runId);
  return { ...empty, decisions: withText, proposed: true, stats };
}

/** Stores the backfill decisions of one scope as proposals; logs each in memory_audit. */
export function applyBackfillDecisions(
  decisions: BackfillDecision[],
  rules: MemoryRuleRow[],
  scope: 'project' | 'global',
  slug: string | null,
  validSlugs: ReadonlySet<string>,
  runId: string,
): BackfillScopeResult['stats'] {
  const byId = new Map(rules.map((r) => [r.id, r]));
  let coreActive = rules.filter((r) => r.tier === 'core').length;
  const stats = { updated: 0, merged: 0, archived: 0, kept: 0 };
  const pending = new Set(dbApi.listPendingProposals().filter((p) => p.action === 'update')
    .map((p) => `${p.target_rule_id}|${p.target_state}|${p.change}`));
  const propose = (rule: MemoryRuleRow, change: MemoryRuleChange, action: string, rationale: string | undefined): boolean => {
    const key = `${rule.id}|${memoryRuleState(rule)}|${JSON.stringify(change)}`;
    if (pending.has(key)) return false;
    pending.add(key);
    const proposalId = dbApi.insertProposal({
      scope: rule.scope, project: rule.project, agent: rule.agent, role: rule.role,
      kind: rule.kind, text: rule.text, rationale: rationale ?? null, source: 'backfill',
      action: 'update', targetRuleId: rule.id, target: rule, change,
    });
    dbApi.logMemoryAudit({
      runId, scope, project: slug, agent: null, action, proposalId,
      ruleId: rule.id, targetRuleId: change.into ?? null, candidateText: rule.text,
      rationale: `proposed, waiting for a person${rationale ? `: ${rationale}` : ''}`,
    });
    return true;
  };
  db.transaction(() => {
    for (const d of decisions) {
      const rule = byId.get(d.id);
      if (!rule || d.action === 'keep') { stats.kept++; continue; }
      if (d.action === 'archive') {
        if (propose(rule, { status: 'archived' }, 'archive', d.rationale)) stats.archived++; else stats.kept++;
        continue;
      }
      if (d.action === 'merge') {
        const into = d.intoId != null ? byId.get(d.intoId) : undefined;
        if (!into || into.id === d.id) { stats.kept++; continue; }
        if (propose(rule, { status: 'archived', into: into.id, intoState: memoryRuleState(into) }, 'merge', d.rationale)) stats.merged++; else stats.kept++;
        continue;
      }
      // update: re-tier and/or re-scope.
      const change: MemoryRuleChange = {};
      if (d.tier) {
        let tier = d.tier;
        if (tier === 'core' && coreActive >= settingNum('TIMON_MEMORY_CORE_CAP')) tier = 'normal';
        if (tier !== rule.tier) { change.tier = tier; if (tier === 'core') coreActive++; }
      }
      const role = (d.role ?? '').toLowerCase();
      const project = (d.project ?? '').toLowerCase();
      if (d.scope === 'role' && role && getRole(role)) {
        // Domain re-classification: the heart of this cleanup.
        Object.assign(change, { scope: 'role', role, project: null, agent: null });
      } else if (d.scope === 'project' && project && validSlugs.has(project) && !(rule.scope === 'project' && rule.project === project)) {
        Object.assign(change, { scope: 'project', project, role: null, agent: null });
      } else if (d.scope === 'global' && rule.scope !== 'global') {
        Object.assign(change, { scope: 'global', project: null, role: null, agent: null });
      }
      if (Object.keys(change).length === 0) { stats.kept++; continue; }
      if (propose(rule, change, change.scope ? 'rescope' : 'retier', d.rationale)) stats.updated++; else stats.kept++;
    }
  })();
  return stats;
}

/**
 * Full or targeted backfill. `scope`/`project` to pilot (e.g. global first),
 * `dryRun` to inspect without writing. Without a target: all projects + global.
 */
export async function runBackfill(opts: {
  project?: string | null; onlyGlobal?: boolean; dryRun?: boolean;
} = {}): Promise<{ runId: string; scopes: BackfillScopeResult[] }> {
  const runId = randomUUID();
  const scopes: BackfillScopeResult[] = [];
  const targets: Array<{ scope: 'project' | 'global'; slug: string | null }> = [];
  if (opts.project) {
    targets.push({ scope: 'project', slug: opts.project });
  } else if (opts.onlyGlobal) {
    targets.push({ scope: 'global', slug: null });
  } else {
    targets.push({ scope: 'global', slug: null });
    for (const slug of listProjects()) targets.push({ scope: 'project', slug });
  }
  for (const t of targets) {
    try {
      scopes.push(await backfillScope(t.scope, t.slug, { dryRun: opts.dryRun, runId }));
    } catch (err) {
      console.error(`[memory-backfill] ${t.slug ?? '(global)'}: ${(err as Error).message}`);
    }
  }
  return { runId, scopes };
}
