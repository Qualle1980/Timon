/**
 * `timon mission export <id>` (P22 S5): relays to the route, writes the body
 * as is (stdout or --out), and says when the export was cut at the size cap.
 * Catches: a CLI that parses and re-serialises the JSON lines (a one-line
 * body would come back pretty-printed), that drops --max-bytes, or that keeps
 * quiet about an incomplete file.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli, withDaemon } from '../tests/helpers/mcp-cli-parity.js';

test('mission export: same route, body written verbatim to --out, max bytes passed on', async () => {
  await withDaemon(async (base, seen) => {
    const out = join(mkdtempSync(join(tmpdir(), 'timon-cli-export-')), 'm.jsonl');
    const run = await cli(base, ['mission', 'export', 'm 1', '--out', out, '--max-bytes', '4096']);
    assert.equal(run.code, 0, run.out);
    const call = seen.find((x) => x.url.startsWith('/api/missions/'));
    assert.equal(`${call?.method} ${call?.url}`, 'GET /api/missions/m%201/export?max_bytes=4096');
    assert.equal(readFileSync(out, 'utf8'), '{"kind":"end","complete":true}');
    assert.ok(!run.out.includes('warning'), run.out);
    assert.equal((await cli(base, ['mission', 'export'])).code, 64);
  }, { status: 200, body: { kind: 'end', complete: true } });
});

test('mission export: a cut export warns on stderr; a refusal exits non-zero', async () => {
  await withDaemon(async (base) => {
    const run = await cli(base, ['mission', 'export', 'm']);
    assert.equal(run.code, 0);
    assert.match(run.out, /cut at the size cap/);
  }, { status: 200, body: { kind: 'end', complete: false, reason: 'size_cap' } });
  await withDaemon(async (base) => {
    const run = await cli(base, ['mission', 'export', 'm']);
    assert.equal(run.code, 2);
    assert.match(run.out, /403/);
  }, { status: 403, body: { error: 'forbidden', code: 'out_of_scope' } });
});
