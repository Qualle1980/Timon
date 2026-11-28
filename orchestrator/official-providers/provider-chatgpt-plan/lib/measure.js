// @ts-check
/**
 * Content-free measurement of one Responses request (P14 S0).
 *
 * Only sizes, counts and short hashes leave this module: never a text, an
 * argument, an output, a tool name or a path. The body is read, never changed,
 * so a measured request is byte-identical to an unmeasured one.
 *
 * Shared prefix: the part of this request that the previous request of the same
 * session also started with, in the order a provider renders it (model and
 * tools, then the input items). A changed model or tool list shares nothing.
 */
import { createHash } from 'node:crypto';

const encoder = new TextEncoder();

/** @param {unknown} value */
function jsonBytes(value) {
  return value === undefined ? 0 : encoder.encode(JSON.stringify(value)).length;
}

/** @param {string} text */
function digest(text) {
  return createHash('sha256').update(text).digest('hex');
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
 */

/**
 * One meter per session: it remembers the previous request's item hashes
 * (in memory only) to find the shared prefix.
 */
export function createRequestMeter() {
  /** @type {{ head: string; items: string[]; sizes: number[] } | null} */
  let previous = null;

  return {
    /**
     * @param {Record<string, unknown>} body the body exactly as it is sent
     * @param {{ turnStart: number }} where index in the history (developer excluded) of this turn's user message
     * @returns {RequestSnapshot}
     */
    snapshot(body, where) {
      const input = Array.isArray(body.input) ? body.input : [];
      const serialized = input.map((item) => JSON.stringify(item));
      const sizes = serialized.map((s) => encoder.encode(s).length);
      const toolsJson = body.tools === undefined ? '' : JSON.stringify(body.tools);
      const toolsBytes = toolsJson ? encoder.encode(toolsJson).length : 0;
      const head = digest(JSON.stringify([body.model ?? null, toolsJson]));
      const items = serialized.map(digest);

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
          let k = 0;
          while (k < items.length && k < previous.items.length && items[k] === previous.items[k]) k += 1;
          sharedPrefixItems = k;
          sharedPrefixBytes = toolsBytes + sum(0, k);
        }
      }
      previous = { head, items, sizes };

      return {
        requestBytes: jsonBytes(body),
        instructionsBytes: sizes[0] ?? 0,
        toolsBytes,
        toolCount: countTools(body.tools),
        historyBytes: sum(1, userAt),
        historyItems: Math.max(0, Math.min(userAt, sizes.length) - 1),
        inputBytes: sizes[userAt] ?? 0,
        turnItemsBytes: sum(userAt + 1, sizes.length),
        turnItems: Math.max(0, sizes.length - userAt - 1),
        prefixHash: digest(JSON.stringify([body.model ?? null, serialized[0] ?? '', toolsJson])).slice(0, 16),
        sharedPrefixBytes,
        sharedPrefixItems,
      };
    },
  };
}
