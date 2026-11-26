/**
 * Authenticated user-owned agents may delegate unless the account explicitly
 * denies it — and only to the agents their `orchestrates` list covers
 * (`agent-orchestration.ts`).
 *
 * Per-mission overrides (TIM-0074): a mission token never holds
 * `missions:spawn`, so this is its only way to start a mission, and refusing
 * `model` / `backend` / `extra_*` / `idempotency_key` here left no path at all.
 * They go through the same guard as a Kanban task a mission creates
 * (`spawnOverrideRefusal` + `overrideAuthority`): nothing the task route did
 * not already allow.
 */
import type { Request, Response } from 'express';
import { z } from 'zod';
import { listAgents, spawnAgent } from './agent.js';
import { dbApi } from './db.js';
import { delegationRefusal } from './delegation-guard.js';
import {
  IdempotencyReservationLostError,
  completeIdempotent,
  markIdempotentAmbiguous,
  missionRowExists,
  ownerFromUserId,
  releaseIdempotent,
  reserveIdempotent,
  spawnRequestFingerprint,
} from './idempotency.js';
import { loadConfig } from './agent-config.js';
import { agentCommunicationAllowed, isDeveloperAccount } from './users/agent-permissions.js';
import { overrideAuthority, rejectOverride, spawnOverrideRefusal, spawnWideningDenied } from './users/privileged-overrides.js';
import { apiError } from './api-error.js';
import { hookRefusal } from './supervision/hooks.js';
import { randomUUID } from 'node:crypto';

/** Mission-token delegation refusal → supervision S5 evidence (owner at the gate). */
function noteDelegationRefusal(
  parent: { id: string; owner_user_id: string | null; agent_name: string },
  reason: string,
  requestKey: string,
): void {
  hookRefusal({
    requestKey,
    ownerUserId: parent.owner_user_id,
    agent: parent.agent_name,
    code: `delegation_refused:${reason}`,
    missionId: parent.id,
  });
}

const Ids = z.array(z.string().min(1).max(200)).max(50);
const Body = z.object({
  agent_name: z.string().min(1).max(200),
  mission: z.string().min(1).max(100_000),
  model: z.string().min(1).max(200).optional(),
  backend: z.string().min(1).max(100).optional(),
  extra_skills: Ids.optional(),
  extra_mcp_servers: Ids.optional(),
  extra_allowed_tools: Ids.optional(),
  idempotency_key: z.string().min(1).max(200).optional(),
  /** Display name of the child mission (`preset`). */
  title: z.string().min(1).max(200).optional(),
}).strict();

/** Injection keeps HTTP integration tests from launching a real LLM. */
export function createDelegationHandler(launch: typeof spawnAgent = spawnAgent) {
  return async (req: Request, res: Response): Promise<void> => {
    const auth = req.auth;
    const parent = auth?.kind === 'api-token' && auth.missionId
      ? dbApi.getMission(auth.missionId) : null;
    const owner = auth?.user && dbApi.getUserById(auth.user.id);
    if (!parent || !owner || owner.status !== 'active' || parent.owner_user_id !== owner.id
        || parent.status !== 'running'
        || !agentCommunicationAllowed(owner, dbApi.listPermissionsForUser(owner.id), 'missions:spawn')) {
      if (parent) {
        noteDelegationRefusal(parent, 'not_allowed', `${parent.id}:delegate:not_allowed`);
      }
      res.status(403).json(apiError('delegation_not_allowed', 'delegation requires a running owned mission and no explicit communication or spawn denial'));
      return;
    }
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) {
      const reason = parsed.error.issues.map((i) => i.path.join('.') || i.message).join(', ');
      res.status(400).json({
        ...apiError('delegation_body_invalid', 'invalid delegation body: expected agent_name, mission and optionally model, backend, '
          + 'extra_skills, extra_mcp_servers, extra_allowed_tools, idempotency_key, title', { detail: reason }),
        reason,
      });
      return;
    }
    // Deliberately NOT filtered by team: this listing resolves a name, it does
    // not display choices. Filtering it would turn a cross-team delegation into
    // a "unknown agent" 404 — a new refusal on a path the team rule never
    // claimed. The rule bites on messages (`sendAgentMessage`); spawning a
    // mission for somebody else stays what it was.
    const agents = listAgents();
    const target = agents.find((a) => a.name === parsed.data.agent_name);
    if (!target) {
      res.status(404).json(apiError('unknown_agent', 'unknown agent; call agent_list and use the exact name', { agent: parsed.data.agent_name }));
      return;
    }
    const refusal = delegationRefusal(req, target.name);
    if (refusal) {
      noteDelegationRefusal(parent, refusal, `${parent.id}:delegate:${target.name}:${refusal}`);
      res.status(403).json(apiError('orchestration_denied', `delegation refused: ${refusal}`, { detail: refusal }));
      return;
    }
    const data = parsed.data;
    const overrides = {
      ...(data.model !== undefined ? { model_override: data.model } : {}),
      ...(data.backend !== undefined ? { backend_override: data.backend } : {}),
      ...(data.extra_mcp_servers !== undefined ? { extra_mcp_servers: data.extra_mcp_servers } : {}),
      ...(data.extra_allowed_tools !== undefined ? { extra_allowed_tools: data.extra_allowed_tools } : {}),
    };
    const targetConfig = (() => { try { return loadConfig(target.name); } catch { return null; } })();
    const overrideRefusal = spawnWideningDenied(req, { ...overrides, extra_skills: data.extra_skills }, targetConfig, target.name)
      ?? spawnOverrideRefusal(overrides, targetConfig, overrideAuthority(req));
    if (overrideRefusal) {
      rejectOverride(req, res, 'spawn.override_denied', `agent:${target.name}`, overrideRefusal);
      return;
    }
    // A malformed reporting cycle must not create recursive missions.
    let ancestor: typeof parent | null = parent;
    const seen = new Set<string>();
    while (ancestor) {
      if (seen.has(ancestor.id) || (!isDeveloperAccount(owner) && ancestor.agent_name === target.name)) {
        noteDelegationRefusal(parent, 'cycle', `${parent.id}:delegate:${target.name}:cycle`);
        res.status(403).json(apiError('delegation_cycle', 'delegation cycle refused'));
        return;
      }
      seen.add(ancestor.id);
      ancestor = ancestor.parent_mission_id ? (dbApi.getMission(ancestor.parent_mission_id) ?? null) : null;
    }
    const rawKey = data.idempotency_key ?? null;
    const ownerKey = ownerFromUserId(owner.id);
    const missionId = randomUUID();
    let reservedKey: string | null = null;
    if (rawKey) {
      // Same normalised fields as POST /api/missions (no parent_mission_id, no partition).
      const fingerprint = spawnRequestFingerprint({
        agent: target.name,
        mission: data.mission,
        resume_session_id: null,
        model: data.model ?? null,
        backend: data.backend ?? null,
        extra_skills: data.extra_skills ?? null,
        extra_mcp_servers: data.extra_mcp_servers ?? null,
        extra_allowed_tools: data.extra_allowed_tools ?? null,
        title: data.title ?? null,
      });
      const reserved = reserveIdempotent({
        scope: 'spawn',
        owner: ownerKey,
        key: rawKey,
        fingerprint,
        missionId,
      });
      if (reserved.kind === 'replay') {
        res.status(200).json({ mission_id: reserved.missionId, idempotent: true });
        return;
      }
      if (reserved.kind === 'in_progress') {
        res.status(409).json(apiError('idempotency_in_progress', 'a spawn with this idempotency key is already in progress'));
        return;
      }
      if (reserved.kind === 'ambiguous') {
        res.status(409).json(apiError('idempotency_ambiguous', reserved.message, {
          mission_id: reserved.missionId ?? '',
        }));
        return;
      }
      if (reserved.kind === 'fingerprint_conflict') {
        res.status(422).json(apiError(
          'idempotency_fingerprint_conflict',
          'this idempotency key was already used with a different request',
        ));
        return;
      }
      if (reserved.kind === 'unavailable') {
        res.status(503).json(apiError('idempotency_unavailable', reserved.message));
        return;
      }
      reservedKey = rawKey;
    }
    let completed = false;
    try {
      await launch(target.name, data.mission, {
        channel: 'agent', meta: { parent_mission_id: parent.id, parent_agent: parent.agent_name },
      }, {
        missionId,
        ownerUserId: owner.id,
        explicitResume: null,
        extraSkills: data.extra_skills,
        extraMcpServers: data.extra_mcp_servers,
        extraAllowedTools: data.extra_allowed_tools,
        modelOverride: data.model ?? null,
        backendOverride: data.backend ?? null,
        title: data.title ?? null,
      });
      if (reservedKey) completeIdempotent({ scope: 'spawn', owner: ownerKey, key: reservedKey, missionId });
      completed = true;
      try {
        dbApi.setMissionLineage(missionId, { parentMissionId: parent.id, parentAgent: parent.agent_name });
      } catch (lineageErr) {
        console.error(`[delegate] lineage after complete failed for ${missionId}:`, (lineageErr as Error).message);
      }
      res.status(201).json({ mission_id: missionId });
    } catch (err) {
      if (err instanceof IdempotencyReservationLostError) {
        res.status(409).json(apiError(
          'idempotency_reservation_lost',
          err.message,
          { mission_id: missionId },
        ));
        return;
      }
      if (completed) {
        res.status(201).json({ mission_id: missionId });
        return;
      }
      const effectBegan = missionRowExists(missionId);
      if (!effectBegan && reservedKey) {
        releaseIdempotent({ scope: 'spawn', owner: ownerKey, key: reservedKey, missionId });
      } else if (effectBegan && reservedKey) {
        markIdempotentAmbiguous({ scope: 'spawn', owner: ownerKey, key: reservedKey, missionId });
      }
      res.status(500).json(apiError('delegation_failed', (err as Error).message, { detail: (err as Error).message }));
    }
  };
}
