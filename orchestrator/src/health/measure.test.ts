/** Where the figures come from: the launcher's note, the backup folder, the drive, the sign-ins in use. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-health-measure-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../../tests/helpers/claude-provider.js');
const { newestBackup, readBackup, readDisk, readFreeMemory, readRestartBrake, readSignIns, systemDrive } = await import('./measure.js');
const { dbApi } = await import('../db.js');
const { invalidateSettingsCache } = await import('../settings.js');
const { upsertAgent } = await import('../agent.js');
const { setMainAgentName } = await import('../main-agent.js');
const { setProviderSignInForTest } = await import('../backends/sign-in-state.js');
test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const NOW = Date.now();

test('the launcher note: missing, whole, with a byte order mark, broken, from the future', async () => {
  const home = join(ROOT, 'brake');
  const file = join(home, 'tmp', 'restart-brake.json');
  assert.equal(await readRestartBrake(home, NOW), null);
  mkdirSync(join(home, 'tmp'), { recursive: true });
  const at = NOW - 3_600_000;
  const note = JSON.stringify({ at: new Date(at).toISOString(), restarts: 5, windowMinutes: 10 });
  const written = Math.floor(NOW / 1000) - 600;
  const read = async (text: string) => { writeFileSync(file, text); utimesSync(file, written, written); return readRestartBrake(home, NOW); };
  assert.deepEqual(await read(note), { at, restarts: 5 });
  assert.deepEqual(await read(`\uFEFF${note}`), { at, restarts: 5 });
  for (const damaged of ['', '{"at": "20', 'null', '7', '{"at":"soon","restarts":"many"}', JSON.stringify({ at: new Date(NOW + 9e6).toISOString() })]) {
    assert.deepEqual(await read(damaged), { at: written * 1000, restarts: null }, JSON.stringify(damaged));
  }
});

test('the newest complete backup by its name; a folder that is gone is not an empty one', async () => {
  const dir = join(ROOT, 'backups');
  assert.deepEqual(await newestBackup(dir, true), { reachable: true, newest: null });
  assert.deepEqual(await newestBackup(dir, false), { reachable: false, newest: null });
  mkdirSync(dir);
  assert.deepEqual(await newestBackup(dir, false), { reachable: true, newest: null });
  writeFileSync(join(dir, 'timon-2026-01-03.tar.gz'), 'x');
  writeFileSync(join(dir, 'timon-2026-01-04.tar.gz'), '');
  writeFileSync(join(dir, 'timon-2026-01-05.tar.gz.partial'), 'x');
  mkdirSync(join(dir, 'timon-2026-01-06.tar.gz'));
  assert.deepEqual(await newestBackup(dir, false), { reachable: true, newest: new Date(2026, 0, 3, 12).getTime() });
});

test('without a nightly backup and without an end-of-day run there is nothing to check', async () => {
  assert.equal((await readBackup()).by, null);
  process.env.TIMON_WORKDAY_END_TASK = 'Some Task';
  invalidateSettingsCache();
  assert.equal((await readBackup()).by, 'workday');
});

test('the system drive and its space; free memory is no figure on macOS', async () => {
  assert.equal(systemDrive({ SystemDrive: 'D:' }, 'win32'), 'D:\\');
  assert.equal(systemDrive({}, 'win32'), 'C:\\');
  const disk = await readDisk();
  assert.ok(disk.total > 0 && disk.free > 0 && disk.free <= disk.total);
  assert.equal(readFreeMemory('darwin'), null);
  assert.ok(readFreeMemory('linux')! > 0);
});

test('only the main agent and agents that ran lately make a provider one in use', () => {
  const config = { model: 'm', memory_scope: 'NONE' } as const;
  upsertAgent({ name: 'Chief', system_prompt: 'x', config: { ...config, backend: 'claude', role: 'orchestrator', skills: [], mcp_servers: [] } });
  upsertAgent({ name: 'p.idle', system_prompt: 'x', config: { ...config, backend: 'codex', skills: [], mcp_servers: [] } });
  setMainAgentName('Chief');
  setProviderSignInForTest('claude', false);
  const read = () => readSignIns(Date.now()).map((f) => [f.id, f.main, f.signedIn]).sort();
  assert.deepEqual(read(), [['claude', true, false]]);
  setProviderSignInForTest('claude', true);
  dbApi.createMission(randomUUID(), 'p.idle', 'x');
  setProviderSignInForTest('codex', false);
  assert.deepEqual(read(), [['claude', true, true], ['codex', false, false]]);
});
