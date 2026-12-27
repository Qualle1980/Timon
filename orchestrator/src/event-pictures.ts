/**
 * Pictures and documents an agent's tools returned are not kept in the event store.
 *
 * No screen shows them (`toolResultText` in the chat reads text blocks only), yet each one was stored
 * twice, in `message.content[].content[]` and in `tool_use_result`: 300 MB of one conversation's 351 MB
 * (27/12/2026). Every read of that conversation parsed them all again and held the event loop.
 *
 * Only the bytes go. The block stays, with its type and how much was left out. What a person attached
 * sits directly in `message.content[]` and is kept: the chat shows it.
 */

/** Shorter strings are left alone: an id or a small icon costs nothing. */
const MIN_ENCODED_CHARS = 2_048;
const ENCODED_KEYS = new Set(['data', 'base64']);
const ENCODED_START = /^[A-Za-z0-9+/_=\s-]{256}/;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The same value without encoded bytes; the very same reference when there were none. */
function withoutBytes(value: unknown): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const slim = withoutBytes(entry);
      if (slim !== entry) changed = true;
      return slim;
    });
    return changed ? next : value;
  }
  if (!isRecord(value)) return value;
  let next: Json | null = null;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      if (ENCODED_KEYS.has(key) && entry.length >= MIN_ENCODED_CHARS && ENCODED_START.test(entry)) {
        next = { ...(next ?? value), [key]: '', omitted_chars: entry.length };
      }
      continue;
    }
    const slim = withoutBytes(entry);
    if (slim !== entry) next = { ...(next ?? value), [key]: slim };
  }
  return next ?? value;
}

/** A `user` event's payload as it is stored: tool results without the bytes of their pictures. */
export function withoutToolPictures(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  let next = payload;
  const message = payload.message;
  if (isRecord(message) && Array.isArray(message.content)) {
    let changed = false;
    const content = message.content.map((block: unknown) => {
      if (!isRecord(block) || block.type !== 'tool_result') return block;
      const slim = withoutBytes(block);
      if (slim !== block) changed = true;
      return slim;
    });
    if (changed) next = { ...next, message: { ...message, content } };
  }
  const result = withoutBytes(payload.tool_use_result);
  if (result !== payload.tool_use_result) next = { ...next, tool_use_result: result };
  return next;
}
