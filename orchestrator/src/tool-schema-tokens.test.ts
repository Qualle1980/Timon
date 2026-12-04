/**
 * Unit tests for the read-only MCP tool-schema token measurement.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONTEXT_WINDOW,
  TOKEN_RULE,
  estimateSchemaTokens,
  listMcpToolsModules,
  loadCatalog,
  measureNamedTools,
  measureProfiles,
  measureTools,
  shareOfWindow,
  toolDescriptorChars,
  toolsForProfile,
  topTools,
  type ToolDescriptor,
} from './tool-schema-tokens.js';

const tiny = (name: string, description: string): ToolDescriptor => ({
  name,
  description,
  inputSchema: { type: 'object', properties: {} },
});

test('estimateSchemaTokens rounds chars/4 up', () => {
  assert.equal(estimateSchemaTokens(0), 0);
  assert.equal(estimateSchemaTokens(1), 1);
  assert.equal(estimateSchemaTokens(4), 1);
  assert.equal(estimateSchemaTokens(5), 2);
  assert.equal(TOKEN_RULE, 'chars/4');
});

test('toolDescriptorChars counts the serialized JSON', () => {
  const tool = tiny('a', 'b');
  assert.equal(toolDescriptorChars(tool), JSON.stringify(tool).length);
});

test('measureTools sums per-tool rounded tokens', () => {
  // 5 chars → 2 tokens; 4 chars → 1 token; total tokens 3 (not ceil(9/4)).
  const a = { name: 'x', description: '12' }; // {"name":"x","description":"12"} = 29 chars
  const b = { name: 'y' }; // {"name":"y"} = 11 chars
  const measured = measureTools([a, b]);
  assert.equal(measured.chars, toolDescriptorChars(a) + toolDescriptorChars(b));
  assert.equal(
    measured.tokens,
    estimateSchemaTokens(toolDescriptorChars(a)) + estimateSchemaTokens(toolDescriptorChars(b)),
  );
  assert.equal(measured.sizes.length, 2);
});

test('topTools orders by tokens descending and keeps at most 10', () => {
  const sizes = Array.from({ length: 12 }, (_, i) => ({
    tool: `t${i}`,
    chars: (i + 1) * 4,
    tokens: i + 1,
  }));
  const top = topTools(sizes, 10);
  assert.equal(top.length, 10);
  assert.equal(top[0]!.tool, 't11');
  assert.equal(top[0]!.tokens, 12);
  assert.equal(top[9]!.tool, 't2');
  assert.ok(top.every((row) => typeof row.tool === 'string' && typeof row.tokens === 'number'));
});

test('unresolved profile has zero tools and a reason', () => {
  const row = measureNamedTools('browser', [], false, 'depends on agent config');
  assert.equal(row.resolved, false);
  assert.equal(row.tools, 0);
  assert.equal(row.chars, 0);
  assert.equal(row.tokens, 0);
  assert.equal(row.shareOf200k, 0);
  assert.deepEqual(row.top, []);
  assert.equal(row.reason, 'depends on agent config');
});

test('shareOfWindow divides by the 200k window', () => {
  assert.equal(shareOfWindow(20_000), 20_000 / CONTEXT_WINDOW);
  assert.equal(shareOfWindow(0), 0);
});

test('real bin catalog: every profile has tools > 0 or resolved false', async () => {
  const modules = listMcpToolsModules();
  assert.ok(modules.length >= 10, `expected mcp-tools-*.mjs modules, got ${modules.length}`);
  assert.ok(modules.includes('mcp-tools-general.mjs'));

  const catalog = await loadCatalog();
  assert.ok(catalog.TOOLS.length > 0, 'catalog TOOLS must not be empty');
  // Descriptors use inputSchema (camelCase), the field tools/list sends.
  assert.ok(
    catalog.TOOLS.every((t) => t.inputSchema !== undefined || 'inputSchema' in t),
    'every tool carries inputSchema',
  );
  assert.equal(
    catalog.TOOLS.some((t) => 'input_schema' in t),
    false,
    'tools/list does not use input_schema',
  );

  const ordinary = toolsForProfile(catalog, null);
  const general = toolsForProfile(catalog, 'general');
  const main = toolsForProfile(catalog, 'main');
  assert.ok(ordinary.length > 0);
  assert.ok(general.length > 0);
  assert.ok(main.length > 0);
  assert.ok(general.length < ordinary.length, 'general is a slim subset');

  const report = await measureProfiles(catalog);
  assert.equal(report.rule, TOKEN_RULE);
  assert.ok(report.profiles.length >= 3);
  for (const profile of report.profiles) {
    assert.ok(typeof profile.name === 'string' && profile.name.length > 0);
    assert.equal(typeof profile.resolved, 'boolean');
    assert.equal(typeof profile.tools, 'number');
    assert.equal(typeof profile.tokens, 'number');
    if (profile.resolved) {
      assert.ok(profile.tools > 0, `${profile.name} must list tools`);
      assert.ok(profile.tokens > 0);
      assert.ok(profile.top.length > 0 && profile.top.length <= 10);
    } else {
      assert.equal(profile.tools, 0);
      assert.ok(profile.reason && profile.reason.length > 0, `${profile.name} needs a reason`);
    }
  }
});
