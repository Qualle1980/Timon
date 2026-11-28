/**
 * P13 S8 — the General's tools on a backend without Timon's MCP (D44-D46).
 *
 * One source: `bin/mcp-tools-general.mjs` (name, JSON Schema, handler = the daemon's REST route),
 * the very module Timon's MCP serves. A backend that declares `timonMcp: false` (chatgpt-plan,
 * llmtr) gets those tools through the HostToolPort instead, run by the P11 executor (no second
 * executor): a registry of their own, strict schemas built from the same JSON Schema, effect
 * `daemon_route`, class SAFE, journaled like every P11 call.
 *
 * The effect calls the tool's own handler with an HTTP caller on the daemon's own address and a
 * short-lived delegate token of THIS mission (revoked after the call), like the remote MCP. So the
 * auth middleware, the General's closed route list, the mode, the plan gate and the person behind
 * the token are the same as on the MCP path. The mission is bound here; the driver names none.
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
import { apiBaseUrl } from '../api-url.js';
import { bus } from '../bus.js';
import { dbApi, generalStore } from '../db.js';
import { generalMode } from '../general-port.js';
import { loadMcpCatalog, MCP_CATALOG_PATH, type McpRestCall } from '../remote-mcp/catalog.js';
import { redactText } from '../secrets/redact.js';
import { issueMissionDelegateToken } from '../users/api-tokens.js';
import { createExecutor } from './executor.js';
import * as journal from './journal.js';
import { createPathCheck } from './path-guard.js';
import { ToolRegistry } from './registry.js';
import type { ToolEffectFn } from './executor.js';
import type { RegisteredTool, ToolDefinition, ToolResult } from './types.js';
import { hostToolDescriptors, hostToolsEnabled, missionHostTools, type MissionHostTools } from './wiring.js';

type JsonSchema = Parameters<typeof z.fromJSONSchema>[0];
type GeneralHandler = (args: Record<string, unknown>, ctx: { call: McpRestCall }) => Promise<unknown>;

/** What the tool module exports, as this file reads it. */
export interface GeneralToolSource {
  readonly tools: ReadonlyArray<{ name: string; description?: string; inputSchema: unknown }>;
  readonly handlers: Readonly<Record<string, GeneralHandler>>;
  readonly httpCaller: (base: string, identityHeaders: Record<string, string>) => McpRestCall;
}

/** Same layout rule as the catalog: the module sits next to it in `bin/`. */
const GENERAL_MODULE_PATH = join(dirname(MCP_CATALOG_PATH), 'mcp-tools-general.mjs');

let loading: Promise<GeneralToolSource> | null = null;

/** Loads the one source once. Async: the session opens synchronously, so its launch awaits this first. */
export function loadGeneralToolSource(): Promise<GeneralToolSource> {
  loading ??= (async () => {
    const [mod, catalog] = await Promise.all([
      import(pathToFileURL(GENERAL_MODULE_PATH).href) as Promise<Pick<GeneralToolSource, 'tools' | 'handlers'>>,
      loadMcpCatalog(),
    ]);
    return Object.freeze({ tools: mod.tools, handlers: mod.handlers, httpCaller: catalog.httpCaller });
  })().catch((err: unknown) => { loading = null; throw err; });
  return loading;
}

/** The General switch for one mission: mode shadow/on and the mission is a General's. */
export function generalToolsEnabled(missionId: string): boolean {
  return generalMode() !== 'off' && generalStore.isGeneralMission(missionId);
}

/** One registry per source: version 1, strict schema from the module's JSON Schema, effect `daemon_route`. */
export function createGeneralToolRegistry(source: GeneralToolSource): ToolRegistry {
  const registry = new ToolRegistry();
  for (const t of source.tools) {
    if (typeof source.handlers[t.name] !== 'function') throw new Error(`general tool ${t.name} has no handler`);
    const input = z.fromJSONSchema(t.inputSchema as JsonSchema) as unknown as z.ZodObject;
    const def: ToolDefinition = { name: t.name, version: 1, description: t.description ?? '', input, effect: 'daemon_route', class: 'SAFE' };
    registry.register(def);
  }
  return registry;
}

/** A delegate token lives as long as one call may take at most. */
const DELEGATE_TTL_MS = 5 * 60_000;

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
  /** Tests only: the daemon's address (production: `apiBaseUrl()`). */
  readonly daemonUrl?: string;
}

/** The General tools of one mission, as a HostToolPort. */
export function missionGeneralTools(opts: MissionGeneralToolsOptions): MissionHostTools {
  const { missionId, agentName, source } = opts;
  const registry = createGeneralToolRegistry(source);
  const tools = Object.freeze(hostToolDescriptors(registry));
  const enabled = () => generalToolsEnabled(missionId);

  const effect = (name: string): ToolEffectFn => async (c) => {
    const delegate = issueMissionDelegateToken(c.missionId, `general-host-tools:${c.callId}`.slice(0, 200), DELEGATE_TTL_MS, agentName);
    try {
      const call = source.httpCaller(opts.daemonUrl ?? apiBaseUrl(), {
        'X-TIMON-Mission': c.missionId,
        'X-TIMON-Agent': agentName,
        Authorization: `Bearer ${delegate.raw}`,
      });
      return await source.handlers[name]!(c.input as Record<string, unknown>, { call });
    } finally {
      dbApi.revokeApiToken(delegate.hash);
    }
  };

  const executor = createExecutor({
    registry,
    effects: (t: RegisteredTool) => (t.version === 1 && t.effect === 'daemon_route' && source.handlers[t.name] ? effect(t.name) : undefined),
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
  /** Tests only: the daemon's address. */
  readonly daemonUrl?: string;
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
    ports.push(missionGeneralTools({ missionId, agentName, source: opts.generalSource, ...(opts.daemonUrl ? { daemonUrl: opts.daemonUrl } : {}) }));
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
