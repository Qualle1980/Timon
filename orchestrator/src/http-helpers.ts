/**
 * HTTP helpers shared by SEVERAL bundled modules.
 *
 * A helper only lands here if it has at least two owners: otherwise it
 * leaves with its module (rule of step 1.4). Today, a single case —
 * `handleSpawn`, served both by `/api/agents/spawn` (`@timon/agents`) and
 * by `POST /api/missions` (`@timon/missions`). The two routes are the SAME
 * gesture under two public names, and the idempotency cache must be shared:
 * duplicating it would leave two independent deduplication windows, hence
 * double spawns on a mere network retry.
 *
 * Extracted verbatim from `index.ts` (step 1.4).
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import { channelReceipt, findChannelMission, serializeReceipt } from './channel-receipts.js';
import { generalBusyElsewhere, loadConfig, spawnAgent } from './agent.js';
import { GeneralBusyElsewhereError } from './general-busy-error.js';
import { WORK_CHANNELS } from './general-permission-ceiling.js';
import { mainAgentName } from './main-agent.js';
import { linkStartedProjectChat } from './project-conversations.js';
import { canonicalAgentName } from './agent-config.js';
import { dbApi } from './db.js';
import { expandSlashCommand } from './slash.js';
import { delegationRefusal } from './delegation-guard.js';
import {
  composeChatTurn,
  discardChatAttachments,
  persistChatAttachments,
  skippedAttachmentsField,
  type SkippedAttachment,
} from './chat-attachments.js';
import { defaultBackendName } from './backends/index.js';
import { knownSpawnProject, siblingChats, withProjectContext } from './spawn-project-context.js';
import { attachmentsRefusal } from './backends/capabilities.js';
import { isPersonAuth, rejectIfDenied, viewerFromRequest } from './users/identity.js';
import { anonymousCallerIsPerson } from './users/setup-token.js';
import { config } from './config/load.js';
import { generalBusyBody, launchErrorStatus, launchPrecheck, missionLaunchErrorBody } from './resources.js';
import type { LaunchProvenance } from './launch-boundary.js';
import { runAttendedByPerson } from './mission-autonomy.js';
import { isPrivilegedCaller, overrideAuthority, rejectOverride, type SpawnOverrides, spawnOverrideRefusal, spawnWideningDenied } from './users/privileged-overrides.js';
import { apiError } from './api-error.js';
import { cwdFenceCheck, cwdWarningsField, spawnsGeneralSlotConversation } from './mission-cwd-fence.js';
import { notePersonTurn } from './general-conversation.js';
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

export { idempotencyKey } from './idempotency.js';

type SpawnBody = {
  trace_id?: string;
  agent_name?: string;
  agent?: string;
  mission?: string;
  input?: string;
  source_channel?: string;
  source_meta?: unknown;
  /**
   * Explicit session control:
   *   undefined → auto: orchestrator resumes the agent's latest session
   *   string    → resume this exact session (e.g. continuing a specific past mission)
   *   null      → fresh start: do NOT pass --resume to claude
   */
  resume_session_id?: string | null;
  /**
   * Optional caller-supplied dedup key. Persisted per (scope, owner, key):
   * a completed spawn returns the same mission_id; an in-flight or
   * ambiguous key is refused instead of starting a duplicate. Useful for
   * LLM orchestrators that re-issue the same `timon spawn` after seeing a
   * permission card resolve, and for network retries.
   */
  idempotency_key?: string;
  /** Inline images for the first user turn (base64, no data: prefix). */
  images?: Array<{ media_type: string; data: string }>;
  /** Anything that is not an image: written to disk, announced by its path. */
  attachments?: unknown;
  /** Long clipboard pastes the composer pulled out of the input. */
  pasted?: unknown;
  /** Recent spoken exchanges, when GPT-Live delegated this turn. */
  voiceContext?: unknown;
  /** Skill IDs to inject for this spawn only, merged on top of agent config. */
  extra_skills?: string[];
  /** MCP server IDs to inject for this spawn only. */
  extra_mcp_servers?: string[];
  /** Tool patterns to pre-allow for this spawn (Bash(timon:*), …). */
  extra_allowed_tools?: string[];
  /** Per-mission override of the LLM model (e.g. 'sonnet', 'opus',
   *  'haiku'). If given, supersedes agent.model for this mission
   *  and all its respawns (the value is persisted on the mission
   *  row via setMissionLlmOverrides). */
  model_override?: string | null;
  reasoning_effort?: string | null;
  /** Per-mission override of the backend (claude / codex). */
  backend_override?: string | null;
  /**
   * The existing project this conversation is opened for (the cockpit's blank General chat after
   * a project was created by hand). Only told to the agent in the first turn: an unknown slug is
   * ignored, a project is never created from it.
   */
  project?: string;
  /** Display name set by the launcher (`title_source = 'preset'`); absent, a
   *  conversation gets a generated title at the end of its first turn. */
  title?: string | null;
};

/** The spawn names a parent, a task or a routine: work handed on, never a person's conversation. */
function carriesLineage(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object') return false;
  const m = meta as Record<string, unknown>;
  return ['parent_mission_id', 'parent_agent', 'task_id', 'routine_id'].some((k) => typeof m[k] === 'string' && m[k] !== '');
}

const SPAWN_CONTENT_REQUIRED = 'agent (or agent_name) and mission (or input) required';

/** Does the first turn carry anything to say? A paste the composer pulled out
 *  of the input leaves `input` empty: the turn IS the paste, and refusing it
 *  refused the whole message (#109). Same for a file sent alone. */
export function spawnHasContent(body: Pick<SpawnBody, 'mission' | 'input' | 'pasted' | 'attachments'>): boolean {
  const text = body.mission ?? body.input ?? '';
  if (typeof text !== 'string') return false;
  const carried = (v: unknown) => Array.isArray(v) && v.length > 0;
  return text.trim().length > 0 || carried(body.pasted) || carried(body.attachments);
}

/**
 * Injection keeps HTTP integration tests from launching a real LLM, the same
 * seam `createDelegationHandler` exposes for `/api/missions/delegate`.
 */
export function createSpawnHandler(launch: typeof spawnAgent = spawnAgent) {
  const handleSpawnOnce = async (req: express.Request, res: express.Response) => {
    if (rejectIfDenied(req, res, 'missions:spawn')) return;
    const body = req.body as SpawnBody;
    const receipt = channelReceipt(body);
    const previousMission = receipt && findChannelMission(receipt, req.auth?.user?.id ?? null);
    if (previousMission) { res.status(200).json({ mission_id: previousMission, idempotent: true }); return; }
    if (body.trace_id !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.trace_id)) {
      res.status(400).json(apiError('trace_id_invalid', 'trace_id must be a UUID'));
      return;
    }
    const agent = body.agent_name ?? body.agent;
    const rawMission = body.mission ?? body.input ?? '';
    if (!agent || !spawnHasContent(body)) {
      res.status(400).json(apiError('spawn_fields_required', SPAWN_CONTENT_REQUIRED));
      return;
    }
    if (body.title != null && (typeof body.title !== 'string' || body.title.length > 200)) {
      res.status(400).json(apiError('title_invalid', 'title must be a string of at most 200 characters'));
      return;
    }
    // Delegation list: an agent (its mission-bound token, or the mission its CLI
    // names) hands work only to the agents its `orchestrates` covers. A human or
    // an operator has no list. Before any side effect, like the checks below.
    const parentMission = body.source_meta && typeof body.source_meta === 'object'
      ? (body.source_meta as Record<string, unknown>).parent_mission_id : null;
    const orchestrationRefusal = delegationRefusal(req, agent, typeof parentMission === 'string' ? parentMission : null);
    if (orchestrationRefusal) {
      res.status(403).json(apiError('orchestration_denied', `spawn refused: ${orchestrationRefusal}`, { detail: orchestrationRefusal }));
      return;
    }
    // secu-4: the body may widen what an admin granted to the target agent
    // (tools, MCP servers, backend). Checked BEFORE any side effect, against
    // that agent's own config — an override that stays inside it is a no-op.
    const agentConfig = (() => { try { return loadConfig(agent); } catch { return null; } })();
    // Extra tools, a skill that pre-authorises tools or a stdio MCP server need a
    // person, whatever an agent's token holds.
    const widening = spawnWideningDenied(req, body, agentConfig, agent);
    if (widening) {
      rejectOverride(req, res, 'spawn.override_denied', `agent:${agent}`, widening);
      return;
    }
    if (!isPrivilegedCaller(req)) {
      const refusal = spawnOverrideRefusal(body as SpawnOverrides, agentConfig, overrideAuthority(req));
      if (refusal) {
        rejectOverride(req, res, 'spawn.override_denied', `agent:${agent}`, refusal);
        return;
      }
    }
    // The worker fence denies the drive of this agent's cwd: refuse now, not at its first file
    // access. A task's mission works in a clone inside its slot (`fenced-landing.ts`), not here.
    const taskMeta = body.source_meta && typeof body.source_meta === 'object'
      ? (body.source_meta as Record<string, unknown>).task_id : null;
    // The General's own conversation runs in its slot (`generalSlot`), not in the agent's configured cwd.
    const inOwnFolder = (typeof taskMeta === 'string' && taskMeta !== '')
      || spawnsGeneralSlotConversation(agent, { sourceChannel: body.source_channel ?? null, carriesLineage: carriesLineage(body.source_meta) });
    const fenced = inOwnFolder ? { body: null, warnings: [] } : cwdFenceCheck(agent, agentConfig?.cwd);
    if (fenced.body) {
      res.status(409).json(fenced.body);
      return;
    }
    // Chat slash command: `/<skill> …` at the head of the message → rewritten as an
    // imperative instruction wrapping the request in the skill. No-op if it
    // is not a recognised command. The agent's cwd → resolves the project's skills/commands
    // and serves as execution cwd for the `!`cmd`` blocks.
    // Resolve a backend name only when attachments are present; empty inputs
    // short-circuit inside attachmentsRefusal and must not require an active LLM.
    // P13 2.1: `general` is the daemon's label for the General's own mission; a caller never
    // sets it (it would bring no rights either — those come from `general_missions` only).
    if (body.source_channel === 'general') {
      res.status(400).json(apiError('source_channel_reserved', 'source_channel general is reserved for the daemon'));
      return;
    }
    const attachmentRefusal = Array.isArray(body.attachments) && body.attachments.length > 0
      ? attachmentsRefusal(
        body.backend_override ?? agentConfig?.backend ?? defaultBackendName(),
        body.attachments,
      )
      : null;
    if (attachmentRefusal) {
      res.status(400).json(apiError('attachments_unsupported', attachmentRefusal));
      return;
    }
    const slashCwd = agentConfig?.cwd;
    // P16a-2: who asks. A person's own session (or the first-run setup, which
    // has no account yet, where nobody else reaches the open API) is attended;
    // a token — an agent's `timon spawn`, an operator script — is not. The
    // launch boundary answers before the slash command is expanded: a refused
    // launch runs nothing and reads nothing.
    const person = req.auth ? isPersonAuth(req.auth) : anonymousCallerIsPerson(config());
    const askedBy: LaunchProvenance = person
      ? { attended: true, userId: req.auth?.user?.id ?? 'local', via: 'ui-session', requestId: randomUUID() }
      : { attended: false, cause: req.auth?.missionId ? 'delegation' : 'api-token' };
    try {
      launchPrecheck(askedBy, null, { newMission: true });
    } catch (err) {
      res.status(launchErrorStatus(err, 500)).json(missionLaunchErrorBody(err));
      return;
    }
    const slash = await expandSlashCommand(rawMission, {
      cwd: slashCwd,
      attended: askedBy.attended,
      ...(slashCwd ? { roots: [slashCwd] } : {}),
    });
    if (slash.skill) console.log(`[slash] spawn ${agent} with skill /${slash.skill}`);

    // Persistent idempotency: reserve BEFORE attachments or spawn. Requests
    // without a key behave as they always did. Shared fingerprint with
    // /api/missions/delegate (no partition, no parent_mission_id).
    const ownerUserId = req.auth?.user?.id ?? null;
    const owner = ownerFromUserId(ownerUserId);
    const rawKey = typeof body.idempotency_key === 'string' && body.idempotency_key.length > 0
      ? body.idempotency_key
      : null;
    const missionId = randomUUID();
    let reservedKey: string | null = null;
    if (rawKey) {
      const fingerprint = spawnRequestFingerprint({
        // The config could not be read: the name is refused by the launch itself.
        agent: agentConfig ? canonicalAgentName(agent) : agent,
        mission: rawMission,
        resume_session_id: 'resume_session_id' in body ? body.resume_session_id ?? null : undefined,
        model: body.model_override ?? null,
        backend: body.backend_override ?? null,
        reasoning_effort: body.reasoning_effort ?? null,
        extra_skills: body.extra_skills ?? null,
        extra_mcp_servers: body.extra_mcp_servers ?? null,
        extra_allowed_tools: body.extra_allowed_tools ?? null,
        title: body.title ?? null,
        attachments: body.attachments,
        pasted: body.pasted,
        voiceContext: body.voiceContext,
        images: body.images,
        source_channel: body.source_channel ?? null,
        source_meta: body.source_meta,
      });
      const reserved = reserveIdempotent({
        scope: 'spawn',
        owner,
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

    // The id is drawn above (and stored on the reservation): the attachments of
    // this first turn live under it, and their paths are inside the message.
    const skipped: SkippedAttachment[] = [];
    let persisted: ReturnType<typeof persistChatAttachments> = [];
    let turn: ReturnType<typeof composeChatTurn>;
    try {
      persisted = persistChatAttachments(missionId, body.attachments, skipped);
      turn = composeChatTurn(slash, persisted, body.pasted, body.voiceContext);
    } catch (err) {
      // Nothing was launched: the key is free again and the retry may proceed.
      discardChatAttachments(persisted);
      if (reservedKey) releaseIdempotent({ scope: 'spawn', owner, key: reservedKey, missionId });
      throw err;
    }
    if (!turn.text.trim()) {
      discardChatAttachments(persisted);
      if (reservedKey) releaseIdempotent({ scope: 'spawn', owner, key: reservedKey, missionId });
      res.status(400).json(apiError('spawn_fields_required', SPAWN_CONTENT_REQUIRED));
      return;
    }
    // Checked after the empty test: the project block must not make an empty message look like content.
    const startProject = knownSpawnProject(body.project);
    // A blank chat for a project does not cut the work of the chat the General is in (live: the
    // person picked the project while the General still builds elsewhere): nothing is changed, the
    // person is told where it works. A new chat without a project keeps replacing it (owner, 08.12.).
    const mainName = mainAgentName();
    const refuseWhenBusy = !!startProject && person && !carriesLineage(body.source_meta)
      && !!mainName && mainName.toLowerCase() === agent.toLowerCase()
      && !(body.source_channel && (WORK_CHANNELS as readonly string[]).includes(body.source_channel));
    if (refuseWhenBusy) {
      const busy = generalBusyElsewhere(ownerUserId, agent);
      if (busy) {
        discardChatAttachments(persisted);
        if (reservedKey) releaseIdempotent({ scope: 'spawn', owner, key: reservedKey, missionId });
        res.status(409).json(generalBusyBody(new GeneralBusyElsewhereError(busy.missionId, busy.title)));
        return;
      }
    }
    // The project's other chats are named to the General only, and only those of the account that starts it.
    const siblings = startProject && person && mainName && mainName.toLowerCase() === agent.toLowerCase()
      ? siblingChats(startProject, { agent: mainName, viewer: viewerFromRequest(req), ownerUserId, unowned: true })
      : undefined;
    const withProject = startProject ? withProjectContext(turn, startProject, siblings) : turn;
    const mission = withProject.text;
    const source = body.source_channel
      ? { channel: body.source_channel, meta: body.source_meta }
      : undefined;
    // Effect begins inside launch at dbApi.createMission. A throw after that
    // row exists must not release the key.
    let completed = false;
    try {
      const launchIt = () => launch(agent, mission, source, {
        missionId,
        // 'resume_session_id' must be present on the parsed object to count as
        // explicit — `in` distinguishes the absent case from `null`.
        explicitResume:
          'resume_session_id' in body ? body.resume_session_id ?? null : undefined,
        images: body.images,
        presentation: withProject.presentation,
        extraSkills: body.extra_skills,
        extraMcpServers: body.extra_mcp_servers,
        extraAllowedTools: body.extra_allowed_tools,
        modelOverride: body.model_override ?? null,
        reasoningEffort: body.reasoning_effort ?? null,
        backendOverride: body.backend_override ?? null,
        // Owner BEFORE the child starts: the injected `TIMON_API_TOKEN` is
        // issued from `missions.owner_user_id` (M.5). Setting it after spawn
        // left the process running as the daemon.
        ownerUserId,
        traceId: body.trace_id ?? null,
        title: body.title ?? null,
        // A person's new conversation with the General takes over from the one still running
        // instead of failing on its busy slot (live test 5, L5-2). Work it hands on is no chat.
        supersedeGeneral: person && !carriesLineage(body.source_meta),
        refuseWhenGeneralBusy: refuseWhenBusy,
      });
      // The launch of the mission this request creates is the person's (`launchProvenance`).
      await (askedBy.attended
        ? runAttendedByPerson(missionId, launchIt, { userId: askedBy.userId, requestId: askedBy.requestId })
        : launchIt());
      if (reservedKey) completeIdempotent({ scope: 'spawn', owner, key: reservedKey, missionId });
      completed = true;
      // Denormalises lineage from source_meta to allow indexed graph queries
      // (parent→children, task→missions) without re-parsing the JSON. A failure
      // here must not turn a done row ambiguous: the caller still gets the id.
      if (source && source.meta && typeof source.meta === 'object') {
        const meta = source.meta as Record<string, unknown>;
        const lineage = {
          parentMissionId: typeof meta.parent_mission_id === 'string' ? meta.parent_mission_id : null,
          parentAgent: typeof meta.parent_agent === 'string' ? meta.parent_agent : null,
          taskId: typeof meta.task_id === 'string' ? meta.task_id : null,
          routineId: typeof meta.routine_id === 'string' ? meta.routine_id : null,
        };
        if (lineage.parentMissionId || lineage.taskId || lineage.routineId || lineage.parentAgent) {
          try {
            dbApi.setMissionLineage(missionId, lineage);
          } catch (lineageErr) {
            console.error(`[spawn] lineage after complete failed for ${missionId}:`, (lineageErr as Error).message);
          }
        }
      }
      // The chat opened for a project belongs to it (best effort: never fails the start).
      if (person) linkStartedProjectChat(startProject, missionId);
      // A person who starts a conversation with the General now looks at it: the
      // General's returns go there from now on. After the lineage: a child is no General.
      if (person) {
        try {
          notePersonTurn(missionId);
        } catch (noteErr) {
          console.error(`[spawn] current General conversation not noted for ${missionId}:`, (noteErr as Error).message);
        }
      }
      res.status(201).json({ mission_id: missionId, ...skippedAttachmentsField(skipped), ...cwdWarningsField(fenced.warnings) });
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
        // Spawn + complete already finished; surface the mission id.
        res.status(201).json({ mission_id: missionId, ...skippedAttachmentsField(skipped), ...cwdWarningsField(fenced.warnings) });
        return;
      }
      const effectBegan = missionRowExists(missionId);
      if (!effectBegan) {
        discardChatAttachments(persisted);
        if (reservedKey) releaseIdempotent({ scope: 'spawn', owner, key: reservedKey, missionId });
      } else if (reservedKey) {
        markIdempotentAmbiguous({ scope: 'spawn', owner, key: reservedKey, missionId });
      }
      res.status(launchErrorStatus(err, 500)).json(missionLaunchErrorBody(err));
    }
  };

  return async (req: express.Request, res: express.Response): Promise<void> => {
    const receipt = channelReceipt(req.body ?? {});
    if (!receipt) return handleSpawnOnce(req, res);
    const key = JSON.stringify([req.auth?.user?.id ?? null, receipt.channel, receipt.id]);
    return serializeReceipt(key, () => handleSpawnOnce(req, res));
  };
}

export const handleSpawn = createSpawnHandler();
