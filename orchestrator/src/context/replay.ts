/**
 * P14 S0: offline replay of a sanitized fixture through the REAL ChatGPT-plan
 * dialect. A fixture holds sizes only (instructions, tools, each turn's input,
 * each round's text, call arguments and outputs) — never a text, name or path.
 * The replay fills those sizes with filler, answers each request from a fake
 * fetch (no provider is contacted, no quota is used), measures every request
 * through `measureRequest` and runs the same fixture once more without it to
 * prove the measured wire is byte-identical to the unmeasured one.
 *
 * `fixtureFromEvents` is the sanitizer: a mission's stored events in, a fixture
 * out. Turn usage in the events is the sum of a turn's requests, so it is not
 * copied into rounds (it would be misattributed).
 */
import { providerRuntime } from '../backends/provider-runtime.js';
import type {
  HostToolCallRequest, HostToolDescriptor, HostToolResult, RemoteRequestMeasure, RemoteSessionHost,
} from '../backends/types.js';

/** The official plugin's own modules, loaded as the loader loads them (plain JS, no declarations). */
type PlanDialectModule = {
  TOOL_NAMESPACE: string;
  createChatgptPlanDialect(runtime: unknown, options: Record<string, unknown>): {
    openSession(args: unknown): {
      start(): Promise<unknown>;
      prompt(text: string): Promise<{ stopReason: string }>;
      close(): void;
    };
  };
};
type PlanToolsModule = { toResponsesTools(descriptors: readonly HostToolDescriptor[]): { tools: unknown } | null };
const PLAN_LIB = '../../official-providers/provider-chatgpt-plan/lib/';
const planModule = async <T>(file: string): Promise<T> => await import(new URL(`${PLAN_LIB}${file}`, import.meta.url).href) as T;

export type ReplayUsage = RemoteRequestMeasure['usage'];

export type ReplayRound = {
  /** Assistant text of this response, in UTF-8 bytes. */
  readonly textBytes?: number;
  /** Tool calls of this response; the last round of a turn has none. */
  readonly calls?: ReadonlyArray<{ readonly argsBytes: number; readonly outputBytes: number }>;
  /** What the provider reported for this request; absent = none. */
  readonly usage?: ReplayUsage;
};

export type ReplayFixture = {
  readonly version: 1;
  readonly instructionsBytes: number;
  readonly toolsBytes: number;
  readonly toolCount: number;
  readonly turns: ReadonlyArray<{ readonly inputBytes: number; readonly rounds: readonly ReplayRound[] }>;
};

export type ReplaySummary = {
  readonly requests: number;
  readonly maxRequestBytes: number;
  readonly totalRequestBytes: number;
  readonly prefixHashes: number;
  /**
   * Shared-prefix bytes over component bytes (tools + every input item, the layout
   * sharedPrefixBytes is counted in), for every request after the first. A request
   * byte-identical to the previous one is 1.
   */
  readonly sharedPrefixShare: number;
  readonly turns: ReadonlyArray<{ readonly turn: number; readonly requests: number; readonly maxRequestBytes: number; readonly sumRequestBytes: number }>;
  readonly usage: {
    readonly requestsReported: number;
    readonly requestsMissing: number;
    readonly maxInputTokens: number | null;
    readonly sumInputTokens: number | null;
    readonly sumCachedInputTokens: number | null;
  };
};

export type ReplayResult = { readonly rows: RemoteRequestMeasure[]; readonly summary: ReplaySummary; readonly wireEqual: boolean };

const enc = new TextEncoder();
const bytesOf = (s: string) => enc.encode(s).length;
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const fill = (ch: string, n: number) => ch.repeat(Math.max(0, n));

function refuse(why: string): never {
  throw new TypeError(`replay fixture: ${why}`);
}

function checkFixture(f: ReplayFixture): void {
  if (!f || f.version !== 1) refuse('version must be 1');
  if (!count(f.instructionsBytes) || !count(f.toolsBytes) || !count(f.toolCount)) refuse('sizes must be non-negative integers');
  const turns: ReplayFixture['turns'] = f.turns;
  if (!Array.isArray(turns) || turns.length === 0) refuse('no turns');
  for (const t of turns) {
    const rounds: readonly ReplayRound[] = t.rounds;
    if (!count(t.inputBytes) || !Array.isArray(rounds) || rounds.length === 0) refuse('a turn needs inputBytes and rounds');
    rounds.forEach((r: ReplayRound, i: number) => {
      if (r.textBytes !== undefined && !count(r.textBytes)) refuse('textBytes');
      const calls = r.calls ?? [];
      if (calls.some((c) => !count(c.argsBytes) || !count(c.outputBytes))) refuse('call sizes');
      if (calls.length > 0 && f.toolCount === 0) refuse('calls without tools');
      if (i === t.rounds.length - 1 && calls.length > 0) refuse('the last round of a turn must end without calls');
      // A round without calls ends the turn in the dialect: a later round would be eaten by the next turn.
      if (i < t.rounds.length - 1 && calls.length === 0) refuse('only the last round of a turn may end without calls');
    });
  }
}

/** `toolCount` descriptors whose Responses form weighs about `toolsBytes`. */
function fillerTools(toResponsesTools: PlanToolsModule['toResponsesTools'], toolCount: number, toolsBytes: number): HostToolDescriptor[] {
  const make = (pad: number[]): HostToolDescriptor[] => pad.map((n, i) => ({
    name: `t${i}`,
    version: 1,
    description: fill('d', n),
    inputSchema: { type: 'object', properties: { p: { type: 'string' } }, required: ['p'], additionalProperties: false },
    schemaHash: `filler-${i}`,
  }));
  if (toolCount === 0) return [];
  const empty = toResponsesTools(make(new Array<number>(toolCount).fill(0)));
  const baseBytes = empty ? bytesOf(JSON.stringify(empty.tools)) : 0;
  const rest = Math.max(0, toolsBytes - baseBytes);
  const each = Math.floor(rest / toolCount);
  return make(Array.from({ length: toolCount }, (_, i) => each + (i < rest - each * toolCount ? 1 : 0)));
}

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}

function wireUsage(u: ReplayUsage | undefined): Record<string, unknown> {
  if (!u) return {};
  const usage: Record<string, unknown> = {};
  if (u.inputTokens !== null) usage.input_tokens = u.inputTokens;
  if (u.outputTokens !== null) usage.output_tokens = u.outputTokens;
  if (u.cachedInputTokens !== null) usage.input_tokens_details = { cached_tokens: u.cachedInputTokens };
  if (u.reasoningTokens !== null) usage.output_tokens_details = { reasoning_tokens: u.reasoningTokens };
  return { usage };
}

const ARGS_OVERHEAD = bytesOf('{"p":""}');
const OUTPUT_OVERHEAD = bytesOf(JSON.stringify({ ok: true, output: { d: '' } }));
const INPUT_OVERHEAD = bytesOf(JSON.stringify({ role: 'user', content: '' }));
const DEVELOPER_OVERHEAD = bytesOf(JSON.stringify({ role: 'developer', content: '' }));

async function run(f: ReplayFixture, measure: boolean): Promise<{ bodies: string[]; rows: RemoteRequestMeasure[] }> {
  const { createChatgptPlanDialect, TOOL_NAMESPACE } = await planModule<PlanDialectModule>('dialect.js');
  const { toResponsesTools } = await planModule<PlanToolsModule>('tools.js');
  const rounds = f.turns.flatMap((t) => t.rounds);
  const roundTurn = f.turns.flatMap((t, i) => t.rounds.map(() => i));
  const bodies: string[] = [];
  const rows: RemoteRequestMeasure[] = [];
  const outputs = new Map<string, number>();
  let n = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    bodies.push(String(init?.body ?? ''));
    const r = rounds[n];
    if (!r) throw new Error(`replay: request ${n + 1} has no fixture round (the fixture has ${rounds.length})`);
    const at = n;
    n += 1;
    const events: Array<Record<string, unknown>> = [{ type: 'response.created' }];
    if (r.textBytes) events.push({ type: 'response.output_text.delta', delta: fill('a', r.textBytes) });
    (r.calls ?? []).forEach((c, i) => {
      const callId = `r${at}c${i}`;
      outputs.set(callId, c.outputBytes);
      const item = {
        type: 'function_call', id: `fc_${i}`, status: 'completed', call_id: callId, namespace: TOOL_NAMESPACE,
        name: 't0', arguments: `{"p":"${fill('a', c.argsBytes - ARGS_OVERHEAD)}"}`,
      };
      events.push({ type: 'response.output_item.added', output_index: i, item: { ...item, arguments: '' } });
      events.push({ type: 'response.output_item.done', output_index: i, item });
    });
    events.push({ type: 'response.completed', response: wireUsage(r.usage) });
    return sse(events);
  };
  const active = { state: 'active' as const, sub: 'replay', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
  const session = {
    async startLogin() { return { authorizeUrl: 'https://auth.openai.com/replay', attemptId: 'replay', done: Promise.resolve(active) }; },
    async completeCallback() { return active; },
    async getAccessToken() { return { ok: true as const, accessToken: 'replay-token', expiresAt: Date.now() + 3600_000 }; },
    async logout() { return { remoteConfirmed: true }; },
    async status() { return active; },
  };
  const tools = fillerTools(toResponsesTools, f.toolCount, f.toolsBytes);
  const host: RemoteSessionHost = {
    emit: () => {},
    requestPermission: async () => ({ allow: false }) as never,
    end: () => {},
    saveResume: () => {},
    unattended: false,
    ...(tools.length > 0 ? {
      tools,
      callTool: async (req: HostToolCallRequest): Promise<HostToolResult> => ({
        ok: true, callId: req.callId, state: 'succeeded',
        output: { d: fill('o', (outputs.get(req.callId) ?? 0) - OUTPUT_OVERHEAD) },
      }),
    } : {}),
    ...(measure ? { measureRequest: (m: RemoteRequestMeasure) => { rows.push(m); } } : {}),
  };
  const dialect = createChatgptPlanDialect(providerRuntime, {
    fetch: fetchImpl, session, backgroundConsent: true, isBackgroundTurn: () => false,
  });
  const driver = dialect.openSession({
    spawn: {
      agentName: 'replay', systemPrompt: fill('x', f.instructionsBytes - DEVELOPER_OVERHEAD), message: '', resumeSession: null,
      cfg: { model: 'gpt-5' }, missionId: 'replay',
    },
    host,
    env: {},
    profileId: 'chatgpt-plan',
  });
  await driver.start();
  try {
    for (const [i, t] of f.turns.entries()) {
      const before = n;
      const outcome = await driver.prompt(fill('u', t.inputBytes - INPUT_OVERHEAD));
      if (outcome.stopReason !== 'end_turn') throw new Error(`replay: a turn ended with ${outcome.stopReason}`);
      // Each turn may use only its own rounds, or the rows would be misattributed:
      // an overrun shows here, an early end at the next turn or below.
      for (let k = before; k < n; k += 1) {
        if (roundTurn[k] !== i) throw new Error(`replay: turn ${i + 1} used a round of turn ${(roundTurn[k] ?? -1) + 1}`);
      }
      if (n === before) throw new Error(`replay: turn ${i + 1} sent no request`);
    }
    if (n !== rounds.length) throw new Error(`replay: ${rounds.length - n} fixture round(s) left unused`);
  } finally {
    driver.close();
  }
  return { bodies, rows };
}

/** The bytes sharedPrefixBytes is measured against: tools plus every serialized input item. */
export const componentBytes = (m: RemoteRequestMeasure): number =>
  m.toolsBytes + m.instructionsBytes + m.historyBytes + m.inputBytes + m.turnItemsBytes;

export function summarize(rows: RemoteRequestMeasure[]): ReplaySummary {
  const byTurn = new Map<number, { requests: number; maxRequestBytes: number; sumRequestBytes: number }>();
  for (const m of rows) {
    const t = byTurn.get(m.turn) ?? { requests: 0, maxRequestBytes: 0, sumRequestBytes: 0 };
    t.requests += 1;
    t.maxRequestBytes = Math.max(t.maxRequestBytes, m.requestBytes);
    t.sumRequestBytes += m.requestBytes;
    byTurn.set(m.turn, t);
  }
  const later = rows.filter((m) => m.sharedPrefixBytes !== null);
  const laterBytes = later.reduce((s, m) => s + componentBytes(m), 0);
  const reported = rows.filter((m) => m.usage !== null && m.usage.inputTokens !== null);
  const inputs = reported.map((m) => m.usage!.inputTokens!);
  const cached = reported.map((m) => m.usage!.cachedInputTokens);
  return {
    requests: rows.length,
    maxRequestBytes: rows.reduce((s, m) => Math.max(s, m.requestBytes), 0),
    totalRequestBytes: rows.reduce((s, m) => s + m.requestBytes, 0),
    prefixHashes: new Set(rows.map((m) => m.prefixHash)).size,
    sharedPrefixShare: laterBytes === 0 ? 0 : later.reduce((s, m) => s + (m.sharedPrefixBytes ?? 0), 0) / laterBytes,
    turns: [...byTurn.entries()].map(([turn, t]) => ({ turn, ...t })),
    usage: {
      requestsReported: reported.length,
      requestsMissing: rows.length - reported.length,
      maxInputTokens: inputs.length ? Math.max(...inputs) : null,
      sumInputTokens: inputs.length ? inputs.reduce((s, v) => s + v, 0) : null,
      sumCachedInputTokens: cached.length && cached.every((v) => v !== null) ? cached.reduce((s, v) => s! + v!, 0) : null,
    },
  };
}

/**
 * `trustShape` (tests only) skips the shape check, to prove the run-time
 * checks catch a fixture the dialect does not consume as written.
 */
export async function replayFixture(fixture: ReplayFixture, opts: { trustShape?: boolean } = {}): Promise<ReplayResult> {
  if (!opts.trustShape) checkFixture(fixture);
  const shadow = await run(fixture, true);
  const off = await run(fixture, false);
  const wireEqual = shadow.bodies.length === off.bodies.length && shadow.bodies.every((b, i) => b === off.bodies[i]);
  return { rows: shadow.rows, summary: summarize(shadow.rows), wireEqual };
}

type EventLike = { readonly type: string; readonly payload: unknown };

const rec = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;

function blocksOf(payload: unknown): Array<Record<string, unknown>> | string | null {
  const content = rec(rec(payload)?.message)?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(rec).filter((b): b is Record<string, unknown> => b !== null) : null;
}

/**
 * Sizes of a stored conversation, without its content. Instructions and tools
 * are not in the events: the caller gives their sizes (from a measurement).
 */
export function fixtureFromEvents(
  events: readonly EventLike[],
  prefix: { instructionsBytes: number; toolsBytes: number; toolCount: number },
): ReplayFixture {
  type Round = { textBytes: number; calls: Array<{ id: string; argsBytes: number; outputBytes: number }> };
  type Turn = { inputBytes: number; rounds: Round[] };
  const turns: Turn[] = [];
  let turn: Turn | null = null;
  let round: Round | null = null;
  let afterResult = false;

  const close = () => {
    if (!turn) return;
    const last = turn.rounds.at(-1);
    if (!last || last.calls.length > 0) turn.rounds.push({ textBytes: 0, calls: [] });
    turns.push(turn);
    turn = null;
    round = null;
  };

  for (const ev of events) {
    const blocks = blocksOf(ev.payload);
    if (ev.type === 'user') {
      const results = Array.isArray(blocks) ? blocks.filter((b) => b.type === 'tool_result') : [];
      if (results.length > 0 && turn) {
        for (const r of results) {
          const call = (turn as Turn).rounds.flatMap((x) => x.calls).find((c) => c.id === r.tool_use_id);
          if (call) call.outputBytes = bytesOf(typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? null));
        }
        afterResult = true;
        continue;
      }
      const text = typeof blocks === 'string' ? blocks
        : Array.isArray(blocks) ? blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('') : '';
      close();
      turn = { inputBytes: bytesOf(JSON.stringify({ role: 'user', content: text })), rounds: [] };
      afterResult = false;
      continue;
    }
    if (ev.type === 'assistant' && turn && Array.isArray(blocks)) {
      if (!round || afterResult) {
        round = { textBytes: 0, calls: [] };
        (turn as Turn).rounds.push(round);
        afterResult = false;
      }
      for (const b of blocks) {
        if (b.type === 'text') round.textBytes += bytesOf(String(b.text ?? ''));
        if (b.type === 'tool_use') round.calls.push({ id: String(b.id ?? ''), argsBytes: bytesOf(JSON.stringify(b.input ?? null)), outputBytes: 0 });
      }
      continue;
    }
    if (ev.type === 'result') close();
  }
  close();

  return {
    version: 1,
    instructionsBytes: prefix.instructionsBytes,
    toolsBytes: prefix.toolsBytes,
    toolCount: prefix.toolCount,
    turns: turns.filter((t) => t.rounds.length > 0).map((t) => ({
      inputBytes: t.inputBytes,
      rounds: t.rounds.map((r) => ({
        ...(r.textBytes > 0 ? { textBytes: r.textBytes } : {}),
        ...(r.calls.length > 0 ? { calls: r.calls.map(({ argsBytes, outputBytes }) => ({ argsBytes, outputBytes })) } : {}),
      })),
    })),
  };
}
