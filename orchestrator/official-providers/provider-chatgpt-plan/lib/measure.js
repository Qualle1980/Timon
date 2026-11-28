// @ts-check
/**
 * Content-free measurement of one Responses request (P14 S0).
 *
 * Only sizes, counts and short hashes leave this module: never a text, an
 * argument, an output, a tool name or a path. The body is read, never changed,
 * so a measured request is byte-identical to an unmeasured one.
 *
 * Shared prefix: the longest run of bytes this request starts with that the
 * previous request of the same session also started with, in the order a
 * provider renders it (tools, then the input items). Whole unchanged items
 * count fully; the first changed item counts up to its first differing byte.
 * A changed model or tool list shares nothing. Counted in the component layout
 * (the serialized tools plus each serialized item, no JSON framing): the same
 * layout as toolsBytes + instructionsBytes + historyBytes + inputBytes +
 * turnItemsBytes, so a byte-identical request shares exactly that sum.
 *
 * Cost: the history grows every round, so items already measured are not
 * serialized again. With `where.source` (the dialect's own message objects,
 * one per input item after the developer message, never mutated once pushed)
 * each item is serialized once; the developer message and the tools are
 * reused while unchanged.
 */
import { createHash } from 'node:crypto';

const encoder = new TextEncoder();

/** @param {string} text */
function bytes(text) {
  return encoder.encode(text).length;
}

/** @param {string} text */
function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** JSON of one array element (`undefined` and functions render as null in an array). @param {unknown} v */
function elementJson(v) {
  const json = JSON.stringify(v);
  return json === undefined ? 'null' : json;
}

/**
 * Bytes two serialized items share from their start, in UTF-8.
 * @param {string} a @param {string} b
 */
function commonPrefixBytes(a, b) {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  const n = Math.min(x.length, y.length);
  let i = 0;
  while (i < n && x[i] === y[i]) i += 1;
  return i;
}

/**
 * @param {unknown} tools
 * @returns {number}
 */
function countTools(tools) {
  if (!Array.isArray(tools)) return 0;
  let n = 0;
  for (const t of tools) {
    const inner = t && typeof t === 'object' && Array.isArray(/** @type {{ tools?: unknown }} */ (t).tools)
      ? /** @type {{ tools: unknown[] }} */ (t).tools
      : null;
    n += inner ? inner.length : 1;
  }
  return n;
}

/**
 * @typedef {{
 *   requestBytes: number;
 *   instructionsBytes: number;
 *   toolsBytes: number;
 *   toolCount: number;
 *   historyBytes: number;
 *   historyItems: number;
 *   inputBytes: number;
 *   turnItemsBytes: number;
 *   turnItems: number;
 *   prefixHash: string;
 *   sharedPrefixBytes: number | null;
 *   sharedPrefixItems: number | null;
 * }} RequestSnapshot
 *
 * @typedef {{ json: string; size: number }} Entry
 */

/**
 * One meter per session: it remembers the previous request's serialized items
 * (in memory only, never handed out) to find the shared prefix.
 */
export function createRequestMeter() {
  /** @type {{ head: string; items: string[] } | null} */
  let previous = null;
  /** @type {WeakMap<object, Entry>} */
  const bySource = new WeakMap();
  /** @type {{ content: string; entry: Entry; hash: string } | null} */
  let developer = null;
  /** @type {{ ref: unknown; size: number; hash: string; count: number } | null} */
  let toolsSeen = null;

  /** @param {unknown} tools */
  const toolsOf = (tools) => {
    if (toolsSeen && toolsSeen.ref === tools) return toolsSeen;
    const json = tools === undefined ? '' : JSON.stringify(tools);
    toolsSeen = { ref: tools, size: json ? bytes(json) : 0, hash: digest(json), count: countTools(tools) };
    return toolsSeen;
  };

  /** @param {unknown} item @returns {{ entry: Entry; hash: string }} */
  const developerOf = (item) => {
    const content = item && typeof item === 'object' ? /** @type {{ content?: unknown }} */ (item).content : undefined;
    if (developer && typeof content === 'string' && developer.content === content) return developer;
    const json = elementJson(item);
    const entry = { json, size: bytes(json) };
    const hash = digest(json);
    if (typeof content === 'string') developer = { content, entry, hash };
    return { entry, hash };
  };

  return {
    /**
     * @param {Record<string, unknown>} body the body exactly as it is sent
     * @param {{ turnStart: number; source?: readonly unknown[] }} where index in the history
     *   (developer excluded) of this turn's user message; `source` = the messages the input
     *   was built from, one per item after the developer message
     * @returns {RequestSnapshot}
     */
    snapshot(body, where) {
      const input = Array.isArray(body.input) ? body.input : [];
      const source = Array.isArray(where.source) && where.source.length === input.length - 1 ? where.source : null;
      const tools = toolsOf(body.tools);
      const dev = input.length > 0 ? developerOf(input[0]) : null;

      /** @type {Entry[]} */
      const entries = input.map((item, i) => {
        if (i === 0 && dev) return dev.entry;
        const src = source ? source[i - 1] : null;
        if (src && typeof src === 'object') {
          const hit = bySource.get(src);
          if (hit) return hit;
        }
        const json = elementJson(item);
        const entry = { json, size: bytes(json) };
        if (src && typeof src === 'object') bySource.set(src, entry);
        return entry;
      });
      const sizes = entries.map((e) => e.size);
      const items = entries.map((e) => e.json);

      const modelJson = elementJson(body.model ?? null);
      const head = `${modelJson}\u0000${tools.hash}`;

      const userAt = 1 + where.turnStart; // input[0] is the developer message
      const sum = (/** @type {number} */ from, /** @type {number} */ to) => {
        let n = 0;
        for (let i = from; i < Math.min(to, sizes.length); i += 1) n += sizes[i] ?? 0;
        return n;
      };

      let sharedPrefixBytes = null;
      let sharedPrefixItems = null;
      if (previous) {
        if (previous.head !== head) {
          sharedPrefixBytes = 0;
          sharedPrefixItems = 0;
        } else {
          const prev = previous.items;
          let k = 0;
          while (k < items.length && k < prev.length && items[k] === prev[k]) k += 1;
          const partial = k < items.length && k < prev.length
            ? commonPrefixBytes(/** @type {string} */ (items[k]), /** @type {string} */ (prev[k]))
            : 0;
          sharedPrefixItems = k;
          sharedPrefixBytes = tools.size + sum(0, k) + partial;
        }
      }
      previous = { head, items };

      // The wire bytes without serializing the history again: the body with an empty
      // input (and a one-byte tools placeholder), plus the items, their commas and the tools.
      let requestBytes;
      if (Array.isArray(body.input)) {
        const rest = { ...body, input: [], ...(body.tools !== undefined ? { tools: 0 } : {}) };
        requestBytes = bytes(JSON.stringify(rest)) + sum(0, sizes.length) + Math.max(0, sizes.length - 1)
          + (body.tools !== undefined ? tools.size - 1 : 0);
      } else {
        requestBytes = bytes(JSON.stringify(body));
      }

      return {
        requestBytes,
        instructionsBytes: sizes[0] ?? 0,
        toolsBytes: tools.size,
        toolCount: tools.count,
        historyBytes: sum(1, userAt),
        historyItems: Math.max(0, Math.min(userAt, sizes.length) - 1),
        inputBytes: sizes[userAt] ?? 0,
        turnItemsBytes: sum(userAt + 1, sizes.length),
        turnItems: Math.max(0, sizes.length - userAt - 1),
        prefixHash: digest(JSON.stringify([modelJson, dev ? dev.hash : '', tools.hash])).slice(0, 16),
        sharedPrefixBytes,
        sharedPrefixItems,
      };
    },
  };
}
