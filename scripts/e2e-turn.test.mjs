/**
 * Unit coverage for `scripts/e2e-turn.mjs` (P19.3).
 *
 * Covers argument rules, codex refusal, log redaction, free-port / temp-home
 * selection, and cleanup against a tiny fake daemon. Never boots the real
 * Timon daemon (that belongs to a manual `node scripts/e2e-turn.mjs` run).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT, parseArgs, redactSecrets, isTrackedPid, freePort, createRunHome,
  killTrackedPid, daemonEnv, helpText, installFakeProviderPlugin,
  daemonEntry,
  judgeTurn,
  descendantsIn,
  pidAlive,
} from './e2e-turn.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(ROOT, 'e2e-turn.mjs');

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    windowsHide: true,
  });
}

test('--help prints usage and exits 0', () => {
  const r = runCli(['--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /e2e-turn/);
  assert.match(helpText(), /--provider/);
  assert.match(helpText(), /--yes-real-turn/);
  assert.match(helpText(), /fake CLI/);
});

test('unknown flag is usage (exit 2)', () => {
  const r = runCli(['--nope']);
  assert.equal(r.status, EXIT.usage, r.stdout + r.stderr);
});

test('--provider without --yes-real-turn is usage', () => {
  const r = runCli(['--provider', 'claude']);
  assert.equal(r.status, EXIT.usage, r.stdout + r.stderr);
  assert.match(r.stderr + r.stdout, /yes-real-turn/);
});

test('--yes-real-turn without --provider is usage', () => {
  const r = runCli(['--yes-real-turn']);
  assert.equal(r.status, EXIT.usage, r.stdout + r.stderr);
  assert.match(r.stderr + r.stdout, /--provider/);
});

test('codex is always refused, even with both real-turn flags', () => {
  const parsed = parseArgs(['--provider', 'codex', '--yes-real-turn']);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exit, EXIT.usage);
  assert.match(parsed.message, /codex/i);

  const r = runCli(['--provider', 'codex', '--yes-real-turn']);
  assert.equal(r.status, EXIT.usage, r.stdout + r.stderr);
  assert.match(r.stderr + r.stdout, /codex/i);
});

test('CODEX case is refused the same way', () => {
  const parsed = parseArgs(['--provider', 'Codex', '--yes-real-turn']);
  assert.equal(parsed.ok, false);
  assert.match(parsed.message, /codex/i);
});

test('parseArgs accepts the default (fake) mode and keep/json flags', () => {
  const parsed = parseArgs(['--keep', '--json']);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.provider, null);
  assert.equal(parsed.value.yesRealTurn, false);
  assert.equal(parsed.value.keep, true);
  assert.equal(parsed.value.json, true);
});

test('parseArgs accepts a real provider when both flags are set', () => {
  const parsed = parseArgs(['--provider', 'claude', '--yes-real-turn']);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value.provider, 'claude');
  assert.equal(parsed.value.yesRealTurn, true);
});

test('redactSecrets masks tokens, bearer headers and daemon-token file contents', () => {
  const token = 'tok_' + 'a'.repeat(40);
  const log = [
    `Authorization: Bearer ${token}`,
    `daemon-token=${token}`,
    `TIMON_API_TOKEN=${token}`,
    'cookie: session=abc; Path=/',
    'plain line without secrets',
  ].join('\n');
  const out = redactSecrets(log, [token, 'session=abc']);
  assert.doesNotMatch(out, new RegExp(token));
  assert.doesNotMatch(out, /session=abc/);
  assert.match(out, /plain line without secrets/);
  assert.match(out, /\*\*\*/);
});

test('redactSecrets never throws on empty input', () => {
  assert.equal(redactSecrets('', []), '');
  assert.equal(redactSecrets(null, ['x']), '');
});

test('freePort never returns 3000 and the chosen port is free', async () => {
  const port = await freePort();
  assert.notEqual(port, 3000);
  assert.ok(port > 0 && port < 65536);
  await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve());
    });
  });
});

test('createRunHome is under the OS temp dir, never the default home', () => {
  const home = createRunHome();
  try {
    assert.ok(existsSync(home));
    const temp = tmpdir();
    assert.ok(
      home.toLowerCase().startsWith(temp.toLowerCase())
        || home.replace(/\\/g, '/').toLowerCase().includes('/tmp')
        || home.toLowerCase().includes('\\temp\\'),
      `home ${home} should be temporary (temp root ${temp})`,
    );
    assert.doesNotMatch(home, /[\\/]\.timon([\\/]|$)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('isTrackedPid refuses 0, negatives, NaN and non-integers', () => {
  assert.equal(isTrackedPid(0), false);
  assert.equal(isTrackedPid(-1), false);
  assert.equal(isTrackedPid(NaN), false);
  assert.equal(isTrackedPid(1.5), false);
  assert.equal(isTrackedPid(undefined), false);
  assert.equal(isTrackedPid(null), false);
  assert.equal(isTrackedPid(1234), true);
});

test('killTrackedPid ignores unsafe ids and never signals a process group', () => {
  assert.equal(killTrackedPid(0), false);
  assert.equal(killTrackedPid(-5), false);
  assert.equal(killTrackedPid(undefined), false);
});

test('daemonEnv forces a throwaway home, free port, resource guard off, telemetry/update/notices off', () => {
  const env = daemonEnv({
    home: join(tmpdir(), 'timon-e2e-home-x'),
    port: 41234,
    pathPrefix: join(tmpdir(), 'bin'),
  });
  assert.equal(env.TIMON_HOME, join(tmpdir(), 'timon-e2e-home-x'));
  assert.equal(env.PORT, '41234');
  assert.equal(env.TIMON_RESOURCE_GUARD_ENABLED, '0');
  assert.equal(env.TIMON_TELEMETRY, '0');
  assert.equal(env.TIMON_UPDATES_CHECK, '0');
  assert.equal(env.TIMON_NOTICES_CHECK, '0');
  assert.equal(env.TIMON_CLI_UPDATE_CHECK, '0');
  assert.equal(env.TIMON_APP_ENABLED, '0');
  assert.notEqual(env.PORT, '3000');
});

test('cleanup kills only the tracked fake-daemon pid and removes the temp home', async () => {
  const home = mkdtempSync(join(tmpdir(), 'timon-e2e-cleanup-'));
  const marker = join(home, 'alive.txt');
  writeFileSync(marker, '1');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  assert.ok(child.pid && isTrackedPid(child.pid));
  await new Promise((r) => setTimeout(r, 200));

  const killed = killTrackedPid(child.pid);
  assert.equal(killed, true);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      process.kill(child.pid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch {
      break;
    }
  }
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });

  rmSync(home, { recursive: true, force: true });
  assert.equal(existsSync(home), false);
});

test('installFakeProviderPlugin declares the package and puts the CLI under plugins/', () => {
  const home = mkdtempSync(join(tmpdir(), 'timon-e2e-plugin-'));
  try {
    const { pkgDir, cliPath } = installFakeProviderPlugin(home);
    const rootPkg = JSON.parse(readFileSync(join(home, 'plugins', 'package.json'), 'utf8'));
    assert.equal(rootPkg.dependencies['timon-e2e-fake'], '0.0.0');
    assert.ok(existsSync(join(pkgDir, 'index.js')));
    assert.ok(existsSync(join(pkgDir, 'package.json')));
    assert.ok(existsSync(cliPath));
    assert.ok(
      cliPath.replace(/\\/g, '/').includes('/plugins/'),
      `CLI must live under plugins/ for binary resolution, got ${cliPath}`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the test file itself never imports the orchestrator daemon entry', () => {
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.doesNotMatch(source, /dist\/index\.js|src\/index\.ts|src\/boot\.ts/);
  assert.doesNotMatch(source, /orchestrator\/dist|orchestrator\/src\/boot/);
});

test('a failed turn, a wrong answer or a double result never passes', () => {
  const ev = (type, payload) => ({ type, payload: JSON.stringify(payload) });
  const user = ev('user', {});
  const said = (text) => ev('assistant', { message: { content: [{ type: 'text', text }] } });
  const good = ev('result', { subtype: 'success', is_error: false });
  const bad = ev('result', { subtype: 'success', is_error: true });
  const running = { status: 'running', turn_complete: true, turn_active: false };
  const pass = (status, events, expected = 'e2e-ok') => judgeTurn({ status, events, expected }).every((c) => c.ok);
  assert.equal(pass(running, [user, said('e2e-ok'), good]), true);
  assert.equal(pass({ status: 'failed' }, [user, said('e2e-ok'), good]), false);
  assert.equal(pass({ status: 'terminated' }, [user, said('e2e-ok'), good]), false);
  assert.equal(pass({ status: 'running', turn_complete: false, turn_active: true }, [user, said('e2e-ok'), good]), false);
  assert.equal(pass(running, [user, said('e2e-ok'), bad]), false);
  assert.equal(pass(running, [user, said('else'), good]), false);
  assert.equal(pass(running, [user, said('Say e2e-ok now'), good]), false, 'an echo is no answer');
  assert.equal(pass(running, [user, said('e2e-ok'), ev('result', {})]), false, 'a result without a verdict');
  assert.equal(pass(running, [user, said('e2e-ok'), good, good]), false);
  assert.equal(pass(running, [said('e2e-ok'), good]), false);
  assert.equal(pass(running, [user, said('Yes'), good], null), true);
  assert.equal(pass(running, [user, good], null), false);
});

test('a pid nobody reported counts as alive, and codex under any id is refused', () => {
  assert.equal(pidAlive(null), true);
  assert.equal(pidAlive(process.pid), true);
  assert.equal(parseArgs(['--provider', 'my-codex-profile', '--yes-real-turn']).ok, false);
});

test('the run uses the sources of this checkout and nothing of the Timon of the machine', () => {
  assert.match(daemonEntry().args.at(-1), /index\.ts$/);
  process.env.TIMON_E2E_LEAK = 'x';
  try {
    assert.equal(daemonEnv({ home: tmpdir(), port: 41234 }).TIMON_E2E_LEAK, undefined);
  } finally { delete process.env.TIMON_E2E_LEAK; }
});

test('the processes below the daemon are found, and nothing else', () => {
  const table = '  1 0\n 10 1\n 11 10\n 12 11\n 20 1\n 21 20\n';
  assert.deepEqual(descendantsIn(table, 10), [11, 12]);
  assert.deepEqual(descendantsIn('', 10), []);
});

test('killing a tracked process kills the child it started', async () => {
  const child = spawn(process.execPath, ['-e', "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});console.log(c.pid);setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const grandchild = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(Number(String(d)))));
  assert.equal(pidAlive(grandchild), true);
  killTrackedPid(child.pid);
  const deadline = Date.now() + 10_000;
  while (pidAlive(grandchild) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(pidAlive(grandchild), false);
});
