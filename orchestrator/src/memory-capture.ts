/**
 * Fact capture at the end of a mission (mechanism 2/3 of the self-learning
 * memory system). On each `mission_complete` (completed OR failed), extracts
 * via a cheap LLM (Haiku, without spawning a full agent) the decisions /
 * pitfalls / preferences of the transcript, and inserts them raw (status `raw`) into
 * the `learnings` table (DB). NOT injected as is: the nightly synthesiser
 * (mechanism 3) generalises them into candidate rules, and the recall
 * surfaces the recent raw pitfalls.
 *
 * Gating: env `TIMON_FACT_CAPTURE_ENABLED=1` (default off), ≥3 user turns,
 * doc/librarian missions are skipped (archiving, no lesson). `oneShotPrompt`
 * creates no mission, no event and no bus traffic → no risk of a loop.
 *
 * Idempotency: dbApi.missionHasLearnings(missionId) before capture, and one capture at a time per mission
 * (a second `mission_complete` while the first extraction runs would store the facts twice, issue 518).
 *
 * The main agent's chat is one long mission that never completes, so it is captured by a mark instead:
 * "captured up to event id", kept in the settings table. A capture reads only what came after the mark, needs
 * at least MIN_USER_TURNS messages a PERSON wrote in it (tool results and daemon wake-ups are `user` events
 * too), and moves the mark only after the model answered, also when the answer holds no facts. It runs when
 * the chat has been quiet for QUIET_MS after a finished turn, at `mission_complete`, and at the start of the
 * end-of-workday step `memory` (`captureMainChats`).
 */
import { createHash } from 'node:crypto';
import type { BusEvent } from './bus.js';
import { bus } from './bus.js';
import { db, dbApi } from './db.js';
import { mainAgentName } from './main-agent.js';
import { missionMemoryProject } from './task-project.js';
import {
  loadConfig, projectFromCwd, type AgentConfig,
} from './agent.js';
import { renderTranscript, oneShotPrompt } from './summary.js';
import { settingBool, settingStr } from './settings.js';
import { oneShotTarget } from './backends/index.js';
import { backgroundCallAllowed, countedOneShot } from './background-model-calls.js';

const LIBRARIAN_NAME = 'TIMON.librarian';
const MIN_USER_TURNS = 3;
const TRANSCRIPT_CHAR_CAP = 12_000;
const MAX_FACTS = 8;
/** How long the main agent's chat must be quiet after a finished turn before the timer captures it. */
export const QUIET_MS = 20 * 60_000;
const TIMER_MS = 5 * 60_000;
/** Candidates: chats with an event in this window; older ones are left to the evening step. */
const CANDIDATE_WINDOW_MS = 14 * 86_400_000;
const READ_BATCH = 300;

type FactKind = 'decision' | 'pitfall' | 'preference';
type Fact = { kind: FactKind; text: string };

const CAPTURE_SYSTEM_PROMPT = `You extract the REUSABLE LESSONS from the transcript of an agent mission (dev/ops).
You produce ONLY a JSON array, nothing else. Strict format:
[{"kind":"decision|pitfall|preference","text":"..."}]

- decision: a non-obvious technical choice and its why (e.g. "We keep X rather than Y because Z").
- pitfall: a mistake made / a trap met that must not happen again (e.g. "The API returns 200 even on partial failure, check body.field").
- preference: an explicit preference/instruction of the user about how to work.

Hard rules:
- At most ${MAX_FACTS} items, the most useful ones. Prefer 0 to filler.
- Each "text": one concise, self-contained, actionable sentence, in the language the user speaks in the transcript.
- IGNORE anything derivable from git/logs or trivial (formatting, "I read the file", expected successes).
- Invent nothing: only what the transcript supports.
- If nothing is useful: answer exactly "[]".
Put no text outside the JSON array.`;

function normalizeHash(text: string): string {
  const norm = text.toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

export function parseFacts(out: string): Fact[] {
  // tolerates a possible ```json … ``` block around the array
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(out);
  const body = (fenced ? fenced[1]! : out).trim();
  const start = body.indexOf('[');
  const end = body.lastIndexOf(']');
  if (start < 0 || end < start) return [];
  let arr: unknown;
  try { arr = JSON.parse(body.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const facts: Fact[] = [];
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const kind = o.kind;
    const text = typeof o.text === 'string' ? o.text.trim() : '';
    if ((kind === 'decision' || kind === 'pitfall' || kind === 'preference') && text) {
      facts.push({ kind, text });
    }
    if (facts.length >= MAX_FACTS) break;
  }
  return facts;
}

const markKey = (missionId: string): string => `memory_capture.mark.${missionId}`;

/** The event id the chat was captured up to; 0 when it never was. Survives a restart. */
export function captureMark(missionId: string): number {
  const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(markKey(missionId)) as { value: string } | undefined;
  const n = row ? Number(row.value) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isMainChat(agent: string): boolean {
  const main = mainAgentName();
  return !!main && main.toLowerCase() === agent.toLowerCase();
}

/** Missions being captured right now: a second trigger for the same mission waits for the next one. */
const inFlight = new Set<string>();

function textOf(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: string; text: string } => !!b && (b as { type?: unknown }).type === 'text'
      && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => b.text).join('\n').trim();
}

/** A message a person wrote: no daemon or agent origin, no tool result, some text. */
export function writtenByPerson(payload: string): boolean {
  try {
    const p = JSON.parse(payload) as { origin?: unknown; message?: { content?: unknown } } | null;
    if (!p || (p.origin !== undefined && p.origin !== null)) return false;
    const content = p.message?.content;
    if (Array.isArray(content) && content.some((b) => (b as { type?: unknown } | null)?.type === 'tool_result')) return false;
    return textOf(content) !== '';
  } catch {
    return false;
  }
}

type NewPart = { transcript: string; people: number; upto: number };

/**
 * What the chat said after the mark, read in small batches (a mission has up to some 100 000 events and
 * the database may sit on a slow disk). Only `user` and `assistant` rows are read. The transcript keeps
 * the NEWEST TRANSCRIPT_CHAR_CAP characters: when the part is longer, its start is cut off.
 */
async function readNewPart(missionId: string, after: number): Promise<NewPart> {
  const upto = dbApi.getLastEventId(missionId);
  const stmt = db.prepare(
    `SELECT id, mission_id, type, timestamp, payload FROM events
      WHERE mission_id = ? AND id > ? AND id <= ? AND type IN ('user', 'assistant') ORDER BY id LIMIT ${READ_BATCH}`);
  let cursor = after;
  let people = 0;
  let transcript = '';
  for (;;) {
    const rows = stmt.all(missionId, cursor, upto) as Parameters<typeof renderTranscript>[0];
    if (rows.length === 0) break;
    for (const r of rows) if (r.type === 'user' && writtenByPerson(r.payload)) people++;
    const part = renderTranscript(rows);
    if (part) transcript = (transcript ? `${transcript}\n\n${part}` : part).slice(-TRANSCRIPT_CHAR_CAP);
    cursor = rows[rows.length - 1]!.id;
    if (rows.length < READ_BATCH) break;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { transcript, people, upto };
}

export type CaptureOutcome = 'captured' | 'nothing_new' | 'too_few' | 'skipped' | 'busy' | 'failed' | 'not_allowed';

async function captureMission(missionId: string, tally?: { facts: number }): Promise<CaptureOutcome> {
  const mission = dbApi.getMission(missionId);
  if (!mission) return 'skipped';
  const agent = mission.agent_name;

  // Skip archiving / system missions (no lesson, and avoids wasting the LLM).
  if (agent === LIBRARIAN_NAME) return 'skipped';
  const task = dbApi.getTaskByMission(missionId);
  if (task && task.type === 'doc') return 'skipped';

  if (inFlight.has(missionId)) return 'busy';
  inFlight.add(missionId);
  try {
    return await captureLocked(missionId, mission, agent, tally);
  } finally {
    inFlight.delete(missionId);
  }
}

async function captureLocked(
  missionId: string,
  mission: NonNullable<ReturnType<typeof dbApi.getMission>>,
  agent: string,
  tally?: { facts: number },
): Promise<CaptureOutcome> {
  const chat = isMainChat(agent);
  let transcript: string;
  let upto = 0;
  if (chat) {
    const part = await readNewPart(missionId, captureMark(missionId));
    // Under the minimum the mark stays: the next trigger reads this part again with what came after.
    if (part.people === 0) return 'nothing_new';
    if (part.people < MIN_USER_TURNS) return 'too_few';
    transcript = part.transcript;
    upto = part.upto;
  } else {
    if (dbApi.countUserTurns(missionId) < MIN_USER_TURNS) return 'too_few';
    if (dbApi.missionHasLearnings(missionId)) return 'skipped';
    transcript = renderTranscript(dbApi.listEvents(missionId));
    // The 12 000 characters keep the newest part of the transcript.
    if (transcript.length > TRANSCRIPT_CHAR_CAP) transcript = transcript.slice(-TRANSCRIPT_CHAR_CAP);
  }
  if (!transcript.trim()) return 'nothing_new';

  let cfg: AgentConfig;
  try { cfg = loadConfig(agent); } catch { return 'failed'; }
  // The capture runs on the provider that serves the daemon's own tasks, whatever the agent's backend is.
  const captureCfg: AgentConfig = { ...cfg, ...oneShotTarget(settingStr('TIMON_FACT_CAPTURE_MODEL')) };

  if (!backgroundCallAllowed('fact_capture')) return 'not_allowed';

  let out: string;
  try {
    out = await countedOneShot('fact_capture', 'background', (beforeLaunch) =>
      oneShotPrompt(agent, captureCfg, `# Mission transcript\n\n${transcript}`, CAPTURE_SYSTEM_PROMPT, undefined, undefined, beforeLaunch));
  } catch (err) {
    console.warn(`[memory-capture] extraction failed ${missionId.slice(0, 8)}: ${(err as Error).message}`);
    return 'failed'; // the mark stays
  }
  const facts = parseFacts(out);

  // A chat linked to exactly one project carries it; otherwise the usual rule.
  const linked = chat ? dbApi.projectsOfConversation(missionId) : [];
  const project = linked.length === 1 ? linked[0]! : missionMemoryProject(mission, cfg);
  const role = cfg.role ?? null;
  const ts = Date.now();
  const batchSeen = new Set<string>();
  const stored = db.prepare(`SELECT 1 FROM learnings WHERE mission_id = ? AND hash = ? LIMIT 1`);

  let n = 0;
  for (const f of facts) {
    const hash = normalizeHash(f.text);
    if (batchSeen.has(hash)) continue; // same fact repeated within one extraction
    batchSeen.add(hash);
    if (stored.get(missionId, hash)) continue; // already stored by an earlier capture of this mission
    // Raw facts → learnings table (status raw). The nightly synthesiser
    // generalises them into candidate rules.
    dbApi.insertLearning({ missionId, agent, project, role, kind: f.kind, text: f.text, hash, ts });
    n++;
  }
  // The answer came: the part is dealt with, whether it held facts or not.
  if (chat) dbApi.setSetting(markKey(missionId), String(upto));
  if (tally) tally.facts += n;
  if (n === 0) return 'nothing_new';
  console.log(`[memory-capture] ${missionId.slice(0, 8)} (${agent}): +${n} fact(s) → learnings`);
  return 'captured';
}

/** Main-agent chats that have events after their mark, newest activity first. `quiet`: also quiet and turn finished. */
function pendingMainChats(now: number, quiet: boolean): string[] {
  const main = mainAgentName();
  if (!main) return [];
  const rows = db.prepare(
    `SELECT m.id AS id, st.last_event_at AS last_event_at, st.last_result_id AS last_result_id, st.last_user_id AS last_user_id
       FROM missions m JOIN mission_stats st ON st.mission_id = m.id
      WHERE LOWER(m.agent_name) = LOWER(?) AND st.ready = 1 AND st.last_event_at >= ?
      ORDER BY st.last_event_at DESC`,
  ).all(main, now - CANDIDATE_WINDOW_MS) as Array<{ id: string; last_event_at: number; last_result_id: number | null; last_user_id: number | null }>;
  const out: string[] = [];
  for (const r of rows) {
    const mark = captureMark(r.id);
    if (quiet) {
      if (r.last_result_id === null || r.last_result_id <= mark) continue; // no finished turn since the mark
      if (r.last_user_id !== null && r.last_user_id > r.last_result_id) continue; // a turn is running
      if (now - r.last_event_at < QUIET_MS) continue;
    } else if (r.last_event_at === null || dbApi.getLastEventId(r.id) <= mark) continue;
    out.push(r.id);
  }
  return out;
}

/** What the timer saw last per chat, so a chat with too few messages is not read again until it changes. */
const seen = new Map<string, number>();

/** One timer tick: captures the chats that have been quiet for QUIET_MS. Exported for tests. */
export async function captureQuietChats(now: number = Date.now()): Promise<number> {
  let captured = 0;
  for (const id of pendingMainChats(now, true)) {
    const last = dbApi.getLastEventId(id);
    if (seen.get(id) === last) continue;
    const outcome = await captureMission(id);
    // A failed call too: asked again when the chat goes on or in the evening, not every five minutes.
    if (outcome === 'captured' || outcome === 'nothing_new' || outcome === 'too_few' || outcome === 'failed') seen.set(id, last);
    if (outcome === 'captured') captured++;
  }
  return captured;
}

export type EveningCaptureResult = { chats: number; captured: number; facts: number; tooFew: number; failed: number; notAllowed: boolean };

/**
 * The start of the end-of-workday step `memory`: every main-agent chat with something new, before the
 * synthesis reads `learnings`. Stops before the next model call when `stopped()` says so.
 */
export async function captureMainChats(opts: { stopped: () => boolean; now?: number }): Promise<EveningCaptureResult> {
  const result: EveningCaptureResult = { chats: 0, captured: 0, facts: 0, tooFew: 0, failed: 0, notAllowed: false };
  if (!settingBool('TIMON_FACT_CAPTURE_ENABLED')) return result;
  for (const id of pendingMainChats(opts.now ?? Date.now(), false)) {
    if (opts.stopped()) break;
    const outcome = await captureMission(id, result);
    result.chats++;
    if (outcome === 'captured') result.captured++;
    else if (outcome === 'too_few') result.tooFew++;
    else if (outcome === 'failed') result.failed++;
    else if (outcome === 'not_allowed') { result.notAllowed = true; break; }
  }
  return result;
}

export function startMemoryCapture(): () => void {
  if (!settingBool('TIMON_FACT_CAPTURE_ENABLED')) {
    console.log('[memory-capture] disabled (TIMON_FACT_CAPTURE_ENABLED != 1)');
    return () => { /* nothing was started */ };
  }
  const onBusEvent = (ev: BusEvent) => {
    if (ev.kind !== 'mission_complete') return;
    // completed AND failed: pitfalls are often born in failures.
    captureMission(ev.missionId).catch((err) => {
      console.error(`[memory-capture] handler error ${ev.missionId}: ${(err as Error).message}`);
    });
  };
  bus.on('event', onBusEvent);
  // Not `await`ed by anything and never keeps the process alive.
  const timer = setInterval(() => {
    captureQuietChats().catch((err) => console.error(`[memory-capture] timer error: ${(err as Error).message}`));
  }, TIMER_MS);
  timer.unref();
  console.log('[memory-capture] fact capture enabled (completed+failed, quiet chats)');
  return () => { bus.off('event', onBusEvent); clearInterval(timer); };
}

/** Test-only: forget what the timer saw and which captures are running. */
export function resetCaptureStateForTest(): void {
  seen.clear();
  inFlight.clear();
}
