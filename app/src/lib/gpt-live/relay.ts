import { spokenAnswer } from './bridge';

/** The part of a chat message the relay reads. */
export type RelayMessage = { id: string; role: string; voice?: unknown; content: string; text?: readonly string[] };

/** Renders an agent's markdown prose (`message.text`) to HTML. */
export type ProseHtml = (blocks: readonly string[]) => string;

/**
 * All an agent bubble says, as HTML. The prose of a turn sits in `text`
 * (markdown, rendered on display), not in `content`: live test 2026-12-02,
 * reading `content` alone left every answer unspoken.
 */
export function bubbleHtml(message: RelayMessage, prose?: ProseHtml): string {
  return message.content + (prose && message.text?.length ? prose(message.text) : '');
}

/** The agent's written bubbles that appeared since `before`, joined. Voice
 *  bubbles are GPT-Live's own words: saying them back would echo. */
export function answerSince(messages: readonly RelayMessage[], before: ReadonlySet<string>): string {
  return messages
    .filter((message) => message.role === 'agent' && !message.voice && message.content && !before.has(message.id))
    .map((message) => message.content)
    .join('\n');
}

/** What of each agent bubble the voice has already been given: id → content handed over. */
export type SpokenMarks = ReadonlyMap<string, string>;

/** Every agent bubble present now counts as heard: a voice session never reads the past. */
export function markAllSpoken(messages: readonly RelayMessage[], prose?: ProseHtml): Map<string, string> {
  const marks = new Map<string, string>();
  for (const message of messages) if (message.role === 'agent' && !message.voice) marks.set(message.id, bubbleHtml(message, prose));
  return marks;
}

/**
 * The written agent text the voice has not been given yet, and the marks
 * after handing it over. A bubble the turn kept writing into yields only what
 * was added to it.
 *
 * Live test 2026-12-02: pairing each voice request with "the bubbles that
 * appeared since it" failed three ways: resuming a stopped agent ends an empty
 * turn first, a second request lands mid-turn, and a turn may write on in a
 * bubble that already existed. Each spoke "finished without a written answer"
 * over a real answer. What was said is tracked instead of what was asked.
 *
 * Live test 2026-12-02 (2): older history loaded during a session lands in
 * front of the known bubbles; read as new, it spoke a status line of the day
 * before over the answer. A new answer only ever comes after the known
 * bubbles, so an unknown one in front of them is taken as heard, unspoken.
 */
export function unspokenAnswer(
  messages: readonly RelayMessage[],
  marks: SpokenMarks,
  prose?: ProseHtml,
): { html: string; marks: Map<string, string> } {
  const next = new Map(marks);
  const parts: string[] = [];
  let lastKnown = -1;
  messages.forEach((message, index) => { if (marks.has(message.id)) lastKnown = index; });
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'agent' || message.voice) continue;
    const html = bubbleHtml(message, prose);
    if (!html) continue;
    if (index < lastKnown && !marks.has(message.id)) { next.set(message.id, html); continue; }
    const said = marks.get(message.id) ?? '';
    if (said === html) continue;
    parts.push(said && html.startsWith(said) ? html.slice(said.length) : html);
    next.set(message.id, html);
  }
  return { html: parts.join('\n'), marks: next };
}

/** An agent turn GPT-Live did not ask for, watched since it started. */
export type UndelegatedWatch = { before: ReadonlySet<string> } | null;

export type RelayInput = {
  live: boolean;
  thinking: boolean;
  /** A delegation is queued or running: its answer goes back through it. */
  delegationPending: boolean;
  messages: readonly RelayMessage[];
};

/**
 * Follows the agent turns that start without a voice delegation (a typed
 * message, an ask_user answer, a mission waking up) and yields their written
 * answer once the turn ends, for GPT-Live to hear. A delegation in flight
 * covers whatever turn runs meanwhile, so the watch is dropped rather than
 * relaying the same answer twice.
 */
export function relayStep(
  watch: UndelegatedWatch,
  input: RelayInput,
  plain: (html: string) => string,
): { watch: UndelegatedWatch; relay: string | null } {
  if (!input.live || input.delegationPending) return { watch: null, relay: null };
  if (input.thinking) {
    return { watch: watch ?? { before: new Set(input.messages.map((message) => message.id)) }, relay: null };
  }
  if (!watch) return { watch: null, relay: null };
  // Nobody asked GPT-Live for this turn: a turn with nothing written stays silent.
  const text = spokenAnswer(answerSince(input.messages, watch.before), plain);
  return { watch: null, relay: text || null };
}
