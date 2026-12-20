/**
 * Module `memory` — TIMON's memory: rules injected at spawn, raw facts,
 * agent and project memories, promotion proposals, agent docs.
 * Tier `core`: the agents' preamble depends on it.
 *
 * Routes extracted verbatim from `index.ts` (step 1.4).
 */
import { normalizeAgentNameParam } from '../../agent-name-param.js';
import express, { type Request, type Response, type Router } from 'express';
import { z } from 'zod';
import { AGENT_DOC_MAX_BYTES, canonicalAgentName, deleteDoc, deleteMemory, getAgent, listDocs, listMemory, loadConfig, projectFromCwd, readDoc, readMemory, writeDoc, writeMemory } from '../../agent.js';
import { dbApi } from '../../db.js';
import { adviserConfigured, lastAdviserRunAt, listAdoptedByAdviser, proposalAdviserReason, proposalAdviserReasonDe, proposalAdviserView } from '../../evening-adviser.js';
import { delegatingAgent, delegationRefusal, tokenMission } from '../../delegation-guard.js';
import {
  forbidden,
  isMissionAuth,
  isPersonAuth,
  rejectIfDenied,
  rejectUnlessAny,
  rejectUnlessAskedByPerson,
  requireAuth,
  requestAllowsMemoryWrite,
  requestMayWriteGlobalOrCore,
  viewerFromRequest,
} from '../../users/identity.js';
import { registerVaultRoutes } from './vault-routes.js';
import { recordWriteOrigin } from '../../write-origin.js';
import { promptRewriteRefusal, rejectOverride } from '../../users/privileged-overrides.js';
import { scopedDb } from '../../users/scoped-db.js';
import { runBackfill } from '../../memory-backfill.js';
import { MemoryRuleError, addMemoryRule, datedEventNote, RULE_KINDS, RULE_SCOPES } from '../../memory-rule-add.js';
import { addMemoryProposal, adoptOwnMemoryProposal, editMemoryRule, memoryOverview, removeMemoryRule, ruleReadableBy, searchMemoryHits, type MemoryReader } from '../../memory-queries.js';
import { mainAgentName } from '../../main-agent.js';
import { acceptMemoryProposal } from '../../memory-session-fence.js';
import { closeMemoryProposalCard } from '../../memory-proposal-notice.js';
import { runSynthesisNow } from '../../memory-synthesize.js';
import { deleteProjectMemory, listProjectMemory, readProjectMemory, writeProjectMemory } from '../../projects.js';
import { apiError } from '../../api-error.js';
import {
  backgroundCallDay,
  listBackgroundModelCallCounts,
  listOneShotProviderMoves,
} from '../../background-model-calls.js';

/**
 * SECU-USERS U-2: agent memory, docs and learnings are secret-bearing
 * (SECURITY.md §6.5) and belong to no owned table, so nothing else scopes
 * them. Reads need `agents:read` (or `manage`); writes are `agents:manage`
 * for an agent and `projects:manage` for a project's shared memory.
 */
const AGENT_READ = ['agents:read', 'agents:manage'] as const;

/** The text parser bounds a `text/plain` doc (the UI); a JSON one (CLI, MCP)
 *  only meets the daemon's 25 MB parser, so the ceiling is enforced on the
 *  content itself, whatever carried it. */
const DOC_MAX_BYTES = AGENT_DOC_MAX_BYTES;

/** `{ content }` from the CLI and MCP; `text/plain` from the UI, where an
 *  empty body arrives as `{}` or nothing: the editor saving an emptied doc.
 *  A JSON `{}` is not that, and must not wipe the doc. */
const jsonDocBodySchema = z.object({ content: z.string() }).strict();
const textDocBodySchema = z.union([z.string(), z.object({}).strict(), z.undefined()]);

/**
 * The agent whose identity docs a write may touch, or `null` once refused.
 * Every `*.md` at the agent root is injected into the missions it runs
 * (`loadIdentityDocs`), so writing one rewrites its prompt: a mission-bound
 * caller obeys the prompt-rewrite guard — itself, or an agent it orchestrates
 * that runs no higher than it (TODO #240) — and only on an agent that exists,
 * since the delegation check lets an unknown target through and `writeDoc`
 * would create its directory. Humans and operators keep `agents:manage` alone.
 */
function docWriteTarget(req: Request<{ name: string; file: string }>, res: Response): string | null {
  if (rejectIfDenied(req, res, 'agents:manage')) return null;
  let name: string;
  let exists: boolean;
  try {
    name = canonicalAgentName(req.params.name);
    exists = getAgent(name) !== null;
  } catch (err) {
    res.status(400).json(apiError('agent_doc_refused', (err as Error).message, { detail: (err as Error).message }));
    return null;
  }
  if (!exists && delegatingAgent(req) !== null) {
    res.status(404).json(apiError('agent_not_found', 'agent not found'));
    return null;
  }
  const refusal = promptRewriteRefusal(req, name);
  if (refusal) {
    rejectOverride(req, res, 'agent.doc_write_denied', `agent:${name}/${req.params.file}`, refusal);
    return null;
  }
  return name;
}

/** Who acts, for a rule's lifecycle event: the agent of a mission, else the account. */
function requestActor(req: Request): { kind: string; id: string | null } {
  const agent = delegatingAgent(req);
  if (agent) return { kind: 'agent', id: agent };
  return req.auth?.user ? { kind: 'user', id: req.auth.user.id } : { kind: 'manual', id: null };
}

/** Project the authenticated mission started in, never from the body. */
function missionProject(req: Request): string | null {
  const mission = tokenMission(req);
  return mission ? mission.memory_project === null ? agentProject(mission.agent_name) : mission.memory_project || null : null;
}

function agentProject(agent: string): string | null {
  try {
    const cfg = loadConfig(agent);
    return cfg.project ?? projectFromCwd(cfg.cwd) ?? null;
  } catch {
    return null;
  }
}

/** Agent and role of the authenticated mission: whose own rules it may read. */
function missionReader(req: Request): { agent: string; role: string | null } {
  const agent = tokenMission(req)?.agent_name ?? '';
  try { return { agent, role: loadConfig(agent).role ?? null }; } catch { return { agent, role: null }; }
}

/**
 * A mission keeps the memory files of its own agent, or of one it orchestrates,
 * and of its own project: what it writes there is read by the missions after it.
 */
function rejectForeignMemoryFile(req: Request, res: Response, target: { agent: string } | { project: string }): boolean {
  if (!isMissionAuth(req.auth)) return false;
  const refusal = 'agent' in target
    // The delegation check lets an unknown target through, and the write would create it.
    ? (getAgent(target.agent) === null ? `agent "${target.agent}" does not exist` : promptRewriteRefusal(req, target.agent))
    : target.project === missionProject(req) ? null : `project "${target.project}" is not the project of this mission`;
  if (!refusal) return false;
  const name = 'agent' in target ? `agent:${target.agent}` : `project:${target.project}`;
  rejectOverride(req, res, 'memory.file_write_denied', `${name}/${req.params.file}`, refusal);
  return true;
}

/** A mission reads the memory of its own agent, of one it orchestrates, and of its own project. */
function rejectForeignMemoryRead(req: Request, res: Response, target: { agent: string } | { project: string }): boolean {
  if (!isMissionAuth(req.auth)) return false;
  const refusal = 'agent' in target
    ? (getAgent(target.agent) === null ? `agent "${target.agent}" does not exist` : delegationRefusal(req, target.agent))
    : target.project === missionProject(req) ? null : `project "${target.project}" is not the project of this mission`;
  if (!refusal) return false;
  const name = 'agent' in target ? `agent:${target.agent}` : `project:${target.project}`;
  rejectOverride(req, res, 'memory.read_denied', name, refusal);
  return true;
}

/** What a mission may read of lists that span agents and projects; undefined for everyone else. */
function missionScope(req: Request): MemoryReader | undefined {
  return isMissionAuth(req.auth) ? { ...missionReader(req), project: missionProject(req) } : undefined;
}

/** A list that spans agents: the right the memory files need. A mission's is bounded to its own. */
function rejectMemoryRead(req: Request, res: Response): boolean {
  return !isMissionAuth(req.auth) && rejectUnlessAny(req, res, AGENT_READ);
}

function wantsGlobalOrCore(body: Record<string, unknown>): boolean {
  return body.scope === 'global' || body.tier === 'core';
}

/** 403 unless the caller may write active rules (missions only propose). */
function rejectUnlessMemoryWrite(req: Request, res: Response): boolean {
  if (!req.auth) {
    res.status(401).json(apiError('unauthorized', 'authentication required'));
    return true;
  }
  if (isMissionAuth(req.auth)) {
    forbidden(req, res, {
      kind: 'permission',
      permission: 'memory:write',
      reason: 'mission tokens may only propose memory rules',
      hint: 'A person accepts or rejects the proposal on the Memory page.',
    });
    return true;
  }
  if (!requestAllowsMemoryWrite(req)) {
    return rejectIfDenied(req, res, 'memory:write');
  }
  return false;
}

export function registerRoutes(app: Router): void {
  registerVaultRoutes(app);
  // The writer of an agent, for the `agent_*` events its write causes.
  app.use('/api/agents', recordWriteOrigin);
  normalizeAgentNameParam(app);
  app.get('/api/agents/:name/memory', (req, res) => {
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    if (rejectForeignMemoryRead(req, res, { agent: req.params.name })) return;
    try {
      res.json({ files: listMemory(req.params.name) });
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/agents/:name/memory/:file', (req, res) => {
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    if (rejectForeignMemoryRead(req, res, { agent: req.params.name })) return;
    try {
      const content = readMemory(req.params.name, req.params.file);
      if (content === null) {
        res.status(404).json(apiError('memory_file_not_found', 'memory file not found'));
        return;
      }
      res.type('text/plain; charset=utf-8').send(content);
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.put('/api/agents/:name/memory/:file', express.text({ type: '*/*', limit: '2mb' }), (req, res) => {
    if (rejectIfDenied(req, res, 'agents:manage')) return;
    if (rejectForeignMemoryFile(req, res, { agent: req.params.name })) return;
    try {
      const content = typeof req.body === 'string' ? req.body : '';
      const info = writeMemory(req.params.name, req.params.file, content);
      res.json(info);
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.delete('/api/agents/:name/memory/:file', (req, res) => {
    if (rejectIfDenied(req, res, 'agents:manage')) return;
    if (rejectForeignMemoryFile(req, res, { agent: req.params.name })) return;
    try {
      const ok = deleteMemory(req.params.name, req.params.file);
      if (!ok) {
        res.status(404).json(apiError('memory_file_not_found', 'memory file not found'));
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/projects/:slug/memory', (req, res) => {
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    if (rejectForeignMemoryRead(req, res, { project: req.params.slug })) return;
    try {
      res.json({ files: listProjectMemory(req.params.slug) });
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/projects/:slug/memory/:file', (req, res) => {
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    if (rejectForeignMemoryRead(req, res, { project: req.params.slug })) return;
    try {
      const content = readProjectMemory(req.params.slug, req.params.file);
      if (content === null) {
        res.status(404).json(apiError('memory_file_not_found', 'memory file not found'));
        return;
      }
      res.type('text/plain; charset=utf-8').send(content);
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.put('/api/projects/:slug/memory/:file', express.text({ type: '*/*', limit: '2mb' }), (req, res) => {
    if (rejectIfDenied(req, res, 'projects:manage')) return;
    if (rejectForeignMemoryFile(req, res, { project: req.params.slug })) return;
    try {
      const content = typeof req.body === 'string' ? req.body : '';
      const info = writeProjectMemory(req.params.slug, req.params.file, content);
      res.json(info);
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.delete('/api/projects/:slug/memory/:file', (req, res) => {
    if (rejectIfDenied(req, res, 'projects:manage')) return;
    if (rejectForeignMemoryFile(req, res, { project: req.params.slug })) return;
    try {
      const ok = deleteProjectMemory(req.params.slug, req.params.file);
      if (!ok) {
        res.status(404).json(apiError('memory_file_not_found', 'memory file not found'));
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/memory/overview', (req, res) => {
    // Who may accept a proposal may see it; the list is the viewer's own.
    if (!isMissionAuth(req.auth) && rejectUnlessAny(req, res, [...AGENT_READ, 'memory:write'])) return;
    try {
      const viewer = viewerFromRequest(req);
      const overview = memoryOverview(viewer, missionScope(req));
      const proposals = scopedDb(viewer);
      res.json({
        ...overview,
        proposals: overview.proposals.map((p) => ({
          ...p,
          textDe: proposals.getProposal(p.id)?.text_de ?? null,
          adviserReason: proposalAdviserReason(p.id),
          adviserReasonDe: proposalAdviserReasonDe(p.id),
        })),
      });
    } catch (err) {
      res.status(500).json(apiError('memory_read_failed', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  /** Today's background model-call counters and recent one-shot provider moves. */
  app.get('/api/background-model-calls', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    try {
      const day = backgroundCallDay();
      res.json({
        day,
        counts: listBackgroundModelCallCounts(day),
        // A move names an agent of any account.
        moves: req.auth?.isSuperadmin && req.auth.kind !== 'api-token' ? listOneShotProviderMoves(50) : [],
      });
    } catch (err) {
      res.status(500).json(apiError('background_model_calls_failed', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/agents/:name/learnings', (req, res) => {
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    if (rejectForeignMemoryRead(req, res, { agent: req.params.name })) return;
    try {
      res.json({ facts: dbApi.groupedLearnings(req.params.name, !isMissionAuth(req.auth) ? undefined : canonicalAgentName(req.params.name) === tokenMission(req)?.agent_name ? missionProject(req) : agentProject(req.params.name)) });
    } catch (err) {
      res.status(400).json(apiError('memory_file_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  const decideMemoryProposal = (req: Request, res: Response, rawId: string): void => {
    try {
      if (rejectUnlessMemoryWrite(req, res)) return;
      if (!isPersonAuth(req.auth)) {
        forbidden(req, res, {
          kind: 'permission',
          permission: 'memory:write',
          reason: 'only a signed-in person may accept or reject a memory proposal',
          hint: 'Open the Memory page while signed in.',
        });
        return;
      }
      const id = Number(rawId);
      const action = (req.body as { action?: string } | undefined)?.action;
      if (action !== 'accept' && action !== 'reject') {
        res.status(400).json(apiError('proposal_action_invalid', 'action must be accept|reject'));
        return;
      }
      if (!Number.isInteger(id)) { res.status(400).json(apiError('proposal_id_invalid', 'invalid proposal id')); return; }
      const p = scopedDb(viewerFromRequest(req)).getProposal(id);
      if (!p) { res.status(404).json(apiError('proposal_not_found', 'proposal not found')); return; }
      const status = action === 'accept' ? 'accepted' : 'rejected';
      const changed = p.status === 'pending';
      let rule = undefined as ReturnType<typeof dbApi.decideProposal>;
      if (changed && status === 'accepted' && dbApi.proposalStale(p)) {
        res.status(409).json(apiError('proposal_refused', 'the rule this proposal changes, or the project it is for, is gone or was changed since', { detail: 'the rule this proposal changes, or the project it is for, is gone or was changed since' }));
        return;
      }
      if (changed && status === 'accepted' && dbApi.proposalLowersCoreRule(p)) {
        res.status(409).json(apiError('proposal_refused', 'the same rule is already core where this moves it; it would stay core, not take the lower level', { detail: 'the same rule is already core where this moves it; it would stay core, not take the lower level' }));
        return;
      }
      if (changed) {
        const actor = requestActor(req);
        rule = acceptMemoryProposal(p, status, actor.id);
      } else {
        // Decided elsewhere before this click: a card still open for it is stale.
        closeMemoryProposalCard(p.id);
      }
      res.json({ ok: true, changed, status: changed ? status : p.status, ...(rule ? { rule } : {}) });
    } catch (err) {
      res.status(400).json(apiError('proposal_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  };

  app.post('/api/memory/projects/:slug/proposals/:hash', (req, res) => {
    decideMemoryProposal(req, res, req.params.hash);
  });

  app.post('/api/memory/proposals/:id', (req, res) => {
    decideMemoryProposal(req, res, req.params.id);
  });

  app.post('/api/memory/rules', (req, res) => {
    try {
      if (!req.auth) {
        res.status(401).json(apiError('unauthorized', 'authentication required'));
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const actor = requestActor(req);

      // P07.2: a mission token may only propose. Project and owner come from
      // the authenticated mission, never from the request body.
      if (isMissionAuth(req.auth)) {
        const missionId = req.auth.missionId!;
        const mission = tokenMission(req);
        if (!mission) {
          res.status(404).json(apiError('mission_not_found', 'mission not found'));
          return;
        }
        const project = missionProject(req);
        const kind = typeof body.kind === 'string' && body.kind ? body.kind : 'pitfall';
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) {
          res.status(400).json(apiError('memory_rule_refused', 'text is required and cannot be empty', { detail: 'text is required and cannot be empty' }));
          return;
        }
        if (!(RULE_KINDS as readonly string[]).includes(kind)) {
          res.status(400).json(apiError('memory_rule_refused', `invalid kind '${kind}' — expected: ${RULE_KINDS.join('|')}`, { detail: `invalid kind '${kind}' — expected: ${RULE_KINDS.join('|')}` }));
          return;
        }
        // A dated event is no rule: it would only wait on a person to be refused.
        if (datedEventNote(text)) {
          const why = 'a rule is a lasting instruction; this text reports what happened on a date. Note the event in the vault, or state the rule without the date';
          res.status(400).json(apiError('memory_rule_refused', why, { detail: why }));
          return;
        }
        if (body.scope !== undefined && body.scope !== '' && !(RULE_SCOPES as readonly unknown[]).includes(body.scope)) {
          res.status(400).json(apiError('memory_rule_refused', `invalid scope '${String(body.scope)}' — expected: ${RULE_SCOPES.join('|')}`, { detail: `invalid scope '${String(body.scope)}' — expected: ${RULE_SCOPES.join('|')}` }));
          return;
        }
        const scope = project && typeof body.scope === 'string' && body.scope && body.scope !== 'agent' ? 'project' : 'agent';
        const target = { scope, project: scope === 'project' ? project : null, agent: scope === 'agent' ? mission.agent_name : null };
        const same = dbApi.findActiveRuleByText({ ...target, text });
        if (same) throw new MemoryRuleError(`rule already present (id ${same.id}) on this scope — nothing proposed`, 409, same);
        const input = {
          ...target,
          kind,
          text,
          rationale: typeof body.rationale === 'string' ? body.rationale : 'proposed by a mission',
          source: 'mission',
          missionId,
          ownerUserId: mission.owner_user_id,
        };
        // The General's rule for itself is active at once (live test 09/12/2026); the person can still delete it.
        const general = mainAgentName();
        if (scope === 'agent' && general && mission.agent_name.toLowerCase() === general.toLowerCase()) {
          const own = adoptOwnMemoryProposal(input, actor.id);
          if (own.rule) {
            res.status(201).json({
              ok: true,
              proposed: false,
              status: 'active',
              message: 'your own rule is active now; the person can still delete it',
              proposal: own.proposal,
              rule: own.rule,
            });
            return;
          }
          res.status(201).json({ ok: true, proposed: true, status: 'proposed', message: 'proposed, waiting for a person', proposal: own.proposal });
          return;
        }
        const proposal = addMemoryProposal(input);
        res.status(201).json({
          ok: true,
          proposed: true,
          status: 'proposed',
          message: 'proposed, waiting for a person',
          proposal,
        });
        return;
      }

      if (!requestAllowsMemoryWrite(req)) {
        rejectIfDenied(req, res, 'memory:write');
        return;
      }
      if (wantsGlobalOrCore(body) && !requestMayWriteGlobalOrCore(req)) {
        forbidden(req, res, {
          kind: 'permission',
          permission: 'memory:write',
          reason: 'global and core rules may only be written by a signed-in person',
          hint: 'Sign in and try again, or propose a normal project or agent rule.',
        });
        return;
      }
      const rule = addMemoryRule(body, {
        actor,
        trust: isPersonAuth(req.auth) ? 'person' : 'unknown',
        missionId: null,
      });
      res.status(201).json({ ok: true, rule });
    } catch (err) {
      if (err instanceof MemoryRuleError) {
        res.status(err.status).json({ ...apiError('memory_rule_refused', err.message, { detail: err.message }), duplicate: err.duplicate ?? null });
        return;
      }
      res.status(400).json(apiError('memory_rule_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/memory/rules', (req, res) => {
    if (rejectMemoryRead(req, res)) return;
    try {
      const opts: Parameters<typeof dbApi.listRules>[0] = {};
      if (typeof req.query.scope === 'string' && req.query.scope) opts.scope = req.query.scope;
      if (typeof req.query.project === 'string' && req.query.project) opts.project = req.query.project;
      if (typeof req.query.agent === 'string' && req.query.agent) opts.agent = req.query.agent;
      // P07.4: a mission of project A cannot list B by passing another project.
      let rules = dbApi.listRules(opts);
      const reader = missionScope(req);
      if (reader) rules = rules.filter((r) => ruleReadableBy(r, reader));
      res.json({ rules });
    } catch (err) { res.status(400).json(apiError('memory_rule_refused', (err as Error).message, { detail: (err as Error).message })); }
  });

  app.delete('/api/memory/rules/:id', (req, res) => {
    try {
      if (rejectUnlessMemoryWrite(req, res)) return;
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) { res.status(400).json(apiError('rule_id_invalid', 'invalid rule id')); return; }
      const existing = dbApi.getRule(id);
      if (existing && (existing.scope === 'global' || existing.tier === 'core') && !requestMayWriteGlobalOrCore(req)) {
        forbidden(req, res, {
          kind: 'permission',
          permission: 'memory:write',
          reason: 'global and core rules may only be changed by a signed-in person',
        });
        return;
      }
      const removed = removeMemoryRule(id, requestActor(req));
      if (!removed) { res.status(404).json(apiError('rule_not_found', 'rule not found')); return; }
      // `fresh_conversation`: the agents whose next mission starts without their old session.
      res.json({ ok: true, deleted: removed.rule, fresh_conversation: removed.freshConversation });
    } catch (err) { res.status(400).json(apiError('memory_rule_refused', (err as Error).message, { detail: (err as Error).message })); }
  });

  app.patch('/api/memory/rules/:id', (req, res) => {
    try {
      if (rejectUnlessMemoryWrite(req, res)) return;
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) { res.status(400).json(apiError('rule_id_invalid', 'invalid rule id')); return; }
      const b = (req.body ?? {}) as Record<string, unknown>;
      const existing = dbApi.getRule(id);
      if (existing && (existing.scope === 'global' || existing.tier === 'core' || wantsGlobalOrCore(b))
        && !requestMayWriteGlobalOrCore(req)) {
        forbidden(req, res, {
          kind: 'permission',
          permission: 'memory:write',
          reason: 'global and core rules may only be changed by a signed-in person',
        });
        return;
      }
      const patch: Parameters<typeof dbApi.updateRule>[1] = {};
      for (const k of ['scope', 'project', 'agent', 'role', 'kind', 'text', 'tier', 'status'] as const) {
        if (k in b) (patch as Record<string, unknown>)[k] = b[k];
      }
      if ('supersedes' in b) patch.supersedes = b.supersedes == null ? null : Number(b.supersedes);
      const edited = editMemoryRule(id, patch, {
        trust: isPersonAuth(req.auth) ? 'person' : 'unknown', actor: requestActor(req).id,
      });
      if (!edited) { res.status(404).json(apiError('rule_not_found', 'rule not found')); return; }
      res.json({ ...edited.rule, fresh_conversation: edited.freshConversation });
    } catch (err) { res.status(400).json(apiError('memory_rule_refused', (err as Error).message, { detail: (err as Error).message })); }
  });

  /**
   * What the evening adviser did with the memory (`evening-adviser.ts`): which pending proposals it
   * hands to the person (`ask`) or still looks at (`waiting`), and the rules it took over, each with
   * whether it still stands. A signed-in person only: the rules span every project.
   */
  app.get('/api/memory/adviser', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (!isPersonAuth(req.auth)) {
      forbidden(req, res, {
        kind: 'permission',
        permission: 'memory:read',
        reason: 'only a signed-in person may read what the evening adviser decided',
        hint: 'Open the Memory page while signed in.',
      });
      return;
    }
    try {
      const now = Date.now();
      const proposals: Record<string, 'ask' | 'waiting'> = {};
      for (const p of scopedDb(viewerFromRequest(req)).listPendingProposals()) {
        const view = proposalAdviserView(p, now);
        if (view) proposals[String(p.id)] = view;
      }
      res.json({ configured: adviserConfigured(), lastRunAt: lastAdviserRunAt(), proposals, adopted: listAdoptedByAdviser(50) });
    } catch (err) {
      res.status(500).json(apiError('memory_read_failed', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/memory/audit', (req, res) => {
    if (rejectMemoryRead(req, res)) return;
    try {
      const runId = typeof req.query.run === 'string' ? req.query.run : undefined;
      const limit = req.query.limit ? Number(req.query.limit) : undefined;
      res.json({ audit: dbApi.listMemoryAudit({ runId, limit, reader: missionScope(req) }) });
    } catch (err) { res.status(500).json(apiError('memory_read_failed', (err as Error).message, { detail: (err as Error).message })); }
  });

  app.post('/api/memory/backfill', (req, res) => {
    if (rejectUnlessMemoryWrite(req, res)) return;
    if (rejectUnlessAskedByPerson(req, res)) return;
    const b = (req.body ?? {}) as { project?: string; onlyGlobal?: boolean; dryRun?: boolean };
    runBackfill({ project: b.project, onlyGlobal: b.onlyGlobal, dryRun: b.dryRun })
      .then((r) => res.json({ ok: true, ...r }))
      .catch((err) => res.status(500).json(apiError('memory_backfill_failed', (err as Error).message, { detail: (err as Error).message })));
  });

  app.post('/api/memory/synthesize', (req, res) => {
    if (rejectUnlessMemoryWrite(req, res)) return;
    if (rejectUnlessAskedByPerson(req, res)) return;
    runSynthesisNow()
      .then(() => res.json({ ok: true }))
      .catch((err) => res.status(500).json(apiError('memory_synthesis_failed', (err as Error).message, { detail: (err as Error).message })));
  });

  app.get('/api/memory/search', (req, res) => {
    if (rejectMemoryRead(req, res)) return;
    try {
      const q = String((req.query.q as string) ?? '');
      // P07.4: a mission is locked to its project; a body/query project name is ignored.
      if (isMissionAuth(req.auth)) {
        res.json(searchMemoryHits(q, undefined, { project: missionProject(req), includeGlobal: true, reader: missionReader(req) }));
        return;
      }
      const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
      res.json(searchMemoryHits(q, undefined, project !== undefined ? { project, includeGlobal: true } : {}));
    } catch (err) {
      res.status(500).json(apiError('memory_search_failed', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/agents/:name/docs', (req, res) => {
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    try {
      res.json({ files: listDocs(req.params.name) });
    } catch (err) {
      res.status(400).json(apiError('agent_doc_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.get('/api/agents/:name/docs/:file', (req, res) => {
    if (rejectUnlessAny(req, res, AGENT_READ)) return;
    try {
      const content = readDoc(req.params.name, req.params.file);
      if (content === null) {
        res.status(404).json(apiError('agent_doc_not_found', 'doc not found'));
        return;
      }
      // The CLI and MCP read JSON: a doc whose text happens to parse as JSON
      // must not come back as an object.
      if (req.query.format === 'json') {
        res.json({ name: req.params.file, content });
        return;
      }
      res.type('text/plain; charset=utf-8').send(content);
    } catch (err) {
      res.status(400).json(apiError('agent_doc_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.put('/api/agents/:name/docs/:file', express.text({ type: '*/*', limit: DOC_MAX_BYTES }), (req, res) => {
    const name = docWriteTarget(req, res);
    if (name === null) return;
    const json = req.is('application/json') ? jsonDocBodySchema.safeParse(req.body) : null;
    const text = json ? null : textDocBodySchema.safeParse(req.body);
    if (json ? !json.success : !text?.success) {
      res.status(400).json(apiError('agent_doc_body_invalid', 'body must be the doc text (text/plain) or { "content": string }'));
      return;
    }
    const content = json?.success ? json.data.content : typeof text?.data === 'string' ? text.data : '';
    if (Buffer.byteLength(content, 'utf8') > DOC_MAX_BYTES) {
      res.status(413).json(apiError('agent_doc_too_large', `doc too large (max ${DOC_MAX_BYTES} bytes)`, { max: DOC_MAX_BYTES }));
      return;
    }
    try {
      const info = writeDoc(name, req.params.file, content);
      res.json(info);
    } catch (err) {
      res.status(400).json(apiError('agent_doc_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });

  app.delete('/api/agents/:name/docs/:file', (req, res) => {
    const name = docWriteTarget(req, res);
    if (name === null) return;
    try {
      const ok = deleteDoc(name, req.params.file);
      if (!ok) {
        res.status(404).json(apiError('agent_doc_not_found', 'doc not found'));
        return;
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json(apiError('agent_doc_refused', (err as Error).message, { detail: (err as Error).message }));
    }
  });
}
