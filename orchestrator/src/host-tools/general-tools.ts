/**
 * P13 S8 — the General's tools on a backend without Timon's MCP (D44-D46).
 *
 * One source: `bin/mcp-tools-general.mjs` (name, JSON Schema, handler = the daemon's REST route),
 * the very module Timon's MCP serves. A backend that declares `timonMcp: false` (chatgpt-plan,
 * llmtr) gets those tools through the HostToolPort instead, run by the P11 executor (no second
 * executor): a registry of their own, strict schemas built from the same JSON Schema, effect
 * `daemon_route`, class SAFE, journaled like every P11 call.
 *
 * The effect calls the tool's own handler with an HTTP caller on the daemon's own LOOPBACK address
 * (the socket it listens on, never `TIMON_ORCH_URL`, Codex p13s8codex1 Nr. 1) and a delegate of THIS
 * mission that opens exactly the one route the handler names, once, for seconds, revoked after the
 * call. So the auth middleware, the General's closed route list, the mode, the plan gate and the
 * person behind the token are the same as on the MCP path. The mission is bound here; the driver
 * names none. The turn's signal and a deadline end the request (Nr. 4).
 *
 * `question` (the `timon_ask` tool, same source module) raises the same `ask_user` card through the
 * same permission gate the `/api/permissions/request` route calls, in process: no bearer leaves the
 * daemon, and a card that waits half an hour for a person is no HTTP request a client may time out.
 *
 * Switch: offered when the General mode is `shadow` or `on` at session open, checked again at
 * every call and right before the effect. Independent of TIMON_HOST_TOOLS_ENABLED, which still
 * governs the P11 tools: a General mission gets those read-only (D46).
 */
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { PermissionDecision, RequestInput } from '../permissions.js';
import type { HostToolCallRequest, HostToolResult } from '../backends/types.js';
import { loopbackApiBaseUrl } from '../api-url.js';
import { bus } from '../bus.js';
import { dbApi, generalStore } from '../db.js';
import { generalMode } from '../general-port.js';
import { loadMcpCatalog, MCP_CATALOG_PATH, type McpRestCall } from '../remote-mcp/catalog.js';
import { redactText } from '../secrets/redact.js';
import { issueRouteDelegateToken, revokeRouteDelegateToken } from '../users/api-tokens.js';
import { createExecutor } from './executor.js';
import * as journal from './journal.js';
import { createPathCheck } from './path-guard.js';
import { ToolRegistry } from './registry.js';
import type { ToolEffectFn } from './executor.js';
import { ToolEffectError, type RegisteredTool, type ToolDefinition, type ToolResult } from './types.js';
import { hostToolDescriptors, hostToolsEnabled, missionHostTools, type MissionHostTools } from './wiring.js';

type JsonSchema = Parameters<typeof z.fromJSONSchema>[0];
type GeneralHandler = (args: Record<string, unknown>, ctx: { call: McpRestCall }) => Promise<unknown>;

type ToolSpec = { name: string; description?: string; inputSchema: unknown };

/** What the tool modules export, as this file reads them. */
export interface GeneralToolSource {
  readonly tools: ReadonlyArray<ToolSpec>;
  readonly handlers: Readonly<Record<string, GeneralHandler>>;
  readonly httpCaller: (base: string, identityHeaders: Record<string, string>, options?: { signal?: AbortSignal }) => McpRestCall;
  /** `timon_ask`'s `question`, worded for a mission that plans through `general_plan_submit`. */
  readonly question: ToolSpec;
}

/** Same layout rule as the catalog: the modules sit next to it in `bin/`. */
const GENERAL_MODULE_PATH = join(dirname(MCP_CATALOG_PATH), 'mcp-tools-general.mjs');
const QUESTION_MODULE_PATH = join(dirname(MCP_CATALOG_PATH), 'mcp-tools-question.mjs');

let loading: Promise<GeneralToolSource> | null = null;

/** Loads the one source once. Async: the session opens synchronously, so its launch awaits this first. */
export function loadGeneralToolSource(): Promise<GeneralToolSource> {
  loading ??= (async () => {
    const [mod, ask, catalog] = await Promise.all([
      import(pathToFileURL(GENERAL_MODULE_PATH).href) as Promise<Pick<GeneralToolSource, 'tools' | 'handlers'>>,
      import(pathToFileURL(QUESTION_MODULE_PATH).href) as Promise<{ questionTool(opts: { planForm: boolean }): ToolSpec }>,
      loadMcpCatalog(),
    ]);
    return Object.freeze({ tools: mod.tools, handlers: mod.handlers, httpCaller: catalog.httpCaller, question: ask.questionTool({ planForm: false }) });
  })().catch((err: unknown) => { loading = null; throw err; });
  return loading;
}

/** The General switch for one mission: mode shadow/on and the mission is a General's. */
export function generalToolsEnabled(missionId: string): boolean {
  return generalMode() !== 'off' && generalStore.isGeneralMission(missionId);
}

/**
 * One registry per source: version 1, strict schema from the module's JSON Schema, effect
 * `daemon_route` (the General routes; `question`, the daemon's permission gate), class SAFE.
 */
export function createGeneralToolRegistry(source: GeneralToolSource): ToolRegistry {
  const registry = new ToolRegistry();
  const define = (t: ToolSpec): void => {
    const input = z.fromJSONSchema(t.inputSchema as JsonSchema) as unknown as z.ZodObject;
    const def: ToolDefinition = { name: t.name, version: 1, description: t.description ?? '', input, effect: 'daemon_route', class: 'SAFE' };
    registry.register(def);
  };
  for (const t of source.tools) {
    if (typeof source.handlers[t.name] !== 'function') throw new Error(`general tool ${t.name} has no handler`);
    define(t);
  }
  if (source.handlers[source.question.name]) throw new Error(`general tool ${source.question.name} is defined twice`);
  // The forms server leaves its objects open; the host port takes strict input only.
  define({ ...source.question, inputSchema: closedObjects(source.question.inputSchema) });
  return registry;
}

/** A copy of `schema` whose every object schema refuses unknown keys (`additionalProperties: false`). */
function closedObjects(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(closedObjects);
  if (schema === null || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    out[k] = k === 'properties' && v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v).map(([name, sub]) => [name, closedObjects(sub)]))
      : closedObjects(v);
  }
  if (out.type === 'object' && out.additionalProperties === undefined) out.additionalProperties = false;
  return out;
}

/**
 * The route token only has to reach the auth middleware, which consumes it at once: a few seconds.
 * The request itself is bounded by its deadline.
 */
const ROUTE_TOKEN_TTL_MS = 30_000;
/** A General route answers within this, or the call ends as `outcome_unknown` (Codex p13s8codex1 Nr. 4). */
export const GENERAL_ROUTE_DEADLINE_MS = 30_000;
/** The known long runs: searches and fetches of foreign hosts (10 s per source, several sources), git grep. */
const LONG_ROUTE_DEADLINE_MS: Readonly<Record<string, number>> = Object.freeze({
  '/api/general/evidence/upstream-search': 120_000,
  '/api/general/evidence/upstream-check': 60_000,
  '/api/general/evidence/inventory': 60_000,
});
/** The routes a General tool may name: the daemon's General API, POST only. */
const GENERAL_ROUTE_PREFIX = '/api/general/';

const callRequestSchema = z.strictObject({
  callId: z.string().min(1).max(200),
  tool: z.string().min(1).max(64),
  version: z.number().int().positive(),
  schemaHash: z.string().min(1).max(128),
  input: z.unknown(),
});

function refusal(callId: unknown, code: 'invalid_input' | 'unknown_tool' | 'outcome_unknown', message: string): ToolResult {
  return { ok: false, callId: typeof callId === 'string' ? callId : '', state: code === 'outcome_unknown' ? 'unknown' : 'failed', error: { code, message } };
}

export interface MissionGeneralToolsOptions {
  readonly missionId: string;
  readonly agentName: string;
  readonly source: GeneralToolSource;
  /** The permission gate (production: permissions.ts `requestPermission`): the `question` card. */
  readonly requestPermission: (input: RequestInput) => Promise<PermissionDecision>;
  /** Tests only: one deadline for every route instead of `GENERAL_ROUTE_DEADLINE_MS` and the long runs. */
  readonly deadlineMs?: number;
}

const isAbort = (e: unknown): boolean => e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError');

/** The General tools of one mission, as a HostToolPort. */
export function missionGeneralTools(opts: MissionGeneralToolsOptions): MissionHostTools {
  const { missionId, agentName, source } = opts;
  const registry = createGeneralToolRegistry(source);
  const tools = Object.freeze(hostToolDescriptors(registry));
  const enabled = () => generalToolsEnabled(missionId);

  /**
   * A General route: the handler names it; the caller grants exactly that one (method + path), once,
   * on the loopback, under the turn's signal and the route's deadline. A second request of the same
   * handler call is refused before it is sent.
   */
  const routeEffect = (name: string): ToolEffectFn => async (c) => {
    const base = loopbackApiBaseUrl();
    if (!base) throw new ToolEffectError('execution_failed', 'the daemon listens on no loopback address: the General tools reach it only there');
    let requests = 0;
    const call: McpRestCall = async (method, path, body) => {
      requests += 1;
      if (requests > 1) throw new ToolEffectError('execution_failed', 'a General tool call makes one daemon request');
      if (method.toUpperCase() !== 'POST' || !path.startsWith(GENERAL_ROUTE_PREFIX) || path.includes('?')) {
        throw new ToolEffectError('execution_failed', `a General tool reaches the General routes only, not ${method} ${path}`);
      }
      const deadline = opts.deadlineMs ?? LONG_ROUTE_DEADLINE_MS[path] ?? GENERAL_ROUTE_DEADLINE_MS;
      const signal = c.signal ? AbortSignal.any([c.signal, AbortSignal.timeout(deadline)]) : AbortSignal.timeout(deadline);
      const delegate = issueRouteDelegateToken(c.missionId, { method: 'POST', path }, ROUTE_TOKEN_TTL_MS, agentName, `general-host-tools:${c.callId}`);
      try {
        return await source.httpCaller(base, {
          'X-TIMON-Mission': c.missionId,
          'X-TIMON-Agent': agentName,
          Authorization: `Bearer ${delegate.raw}`,
        }, { signal })(method, path, body);
      } catch (e) {
        if (!isAbort(e) && !signal.aborted) throw e;
        // The daemon may have run the route already: neither done nor not done.
        const why = c.signal?.aborted ? 'the turn was stopped' : `the daemon did not answer within ${deadline} ms`;
        throw new ToolEffectError('outcome_unknown', `${name}: ${why}; the call may still have taken effect`);
      } finally {
        revokeRouteDelegateToken(delegate.hash);
      }
    };
    return await source.handlers[name]!(c.input as Record<string, unknown>, { call });
  };

  /** `question`: the `ask_user` card of the permission gate, as `timon_ask` raises it; Stop retires it. */
  const questionEffect: ToolEffectFn = async (c) => {
    // Stopped already: no card, no message above it (the gate checks again after its own load).
    if (c.signal?.aborted) throw new ToolEffectError('denied', 'the turn was stopped before the question was asked');
    const input = c.input as { questions: unknown; message?: unknown };
    const decision = await opts.requestPermission({
      mission_id: c.missionId,
      agent: agentName,
      tool_name: 'ask_user',
      input: input.message === undefined ? { questions: input.questions } : { questions: input.questions, message: input.message },
      tool_use_id: `general-question:${c.callId}`.slice(0, 200),
      ...(c.signal ? { signal: c.signal, retireAtOnce: true } : {}),
    });
    if (decision.behavior !== 'allow') {
      throw new ToolEffectError('denied', decision.message?.trim() || 'the person closed the question without an answer');
    }
    const updated = (decision.updatedInput ?? {}) as { answers?: unknown; note?: unknown };
    return updated.note ? { answers: updated.answers ?? {}, note: updated.note } : { answers: updated.answers ?? {} };
  };

  const executor = createExecutor({
    registry,
    effects: (t: RegisteredTool) => {
      if (t.version !== 1 || t.effect !== 'daemon_route') return undefined;
      if (t.name === source.question.name) return questionEffect;
      return source.handlers[t.name] ? routeEffect(t.name) : undefined;
    },
    // No file, no git: no root. A conversion mission is never a General's; classify blocks it anyway.
    missionContext: () => ({ root: null, conversionMission: false }),
    pathCheck: createPathCheck(),
    journal: { record: journal.record, transition: journal.transition, redeem: journal.redeem, finish: journal.finish, get: journal.get },
    // SAFE: no card is ever opened; the route decides.
    requestApproval: async () => ({ kind: 'deny', message: 'the General tools open no card' }),
    isUnattended: () => true,
    hasWorktree: () => false,
    emitEvent: (id, type, payload) => {
      const row = dbApi.insertEvent(id, type, payload);
      bus.publish({ kind: 'event', missionId: id, type, timestamp: row.timestamp, payload, id: row.id });
    },
    redact: redactText,
    isEnabled: enabled,
  });

  async function callTool(request: HostToolCallRequest, signal?: AbortSignal): Promise<HostToolResult> {
    const raw = request as unknown as Record<string, unknown> | null;
    if (!enabled()) return refusal(raw?.callId, 'unknown_tool', 'the General tools are switched off');
    const parsed = callRequestSchema.safeParse(request);
    if (!parsed.success) {
      const where = parsed.error.issues.map((i) => `${i.path.join('.') || '(request)'}: ${i.code}`).join('; ');
      return refusal(raw?.callId, 'invalid_input', `general tool request: ${where}`);
    }
    const mission = dbApi.getMission(missionId);
    if (!mission) return refusal(parsed.data.callId, 'invalid_input', 'the mission no longer exists');
    try {
      return await executor.callTool({
        missionId,
        ownerUserId: mission.owner_user_id ?? null,
        callId: parsed.data.callId,
        tool: parsed.data.tool,
        version: parsed.data.version,
        schemaHash: parsed.data.schemaHash,
        input: parsed.data.input,
      }, signal);
    } catch (e) {
      console.warn(`[general-tools:${missionId.slice(0, 8)}] call failed: ${redactText((e as Error).message ?? String(e))}`);
      return refusal(parsed.data.callId, 'outcome_unknown', 'the call could not be completed');
    }
  }

  return { tools, callTool, history: () => journal.listForMission(missionId) };
}

export interface MissionToolPortOptions {
  readonly missionId: string;
  readonly agentName: string;
  readonly requestPermission: (input: RequestInput) => Promise<PermissionDecision>;
  readonly isUnattended: (missionId: string) => boolean;
  /** Given only for a backend without Timon's MCP (D44); null = the General tools come by MCP. */
  readonly generalSource: GeneralToolSource | null;
}

/**
 * What a session's host lends the driver: the General tools (General mission, mode on/shadow,
 * backend without Timon's MCP) and the P11 tools (their switch on; read-only for a General
 * mission). Each call goes to the port that listed the tool; an unlisted name is `unknown_tool`.
 * Null when there is nothing to lend.
 */
export function missionToolPort(opts: MissionToolPortOptions): Pick<MissionHostTools, 'tools' | 'callTool'> | null {
  const { missionId, agentName } = opts;
  const isGeneral = generalStore.isGeneralMission(missionId);
  const ports: MissionHostTools[] = [];
  if (opts.generalSource && generalToolsEnabled(missionId)) {
    ports.push(missionGeneralTools({ missionId, agentName, source: opts.generalSource, requestPermission: opts.requestPermission }));
  }
  if (hostToolsEnabled()) {
    ports.push(missionHostTools({
      missionId, agentName, requestPermission: opts.requestPermission, isUnattended: opts.isUnattended,
      ...(isGeneral ? { readOnly: true } : {}),
    }));
  }
  if (ports.length === 0) return null;
  if (ports.length === 1) return { tools: ports[0]!.tools, callTool: ports[0]!.callTool };
  const tools = Object.freeze(ports.flatMap((p) => [...p.tools]));
  const owner = new Map<string, MissionHostTools>();
  for (const p of ports) for (const t of p.tools) if (!owner.has(t.name)) owner.set(t.name, p);
  return {
    tools,
    async callTool(request: HostToolCallRequest, signal?: AbortSignal): Promise<HostToolResult> {
      const name = (request as unknown as { tool?: unknown } | null)?.tool;
      const port = typeof name === 'string' ? owner.get(name) : undefined;
      if (!port) return refusal((request as unknown as { callId?: unknown } | null)?.callId, 'unknown_tool', `no host tool ${String(name)}`);
      return port.callTool(request, signal);
    },
  };
}
