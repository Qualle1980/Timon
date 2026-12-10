/**
 * Read side and rule removal of Timon's memory, shared by the HTTP routes, the
 * CLI / MCP tools that call them, and `ctx.memory` (`plugins/memory-facade.ts`).
 * Extracted verbatim from `plugins-bundled/memory/routes.ts`.
 */
import { dbApi, type DbViewer, type MemoryProposalRow, type MemoryRuleChange, type MemoryRuleRow, type MemoryRuleTrust } from './db.js';
import { emitMemoryRuleEvent, type PluginMemoryActor } from './memory-rule-events.js';
import { acceptMemoryProposal, agentsOfProject, deleteMemoryRuleAndFence, reviseMemoryRule } from './memory-session-fence.js';
import { announceMemoryProposal } from './memory-proposal-notice.js';
import { listProjects } from './projects.js';
import { settingNum } from './settings.js';
import { scopedDb } from './users/scoped-db.js';
import type { MemoryOverview, MemorySearchResult } from './plugins/contract/memory.js';
export type { MemoryOverview, MemorySearchResult } from './plugins/contract/memory.js';

/* Cross-cutting search through ALL of memory (DB) — serves as a "pull" tool for a
   supervisor (_main via `timon memory search`). Rules via FTS5 + learnings via
   LIKE, deduplicated. */
const SEARCH_SNIPPET = 240;

/** Who a mission is to the memory: its agent, and that agent's project and role. */
export type MemoryReader = { agent: string; project: string | null; role: string | null };

/** The rules a mission may read: those its own recall could bring. */
export function ruleReadableBy(r: MemoryRuleRow, reader: MemoryReader): boolean {
  return r.status === 'active' && (r.scope === 'global'
    || (r.scope === 'role' && r.role !== null && r.role === reader.role && (r.project === null || r.project === reader.project))
    || (r.scope === 'project' && r.project !== null && r.project === reader.project)
    || (r.scope === 'agent' && r.agent === reader.agent));
}

/** `reader`: a mission, which sees and counts what its own agent and project hold only. */
export function memoryOverview(viewer: DbViewer | null, reader?: MemoryReader): MemoryOverview {
  const c = dbApi.memoryCounts(reader);
  const rules = reader ? dbApi.listRules().filter((r) => ruleReadableBy(r, reader)).length : c.rules;
  const projects = reader ? Number(reader.project !== null) : listProjects().length;
  const pending = scopedDb(viewer).listPendingProposals().filter((p) => !reader
    || (p.scope === 'agent' && p.agent === reader.agent)
    || (p.scope === 'project' && p.project !== null && p.project === reader.project));
  // `hash` = stringified id → keeps the contract of the accept/reject route
  // (the UI POSTing to /proposals/:hash keeps working unchanged).
  const proposals = pending.map((p) => ({
    id: p.id, hash: String(p.id), slug: p.project, scope: p.scope,
    kind: p.kind, text: p.text, rationale: p.rationale, count: p.cluster_size,
    ts: new Date(p.created_at).toISOString(),
    agent: p.agent, role: p.role, tier: p.tier, action: p.action,
    ...targetView(p, reader !== undefined),
  }));
  return {
    counts: { facts: c.learnings, pitfalls: c.pitfalls, rules, pending: pending.length, projects },
    proposals,
  };
}

/**
 * What a proposal changes, without its bookkeeping. A rule that changed since
 * may be out of a mission's reach now: the mission gets no text of it.
 */
function targetView(p: MemoryProposalRow, mission: boolean): Pick<MemoryOverview['proposals'][number], 'target' | 'targetText' | 'change' | 'stale'> {
  const stale = dbApi.proposalStale(p);
  const ruleOf = (id: number | null) => (id === null || (stale && mission) ? undefined : dbApi.getRule(id));
  const rule = ruleOf(p.target_rule_id);
  const { into, intoState: _state, ...fields } = JSON.parse(p.change ?? '{}') as MemoryRuleChange;
  const change = p.change === null ? null : into === undefined ? fields : { ...fields, intoText: ruleOf(into)?.text ?? null };
  const target = rule ? { scope: rule.scope, project: rule.project, agent: rule.agent, role: rule.role, tier: rule.tier } : null;
  return { target, targetText: rule?.text ?? null, change, stale };
}

/** `onlySource` restricts the hits to the rules carrying that `source` (a plugin's own). */
export function searchMemoryHits(
  rawQuery: string,
  onlySource?: string,
  opts: { project?: string | null; includeGlobal?: boolean; reader?: { agent: string; role: string | null } } = {},
): MemorySearchResult {
  const q = String(rawQuery ?? '').trim();
  if (!q) return { q: '', count: 0, hits: [] };
  const hits = dbApi.searchMemory(q, settingNum('TIMON_MEMORY_SEARCH_CAP'), onlySource, {
    project: opts.project,
    agents: opts.project && !opts.reader ? agentsOfProject(opts.project) : undefined,
    includeGlobal: opts.includeGlobal,
    reader: opts.reader,
    activeOnly: true,
  });
  const out = hits.map((h) => ({
    scope: h.scope, id: h.id, file: h.file, kind: h.kind,
    text: h.text.length > SEARCH_SNIPPET ? h.text.slice(0, SEARCH_SNIPPET) + '…' : h.text,
    trust: h.trust,
  }));
  return { q, count: out.length, truncated: out.length >= settingNum('TIMON_MEMORY_SEARCH_CAP'), hits: out };
}

/**
 * Deletes a rule, audits it, and fences the sessions of the agents it may have
 * reached (`memory-session-fence.ts`): `freshConversation` names them, their
 * next mission does not resume a session that still holds the rule.
 * `undefined` when the rule does not exist.
 */
export function removeMemoryRule(
  id: number,
  actor: PluginMemoryActor = { kind: 'manual', id: null },
): { rule: MemoryRuleRow; freshConversation: string[] } | undefined {
  const removed = deleteMemoryRuleAndFence(id);
  if (!removed) return undefined;
  const cur = removed.rule;
  dbApi.logMemoryAudit({
    scope: cur.scope, project: cur.project, agent: cur.agent,
    // No text: the journal records that the rule went, not what it said.
    action: 'manual_delete', ruleId: id, candidateText: null,
  });
  emitMemoryRuleEvent('memory_rule_removed', cur, actor);
  return removed;
}

/** `removeMemoryRule` for the callers that only need the deleted row. */
export function deleteMemoryRule(id: number, actor: PluginMemoryActor = { kind: 'manual', id: null }): MemoryRuleRow | undefined {
  return removeMemoryRule(id, actor)?.rule;
}

/**
 * Manual edit of a rule. An edit that takes something away from the agents
 * (text, audience, deactivation) fences the agents the OLD rule reached, as a
 * deletion does; `freshConversation` names them. `undefined` when the rule
 * does not exist. A new wording is `author`'s, not its former writer's.
 */
export function editMemoryRule(
  id: number,
  patch: Parameters<typeof dbApi.updateRule>[1],
  author: { trust: MemoryRuleTrust; actor: string | null },
): { rule: MemoryRuleRow; freshConversation: string[] } | undefined {
  const reworded = patch.text !== undefined && patch.text !== dbApi.getRule(id)?.text;
  return reviseMemoryRule(id, reworded ? { ...patch, ...author, mission_id: null } : patch);
}

/** The proposal waiting with the same words for the same target, if one was sent before. */
function waitingProposal(input: Parameters<typeof dbApi.insertProposal>[0]): MemoryProposalRow | undefined {
  return dbApi.listPendingProposals().find((p) => p.action === 'new' && (input.action ?? 'new') === 'new'
    && p.text === input.text && p.kind === input.kind && p.source === (input.source ?? 'synthesis') && p.scope === (input.scope ?? 'project')
    && p.project === (input.project ?? null) && p.agent === (input.agent ?? null) && p.role === (input.role ?? null)
    && (p.tier ?? 'normal') === (input.tier ?? 'normal') && p.owner_user_id === (input.ownerUserId ?? null));
}

/** Stores a proposal and returns it to the caller that made it: the waiting one when the same was sent before. */
export function addMemoryProposal(input: Parameters<typeof dbApi.insertProposal>[0]): MemoryProposalRow {
  const waiting = waitingProposal(input);
  if (waiting) return waiting;
  const proposal = dbApi.getProposal(dbApi.insertProposal(input))!;
  // A new card only: the one sent again already has its "Need you" card.
  announceMemoryProposal(proposal);
  return proposal;
}

/**
 * A rule the General proposes for its OWN agent scope (live test 09/12/2026): it is active at
 * once, through the same acceptance as a person's yes (trust `proposal_accepted`), instead of
 * waiting on the person. It reaches only the General itself, and the person can still delete it
 * on the Memory page. When the acceptance refuses it, the proposal waits for a person as usual.
 */
export function adoptOwnMemoryProposal(
  input: Parameters<typeof dbApi.insertProposal>[0],
  actor: string | null,
): { proposal: MemoryProposalRow; rule: MemoryRuleRow | undefined } {
  const proposal = waitingProposal(input) ?? dbApi.getProposal(dbApi.insertProposal(input))!;
  const rule = acceptMemoryProposal(proposal, 'accepted', actor);
  if (!rule) {
    announceMemoryProposal(proposal);
    return { proposal, rule: undefined };
  }
  return { proposal: dbApi.getProposal(proposal.id) ?? proposal, rule };
}
