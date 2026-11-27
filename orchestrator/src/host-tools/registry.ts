/**
 * P11 host tools — the registry (slice S1).
 *
 * Holds every tool definition under (name, version) with the hash of its
 * input JSON Schema. The hash is what the agent is shown in `tools` and must
 * send back with each call: a schema change between listing and call is a
 * refusal (`schema_hash_mismatch`), never a silent reinterpretation.
 *
 * Registration refuses, loudly, anything the classifier could not trust: a
 * duplicate (name, version), a non-strict input schema (unknown fields would
 * be stripped instead of refused), an unknown effect or class.
 */
import { z } from 'zod';
import {
  canonicalJson, sha256Hex, TOOL_CLASSES, TOOL_EFFECTS,
  type RegisteredTool, type ToolDefinition, type ToolInputSchema,
} from './types.js';

const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** `required` is a set: its order follows field declaration order and must not change the hash. */
function normalizeJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeJsonSchema);
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === 'required' && Array.isArray(v) && v.every((x) => typeof x === 'string')
      ? [...v].sort() : normalizeJsonSchema(v);
  }
  return out;
}

/** Stable hash of a schema: sha256 of the key-sorted zod 4 JSON Schema (`required` sorted). */
export function schemaHash(schema: ToolInputSchema): string {
  return sha256Hex(canonicalJson(normalizeJsonSchema(z.toJSONSchema(schema))));
}

/** True for `z.strictObject(...)` (catchall `never`): unknown keys are an error. */
function isStrictObject(schema: unknown): boolean {
  if (!(schema instanceof z.ZodObject)) return false;
  const catchall = schema._zod.def.catchall;
  return catchall instanceof z.ZodNever;
}

function key(name: string, version: number): string {
  return `${name}@${version}`;
}

export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();

  /** Adds a tool; throws on a duplicate (name, version) or an untrustworthy definition. */
  register<S extends ToolInputSchema>(def: ToolDefinition<S>): RegisteredTool {
    if (typeof def.name !== 'string' || !NAME_RE.test(def.name)) throw new Error(`host tool name must be snake_case: ${String(def.name)}`);
    if (!Number.isSafeInteger(def.version) || def.version < 1) throw new Error(`host tool ${def.name}: version must be a positive integer`);
    if (!(TOOL_EFFECTS as readonly string[]).includes(def.effect)) throw new Error(`host tool ${def.name}: unknown effect ${String(def.effect)}`);
    if (!(TOOL_CLASSES as readonly string[]).includes(def.class)) throw new Error(`host tool ${def.name}: unknown class ${String(def.class)}`);
    if (!isStrictObject(def.input)) throw new Error(`host tool ${def.name}: input must be a strict object schema (z.strictObject)`);
    const k = key(def.name, def.version);
    if (this.#tools.has(k)) throw new Error(`host tool ${k} is already registered`);
    const registered: RegisteredTool = Object.freeze({ ...(def as ToolDefinition), schemaHash: schemaHash(def.input) });
    this.#tools.set(k, registered);
    return registered;
  }

  get(name: string, version: number): RegisteredTool | undefined {
    return this.#tools.get(key(name, version));
  }

  /** Every tool, by name then version. */
  list(): RegisteredTool[] {
    return [...this.#tools.values()].sort((a, b) => (a.name === b.name ? a.version - b.version : a.name < b.name ? -1 : 1));
  }
}
