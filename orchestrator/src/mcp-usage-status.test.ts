/**
 * `usage_status` MCP tool: short quota windows for the General (and the main
 * profile), shaped from a stubbed daemon `/api/usage` answer.
 *
 * `npm test -- src/mcp-usage-status.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadMcpCatalog } from './remote-mcp/catalog.js';

const general = await import(pathToFileURL(fileURLToPath(new URL('../bin/mcp-tools-general.mjs', import.meta.url))).href) as {
  GENERAL_READ_TOOLS: readonly string[];
};

function recorder(reply: (method: string, path: string) => unknown) {
  const sent: string[] = [];
  const call = async (method: string, path: string) => {
    sent.push(`${method} ${path}`);
    return reply(method, path);
  };
  return { sent, ctx: { call, env: {}, hostFiles: true } };
}

test('usage_status is listed for the General profile', () => {
  assert.ok(general.GENERAL_READ_TOOLS.includes('usage_status'));
});

test('usage_status: one backend shapes five-hour and week windows in local time', async () => {
  const { runTool } = await loadMcpCatalog();
  const { sent, ctx } = recorder((method, path) => {
    assert.equal(method, 'GET');
    assert.equal(path, '/api/usage?backend=claude');
    return {
      backend: 'claude',
      supported: true,
      connected: true,
      windows: {
        five_hour: { utilization: 27, resets_at: '2026-12-10T20:00:00.000Z' },
        seven_day: { utilization: 16, resets_at: '2026-12-14T00:00:00.000Z' },
      },
      // Must never leak into the tool answer.
      extra: { is_enabled: true, utilization: 0, used_credits: 12, monthly_limit: 100 },
    };
  });
  const out = await runTool('usage_status', { backend: 'claude' }, ctx) as {
    backends: Array<Record<string, unknown>>;
  };
  assert.deepEqual(sent, ['GET /api/usage?backend=claude']);
  assert.equal(out.backends.length, 1);
  const row = out.backends[0]!;
  assert.equal(row.backend, 'claude');
  assert.equal(row.five_hour_used_pct, 27);
  assert.equal(row.week_used_pct, 16);
  assert.match(String(row.five_hour_resets_at), /\(UTC[+-]/);
  assert.match(String(row.week_resets_at), /\(UTC[+-]/);
  assert.equal(row.unavailable, undefined);
  assert.equal(row.extra, undefined);
  assert.equal(row.used_credits, undefined);
  assert.equal(JSON.stringify(out).includes('used_credits'), false);
});

test('usage_status: an unavailable backend carries its reason', async () => {
  const { runTool } = await loadMcpCatalog();
  const { ctx } = recorder(() => ({
    backend: 'codex',
    supported: true,
    connected: false,
    reason: 'not_signed_in',
  }));
  const out = await runTool('usage_status', { backend: 'codex' }, ctx) as {
    backends: Array<Record<string, unknown>>;
  };
  assert.deepEqual(out.backends, [{ backend: 'codex', unavailable: 'not_signed_in' }]);
});

test('usage_status: empty backend reads every catalogue entry with a usage probe', async () => {
  const { runTool } = await loadMcpCatalog();
  const { sent, ctx } = recorder((method, path) => {
    if (path === '/api/backends/catalog') {
      return {
        backends: [
          { id: 'claude', accountUsage: true },
          { id: 'echo', accountUsage: false },
          { id: 'shared', usageFrom: 'claude' },
          { id: 'codex', accountUsage: true },
        ],
      };
    }
    if (path.includes('backend=claude')) {
      return {
        backend: 'claude', supported: true, connected: true,
        windows: { five_hour: { utilization: 10, resets_at: '2026-12-10T18:00:00.000Z' }, seven_day: null },
      };
    }
    if (path.includes('backend=shared')) {
      return {
        backend: 'shared', supported: true, connected: true,
        windows: { five_hour: { utilization: 10, resets_at: '2026-12-10T18:00:00.000Z' }, weekly: { utilization: 40, resets_at: '2026-12-17T00:00:00.000Z' } },
      };
    }
    if (path.includes('backend=codex')) {
      return { backend: 'codex', supported: false, reason: 'backend "codex" exposes no account usage' };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  const out = await runTool('usage_status', {}, ctx) as { backends: Array<Record<string, unknown>> };
  assert.deepEqual(sent, [
    'GET /api/backends/catalog',
    'GET /api/usage?backend=claude',
    'GET /api/usage?backend=shared',
    'GET /api/usage?backend=codex',
  ]);
  assert.equal(out.backends.length, 3);
  assert.equal(out.backends[0]!.backend, 'claude');
  assert.equal(out.backends[0]!.five_hour_used_pct, 10);
  assert.equal(out.backends[1]!.backend, 'shared');
  assert.equal(out.backends[1]!.week_used_pct, 40);
  assert.deepEqual(out.backends[2], {
    backend: 'codex',
    unavailable: 'backend "codex" exposes no account usage',
  });
});
