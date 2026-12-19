/**
 * `timon speech` and the MCP tool `speech_files` take the same route with the same body; the tool
 * is the General's alone and its schema stays short. Each test names the wrong variant it catches.
 *
 * `npm test -- src/cli-speech.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cli, withDaemon } from '../tests/helpers/mcp-cli-parity.js';
import { generalRouteAllowed } from './general/guard.js';
import { GENERAL_PRE_APPROVED_MCP_TOOLS, PRE_APPROVED_MCP_TOOLS } from './backends/mcp-preapproved.js';

const catalog = await import(pathToFileURL(fileURLToPath(new URL('../bin/timon-mcp-catalog.mjs', import.meta.url))).href) as {
  TOOLS: Array<{ name: string; description: string; inputSchema: unknown }>;
  runTool(name: string, args: Record<string, unknown>, ctx: unknown): Promise<unknown>;
};
const general = await import(pathToFileURL(fileURLToPath(new URL('../bin/mcp-tools-general.mjs', import.meta.url))).href) as {
  GENERAL_ONLY_TOOLS: readonly string[]; MAIN_CONVERSATION_TOOLS: readonly string[];
};

const dir = mkdtempSync(join(tmpdir(), 'timon-cli-speech-'));

test('CLI: one script line is one piece (UTF-8 umlauts kept, blank lines and a BOM dropped), flags reach the route as the MCP tool sends them', async () => {
  const script = join(dir, 'script.txt');
  writeFileSync(script, '\uFEFFGr\u00fc\u00df dich, Fu\u00dfball-Fans!\r\n\r\n  Gr\u00f6\u00dfe ist nicht alles.  \n\n\u00dcber alles Gute.\n', 'utf8');
  await withDaemon(async (base, seen) => {
    const run = await cli(base, ['speech', '--dir', join(dir, 'out'), '--file', script, '--voice', 'Kore', '--style', 'warm, schnell: Gr\u00f6\u00dfe', '--replace']);
    assert.equal(run.code, 0, run.out);
    const fromCli = seen.find((x) => x.url === '/api/gemini-live/speech-files');
    assert.equal(fromCli?.method, 'POST');
    assert.deepEqual(fromCli?.body, {
      dir: join(dir, 'out'),
      pieces: ['Gr\u00fc\u00df dich, Fu\u00dfball-Fans!', 'Gr\u00f6\u00dfe ist nicht alles.', '\u00dcber alles Gute.'],
      voice: 'Kore',
      style: 'warm, schnell: Gr\u00f6\u00dfe',
      replace: true,
    });
    // Without the optional flags only the folder and the pieces travel; a relative folder becomes absolute.
    seen.length = 0;
    assert.equal((await cli(base, ['speech', '--dir', 'rel-out', '--file', script])).code, 0);
    assert.deepEqual(Object.keys(seen[0]!.body).sort(), ['dir', 'pieces']);
    assert.equal(seen[0]!.body.dir, resolve('rel-out'));

    // The MCP tool relays to the same route with the same body fields.
    const sent: Array<{ method: string; path: string; body: unknown }> = [];
    const call = async (method: string, path: string, body: unknown) => { sent.push({ method, path, body }); return { status: 'done' }; };
    await catalog.runTool('speech_files', { dir: 'D:/p/a', pieces: ['eins'], voice: 'Kore', style: 'warm', replace: true, junk: 1 }, { call, env: { missionId: 'm' }, hostFiles: false });
    assert.deepEqual(sent, [{ method: 'POST', path: '/api/gemini-live/speech-files', body: { dir: 'D:/p/a', pieces: ['eins'], voice: 'Kore', style: 'warm', replace: true } }]);
    assert.equal(generalRouteAllowed('POST', sent[0]!.path), true);
  });
});

test('CLI: missing flags, an unreadable or empty script exit 64; a refusal exits 2 and shows the reason (Wrong: silent success)', async () => {
  const empty = join(dir, 'empty.txt');
  writeFileSync(empty, '\n  \n', 'utf8');
  await withDaemon(async (base, seen) => {
    assert.equal((await cli(base, ['speech'])).code, 64);
    assert.equal((await cli(base, ['speech', '--dir', dir])).code, 64);
    assert.equal((await cli(base, ['speech', '--dir', dir, '--file', join(dir, 'nope.txt')])).code, 64);
    assert.equal((await cli(base, ['speech', '--dir', dir, '--file', empty])).code, 64);
    assert.equal(seen.length, 0, 'nothing reached the daemon');
  });
  const script = join(dir, 's.txt');
  writeFileSync(script, 'Hallo.\n', 'utf8');
  await withDaemon(async (base) => {
    const run = await cli(base, ['speech', '--dir', dir, '--file', script]);
    assert.equal(run.code, 2);
    assert.match(run.out, /409/);
    assert.match(run.out, /speech_files_exists/);
  }, { status: 409, body: { error: 'nothing was spoken: 01.wav already exists', code: 'speech_files_exists' } });
});

test('CLI: a partial answer is continued at next, and a daemon without progress ends the loop (Wrong: half a script with exit 0, or an endless loop)', async () => {
  const script = join(dir, 'long.txt');
  writeFileSync(script, 'Eins.\nZwei.\n', 'utf8');
  await withDaemon(async (base, seen) => {
    const run = await cli(base, ['speech', '--dir', dir, '--file', script]);
    assert.equal(run.code, 2, run.out);
    const calls = seen.filter((x) => x.url === '/api/gemini-live/speech-files');
    assert.deepEqual(calls.map((x) => x.body.start), [undefined, 2]);
    assert.match(run.out, /no progress/);
  }, { status: 200, body: { status: 'partial', next: 2, files: [] } });
});

test('speech_files is a General-only tool with a short schema and no card (Wrong: every mission lists it, or a card asks first)', () => {
  assert.ok(general.GENERAL_ONLY_TOOLS.includes('speech_files'));
  assert.ok(general.MAIN_CONVERSATION_TOOLS.includes('speech_files'));
  assert.ok(catalog.TOOLS.some((t) => t.name === 'speech_files'));
  assert.ok(GENERAL_PRE_APPROVED_MCP_TOOLS.includes('mcp__timon__speech_files'));
  assert.ok(!PRE_APPROVED_MCP_TOOLS.includes('mcp__timon__speech_files'), 'a worker mission does not get it pre-approved');
  const tool = catalog.TOOLS.find((t) => t.name === 'speech_files')!;
  const bytes = Buffer.byteLength(JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }));
  assert.ok(bytes < 1100, `the schema costs tokens in every turn: ${bytes} bytes`);
});
