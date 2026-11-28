/**
 * Memory curator (mechanism 3/3). NIGHTLY job: per project (null slug =
 * cross-project → global rules), reads the raw facts (status `raw`), gives the
 * "smart" model (Sonnet) THE EXISTING CORPUS (with ids) + the facts, and
 * asks it for DECISIONS that become PROPOSALS only (P07.7):
 *   - new / merge / supersede → stored as pending proposals for a person
 *   - reject                  → traced, nothing stored
 * The pass never inserts an active rule and never archives or supersedes one
 * by itself. A person accepts or rejects each proposal on the Memory page.
 *
 * Economy: one Sonnet one-shot per project, once a night, on compact facts (not
 * the transcripts). Spread over the credit window. Runs under a CLI subscription
 * (not the API). Gating: TIMON_MEMORY_SYNTH_ENABLED != '0' (ON by default).
 */
import { daemonMessage } from './daemon-message.js';
import { randomUUID } from 'node:crypto';
import { db, dbApi, type LearningRow, type MemoryRuleRow } from './db.js';
import { loadConfig, type AgentConfig } from './agent.js';
import { readMeta } from './projects.js';
import { oneShotPrompt } from './summary.js';
import { getRole } from './agent-roles.js';
import { settingBool, settingNum, settingStr } from './settings.js';
import { oneShotTarget } from './backends/index.js';
import {
  backgroundCallAllowed,
  countedOneShot,
  type ModelCallRequester,
  type NightlyJobClock,
} from './background-model-calls.js';

const MAX_DECISIONS = 24;
const TICK_MS = 30 * 60_000; // checks the window every 30 min

type Action = 'new' | 'merge' | 'supersede' | 'reject';
type RuleScope = 'project' | 'role' | 'agent' | 'global';
type Decision = {
  action: Action;
  kind?: string;          // decision | pitfall | preference (new/supersede)
  text?: string;          // text of the rule (new/supersede; merge if refined)
  tier?: 'core' | 'normal';
  ruleScope?: RuleScope;  // classification: project | role | agent | global
  role?: string;          // if ruleScope='role': the targeted trade (merger, coder…)
  targetId?: number;      // existing rule targeted (merge/supersede)
  rationale?: string;
  clusterSize?: number;   // nb de faits couverts (→ support)
};

const CURATOR_SYSTEM_PROMPT = `You are the CURATOR of the memory of an agent system (dev/ops). Comparing against the WHOLE existing corpus, you decide what deserves to come in or to change.

For ONE scope you are given: (1) the EXISTING RULES with their [id], support and tier, and (2) recent RAW FACTS (each prefixed with the ROLE of the agent that produced it).

For each insight drawn from the facts, emit ONE decision:
- "new": a truly NEW, durable and ACTIONABLE insight, missing from the corpus. Give "text" (an imperative, self-contained, concise rule, written in the language the facts are written in), "kind", "tier", "cluster_size", and ITS CLASSIFICATION "rule_scope" (see below).
- "merge": the insight restates an existing rule → "target_id" of that rule. If you can REFINE it, also give "text"; otherwise omit "text".
- "supersede": the insight CONTRADICTS / replaces an existing rule that became wrong → "target_id" (the old one) + "text"/"kind"/"tier"/"rule_scope" (the new one that replaces it).
- "reject": trivial, obvious, "goes without saying", derivable from git/common sense, or already covered → "rationale". Do NOT clutter the memory with platitudes.

CLASSIFICATION "rule_scope" — DECISIVE, it is the heart of your mission:
- "role": the rule is about a JOB (the work of a role), not a specific project. E.g. merge procedure, SHA capture, Kanban blocking, dispatch routing → they apply to ALL agents of that role, whatever the project. Also give "role" = the id of the targeted role among: coder, reviewer, merger, orchestrator, ops, librarian, research. → THIS IS THE MOST FREQUENT CASE for workflow/process rules.
- "project": the rule is specific to the CODE/domain of ONE project (API, schema, conventions of that repo).
- "global": TRULY universal, all roles AND all projects (rare).
- "agent": specific to a single named agent (rare).
Always ask yourself: "would a merger of ANOTHER project need this rule?" If yes → "role":"merger". Do NOT put a job rule under "project" just because the fact comes from that project.

QUALITY over quantity:
- Reject the trivial and the redundant aggressively. Better 2 useful rules than 20 flat ones.
- Detect DUPLICATES (→ merge) and CONTRADICTIONS (→ supersede), never let two rules contradict each other.
- "tier"="core" ONLY for a FUNDAMENTAL rule. Sparingly (≤ ${settingNum('TIMON_MEMORY_CORE_CAP')}).
- PITFALLS come first: phrase the actionable PREVENTIVE rule. Invent nothing beyond the facts. Reference a "target_id" ONLY if it exists.

Produce ONLY a JSON array, nothing else:
[{"action":"new|merge|supersede|reject","kind":"decision|pitfall|preference","text":"…","tier":"core|normal","rule_scope":"project|role|global|agent","role":"merger","target_id":N,"cluster_size":N,"rationale":"…"}]
At most ${MAX_DECISIONS} decisions. If nothing deserves action: answer exactly "[]".`;

function parseDecisions(out: string): Decision[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(out);
  const body = (fenced ? fenced[1]! : out).trim();
  const start = body.indexOf('[');
  const end = body.lastIndexOf(']');
  if (start < 0 || end < start) return [];
  let arr: unknown;
  try { arr = JSON.parse(body.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const out2: Decision[] = [];
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const action = o.action;
    if (action !== 'new' && action !== 'merge' && action !== 'supersede' && action !== 'reject') continue;
    const kind = o.kind === 'decision' || o.kind === 'pitfall' || o.kind === 'preference' ? o.kind : undefined;
    const text = typeof o.text === 'string' ? o.text.trim() : undefined;
    const tier = o.tier === 'core' ? 'core' : 'normal';
    const targetId = typeof o.target_id === 'number' ? o.target_id : undefined;
    const rs = o.rule_scope;
    const ruleScope: RuleScope | undefined =
      rs === 'project' || rs === 'role' || rs === 'agent' || rs === 'global' ? rs : undefined;
    const role = typeof o.role === 'string' ? o.role.trim() : undefined;
    // Consistency guards: new/supersede require a text; merge/supersede a target.
    if ((action === 'new' || action === 'supersede') && !text) continue;
    if ((action === 'merge' || action === 'supersede') && targetId === undefined) continue;
    out2.push({
      action, kind, text, tier, targetId, ruleScope, role,
      rationale: typeof o.rationale === 'string' ? o.rationale.trim() : undefined,
      clusterSize: typeof o.cluster_size === 'number' ? o.cluster_size : undefined,
    });
    if (out2.length >= MAX_DECISIONS) break;
  }
  return out2;
}

function baseCfg(slug: string | null): { name: string; cfg: AgentConfig } {
  let cfg: AgentConfig;
  try { cfg = loadConfig(settingStr('TIMON_MEMORY_SYNTH_AGENT')); } catch { cfg = {}; }
  const cwd = (slug ? readMeta(slug).cwd : null) ?? cfg.cwd;
  return { name: settingStr('TIMON_MEMORY_SYNTH_AGENT'), cfg: { ...cfg, ...oneShotTarget(settingStr('TIMON_MEMORY_SYNTH_MODEL')), cwd: cwd ?? undefined } };
}

/** Renders the facts grouped by type — pitfalls first (preventive rules). */
function renderByKind(rows: LearningRow[]): string {
  const titles: Record<string, string> = {
    pitfall: 'Pitfalls met (→ phrase the preventive rule)',
    decision: 'Decisions taken',
    preference: 'Preferences expressed',
  };
  const sections: string[] = [];
  for (const kind of ['pitfall', 'decision', 'preference'] as const) {
    const items = rows.filter((r) => r.kind === kind);
    if (!items.length) continue;
    sections.push(`## ${titles[kind]}\n` + items.map((r, i) => `${i + 1}. [role:${r.role || '?'}] ${r.text}`).join('\n'));
  }
  return sections.join('\n\n');
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type CurationStats = { proposed: number; rejected: number; added: number; merged: number; superseded: number };

/**
 * Turns curator decisions into pending proposals only (P07.7). Never inserts
 * an active rule and never archives or supersedes one. `existing` validates
 * target_ids (anti-hallucination). Logs each decision in memory_audit.
 */
export function applyCuration(
  decisions: Decision[],
  scope: 'project' | 'global' | 'agent',
  slug: string | null,
  agent: string | null,
  existing: MemoryRuleRow[],
  runId: string,
): CurationStats {
  const stats: CurationStats = { proposed: 0, rejected: 0, added: 0, merged: 0, superseded: 0 };
  const byId = new Map(existing.map((r) => [r.id, r]));

  for (const d of decisions) {
    const auditBase = { runId, scope, project: slug, agent };
    if (d.action === 'reject') {
      dbApi.logMemoryAudit({ ...auditBase, action: 'reject', candidateText: d.text ?? null, rationale: d.rationale ?? null });
      stats.rejected++;
      continue;
    }
    if (d.action === 'merge') {
      const target = d.targetId != null ? byId.get(d.targetId) : undefined;
      if (!target) continue; // hallucinated target → ignored
      const text = (d.text && d.text !== target.text) ? d.text : target.text;
      const rationale = [
        d.rationale ?? 'synthesis proposes a merge',
        `target_rule_id=${target.id}`,
        d.text && d.text !== target.text ? 'refined_text' : 'support_only',
      ].join('; ');
      const proposalId = dbApi.insertProposal({
        scope: target.scope, project: target.project, agent: target.agent,
        kind: target.kind, text, rationale, clusterSize: d.clusterSize ?? 1, source: 'synthesis',
        role: target.role, action: 'merge', targetRuleId: target.id, target,
      });
      dbApi.logMemoryAudit({
        ...auditBase, action: 'merge', targetRuleId: target.id,
        candidateText: d.text ?? null, rationale, proposalId,
      });
      stats.proposed++;
      stats.merged++;
      continue;
    }
    // new / supersede → proposal only; active rules stay untouched.
    let effScope: RuleScope = d.ruleScope ?? scope;
    let project: string | null = slug;
    let ruleAgent: string | null = agent;
    let role: string | null = null;
    if (effScope === 'role') {
      if (d.role && getRole(d.role)) { role = d.role; project = null; ruleAgent = null; }
      else effScope = slug ? 'project' : 'global';
    }
    if (effScope === 'agent' && !ruleAgent) effScope = slug ? 'project' : 'global';
    if (effScope === 'project' && !project) effScope = 'global';
    if (effScope === 'project') ruleAgent = null;
    if (effScope === 'global') { project = null; ruleAgent = null; }
    if (!d.text) continue;
    // A replacement of a rule that is not in the corpus replaces nothing: hallucinated, ignored.
    const replaced = d.action === 'supersede' ? byId.get(d.targetId ?? -1) : undefined;
    if (d.action === 'supersede' && !replaced) continue;
    const rationale = d.action === 'supersede'
      ? `${d.rationale ?? 'synthesis proposes a replacement'}; target_rule_id=${d.targetId ?? '?'}`
      : (d.rationale ?? 'synthesis proposes a new rule');
    const proposalId = dbApi.insertProposal({
      scope: effScope, project, agent: ruleAgent,
      kind: d.kind ?? 'pitfall', text: d.text, rationale,
      clusterSize: d.clusterSize ?? 1, source: 'synthesis', role, tier: d.tier ?? null,
      action: d.action === 'supersede' ? 'supersede' : 'new',
      targetRuleId: replaced?.id ?? null, target: replaced,
    });
    dbApi.logMemoryAudit({
      ...auditBase,
      action: d.action === 'supersede' ? 'supersede' : 'new',
      targetRuleId: d.action === 'supersede' ? d.targetId ?? null : null,
      candidateText: d.text, rationale, proposalId,
    });
    stats.proposed++;
    if (d.action === 'supersede') stats.superseded++;
    else stats.added++;
  }
  return stats;
}

/**
 * Stores a run: the facts are consumed with the proposals and journal rows they
 * led to, or not at all (the next run reads them again).
 */
export function storeCuration(
  facts: LearningRow[], ...curation: Parameters<typeof applyCuration>
): CurationStats {
  return db.transaction(() => {
    // A run by hand may overlap the nightly one: the facts are the first one's.
    if (!dbApi.learningsStillRaw(facts.map((r) => r.id))) {
      return { proposed: 0, rejected: 0, added: 0, merged: 0, superseded: 0 };
    }
    const stats = applyCuration(...curation);
    // Even with 0 decisions: analysed, no point submitting them again.
    dbApi.markLearningsSynthesized(facts.map((r) => r.id));
    return stats;
  })();
}

/** Curation of a scope (null slug = cross-project → global rules). */
async function curateProject(slug: string | null, requestedBy: ModelCallRequester): Promise<void> {
  const all = dbApi.listRawLearnings(slug);
  if (all.length < settingNum('TIMON_MEMORY_SYNTH_MIN_FACTS')) return;
  if (requestedBy !== 'person' && !backgroundCallAllowed('memory_synth')) return;
  const rows = all.slice(0, settingNum('TIMON_MEMORY_SYNTH_MAX_FACTS'));
  const label = slug ?? '(global)';
  const scope: 'project' | 'global' = slug ? 'project' : 'global';

  // Existing ACTIVE corpus of the scope, with ids/tier/support → the curator can
  // reference an id for merge/supersede.
  const existing = (slug
    ? dbApi.listRules({ scope: 'project', project: slug })
    : dbApi.listRules({ scope: 'global', project: null })
  ).filter((r) => r.status === 'active').slice(0, 60);

  const corpusBlock = existing.length
    ? `# Existing corpus (reference an [id] for merge/supersede):\n${existing
        .map((r) => `[${r.id}] (${r.tier}, support ${r.support}) ${r.text}`)
        .join('\n')}\n\n`
    : '# Existing corpus: (empty)\n\n';
  const userMsg = `${corpusBlock}# Recent raw facts — scope ${label}\n\n${renderByKind(rows)}`;

  const { name, cfg } = baseCfg(slug);
  let out: string;
  try {
    out = await countedOneShot('memory_synth', requestedBy, (beforeLaunch) =>
      oneShotPrompt(name, cfg, userMsg, CURATOR_SYSTEM_PROMPT, undefined, undefined, beforeLaunch));
  } catch (err) {
    console.warn(`[memory-curate] ${label}: extraction failed — ${(err as Error).message}`);
    return;
  }
  const decisions = parseDecisions(out);

  const runId = randomUUID();
  const stats = storeCuration(rows, decisions, scope, slug, null, existing, runId);
  if (decisions.length === 0) {
    console.log(`[memory-curate] ${label}: ${rows.length} facts analysed, 0 decision`);
    return;
  }

  if (stats.proposed === 0 && stats.rejected === decisions.length) {
    console.log(`[memory-curate] ${label}: ${rows.length} facts → all rejected (${stats.rejected})`);
    return;
  }
  // Digest: proposals wait for a person on /memory.
  if (stats.proposed > 0) {
    dbApi.createNotification({
      id: randomUUID(),
      type: 'report',
      title: `Memory proposals — ${label}`,
      body: `${stats.proposed} proposal(s) waiting for a person (${stats.rejected} rejected by the curator). Review them in /memory.`,
      message: daemonMessage('memory_proposals_waiting', {
        label, proposed: stats.proposed, rejected: stats.rejected,
      }),
      anchor: `/memory?run=${runId}`,
    });
  }
  console.log(`[memory-curate] ${label}: ${rows.length} facts → ${stats.proposed} proposed, ${stats.rejected} reject`);
}

async function runSynthesisPass(requestedBy: ModelCallRequester = 'background'): Promise<void> {
  const slugs = dbApi.projectsWithRawLearnings();
  if (!slugs.length) return;
  console.log(`[memory-curate] nightly pass: ${slugs.length} target(s) with raw facts`);
  for (const slug of slugs) {
    try { await curateProject(slug, requestedBy); } catch (err) {
      console.error(`[memory-curate] error ${slug ?? '(global)'}: ${(err as Error).message}`);
    }
    await delay(settingNum('TIMON_MEMORY_SYNTH_SPACING_MS')); // credit spacing
  }
}

export function startMemorySynthesizer(deps: NightlyJobClock = {}): () => void {
  if (!settingBool('TIMON_MEMORY_SYNTH_ENABLED')) {
    console.log('[memory-curate] disabled (TIMON_MEMORY_SYNTH_ENABLED=0)');
    return () => { /* nothing was started */ };
  }
  const nowFn = deps.now ?? (() => new Date());
  const setInt = deps.setInterval ?? setInterval;
  const clearInt = deps.clearInterval ?? clearInterval;
  const tickMs = deps.tickMs ?? TICK_MS;
  let lastRunDay = '';
  const tick = () => {
    const now = nowFn();
    const day = now.toISOString().slice(0, 10);
    const h = now.getHours();
    if (day === lastRunDay) return;
    if (h < settingNum('TIMON_MEMORY_SYNTH_HOUR') || h >= settingNum('TIMON_MEMORY_SYNTH_HOUR') + settingNum('TIMON_MEMORY_SYNTH_WINDOW_H')) return;
    lastRunDay = day;
    runSynthesisPass('background').catch((err) => console.error(`[memory-curate] pass failed: ${(err as Error).message}`));
  };
  const timer = setInt(tick, tickMs);
  console.log(`[memory-curate] active (window ${settingNum('TIMON_MEMORY_SYNTH_HOUR')}h–${settingNum('TIMON_MEMORY_SYNTH_HOUR') + settingNum('TIMON_MEMORY_SYNTH_WINDOW_H')}h, model ${settingStr('TIMON_MEMORY_SYNTH_MODEL')})`);
  return () => clearInt(timer);
}

/** Triggers an immediate pass (debug / manual test via endpoint). Person HTTP. */
export async function runSynthesisNow(): Promise<void> {
  await runSynthesisPass('person');
}
