// @ts-check
/**
 * Server-Sent Events parser for the Responses stream.
 *
 * Chunks may split anywhere, including inside a multi-byte UTF-8 character.
 * Decoding uses TextDecoder with `stream: true` so a partial code unit waits
 * for the next chunk instead of becoming U+FFFD.
 */

/**
 * @typedef {{ event: string; data: unknown }} SseEvent
 */

/**
 * Parse an async iterable of raw bytes into SSE events.
 *
 * - CRLF and LF are accepted as line endings.
 * - Multi-line `data:` fields are joined with `\n`.
 * - Comment lines (`:…`) are ignored.
 * - Unknown `event:` types are passed through.
 * - A final event at EOF is emitted even without a trailing blank line.
 * - `data` is JSON when the payload parses; otherwise the raw string.
 *
 * @param {AsyncIterable<Uint8Array>} chunks
 * @returns {AsyncGenerator<SseEvent, void, void>}
 */
export async function* parseSse(chunks) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  /** @type {string | undefined} */
  let eventType;
  /** @type {string[]} */
  let dataLines = [];
  let hasField = false;

  /**
   * @returns {SseEvent | null}
   */
  function takeEvent() {
    if (!hasField && dataLines.length === 0) {
      eventType = undefined;
      dataLines = [];
      return null;
    }
    const raw = dataLines.join('\n');
    /** @type {unknown} */
    let data = raw;
    if (raw.length > 0) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = raw;
      }
    }
    const event = { event: eventType ?? 'message', data };
    eventType = undefined;
    dataLines = [];
    hasField = false;
    return event;
  }

  /**
   * @param {string} line
   * @returns {SseEvent | null}
   */
  function feedLine(line) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') return takeEvent();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    hasField = true;
    if (field === 'event') {
      eventType = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
    // id / retry / unknown fields are ignored.
    return null;
  }

  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const event = feedLine(line);
      if (event) yield event;
    }
  }

  buffer += decoder.decode();
  if (buffer.length > 0) {
    const event = feedLine(buffer);
    buffer = '';
    if (event) yield event;
  }
  const trailing = takeEvent();
  if (trailing) yield trailing;
}
