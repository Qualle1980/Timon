import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { z } from 'zod';
import { schemaHash, ToolRegistry } from './registry.js';

const def = (over: Record<string, unknown> = {}) => ({
  name: 'file_read', version: 1, description: 'Read a file.', input: z.strictObject({ path: z.string() }),
  effect: 'read' as const, class: 'SAFE' as const, ...over,
}) as never;

test('schema hash is stable across equal schemas and changes with the schema', () => {
  // Wrong variant caught: hashing object identity or key insertion order —
  // two equal schemas would differ, and the agent's hash would never match.
  const a = schemaHash(z.strictObject({ a: z.string(), b: z.number() }));
  const b = schemaHash(z.strictObject({ b: z.number(), a: z.string() }));
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  // Wrong variant caught: hash over field names only — a type change would keep old approvals valid.
  assert.notEqual(a, schemaHash(z.strictObject({ a: z.string(), b: z.string() })));
});

test('duplicate name + version is refused, a new version is accepted', () => {
  // Wrong variant caught: Map.set overwrite — a later registration would
  // silently replace a tool (and its class) under the same name and version.
  const r = new ToolRegistry();
  r.register(def());
  assert.throws(() => r.register(def({ class: 'SAFE', effect: 'read' })), /already registered/);
  r.register(def({ version: 2 }));
  assert.deepEqual(r.list().map((t) => `${t.name}@${t.version}`), ['file_read@1', 'file_read@2']);
  assert.equal(r.get('file_read', 2)?.version, 2);
  assert.equal(r.get('file_read', 3), undefined);
  assert.equal(r.get('file_read', 1)?.schemaHash, schemaHash(z.strictObject({ path: z.string() })));
});

test('a non-strict input schema is refused', () => {
  // Wrong variant caught: z.object (strips unknown fields) accepted — an
  // unknown field would be dropped silently instead of refused.
  const r = new ToolRegistry();
  assert.throws(() => r.register(def({ input: z.object({ path: z.string() }) })), /strict/);
  assert.throws(() => r.register(def({ input: z.looseObject({ path: z.string() }) })), /strict/);
});

test('bad name, version, class or effect is refused at registration', () => {
  // Wrong variant caught: trusting the type only — a JS caller or a cast could register effect 'delte'.
  const r = new ToolRegistry();
  assert.throws(() => r.register(def({ effect: 'delte' })), /effect/);
  assert.throws(() => r.register(def({ class: 'NEVER' })), /class/);
  assert.throws(() => r.register(def({ version: 0 })), /version/);
  assert.throws(() => r.register(def({ name: 'File Read' })), /name/);
});
