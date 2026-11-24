#!/usr/bin/env node
/**
 * P19.3 — manually started end-to-end turn against a REAL daemon from this
 * checkout.
 *
 * Default mode (no flags): boots the daemon on a temporary TIMON_HOME and a
 * free loopback port, installs a local fake CLI provider (witness-cli pattern:
 * a renamed Node binary that prints one recorded turn), creates an agent,
 * sends one message through the public HTTP API, waits for the turn to end,
 * and checks the persisted transcript, its answer, the mission status, and that
 * the provider and the daemon processes are gone (with a real provider, only the
 * daemon: the pid of its CLI is not known). Needs no login and no network.
 *
 * Real provider mode: `--provider <id> --yes-real-turn` together. Both flags
 * are required. Codex is always refused. The turn is short; when the mission
 * reports a cost it is printed. Never reads or prints tokens, cookies or auth
 * files. Do not run this mode from an agent.
 *
 * Safety: never touches a default home, port 3000, or a daemon already on the
 * machine. Sets TIMON_RESOURCE_GUARD_ENABLED=0 (see scripts/smoke-routes.sh:
 * without it, boot can stop mission scopes on the host). Telemetry, update and
 * notice checks are off by environment. A hard timeout always cleans up only
 * the pids this script started (never by name, never pid 0, never a process
 * group). The temporary home is removed unless `--keep`. On failure the daemon
 * log tail is printed with secrets redacted.
 *
 * Exit codes: 0 pass, 1 check failed, 2 usage, 3 could not start.
 * `--json` prints a machine-readable summary on stdout.
 *
 * Usage:
 *   node scripts/e2e-turn.mjs
 *   node scripts/e2e-turn.mjs --keep --json
 *   node scripts/e2e-turn.mjs --provider claude --yes-real-turn
 *   node scripts/e2e-turn.mjs --help
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT = Object.freeze({ pass: 0, fail: 1, usage: 2, start: 3 });

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORCHESTRATOR = join(ROOT, 'orchestrator');
const FAKE_PROVIDER_ID = 'e2e-fake';
const FAKE_DIALECT_ID = 'e2e-fake';
const AGENT_NAME = 'e2e-turn';
// Must not contain the answer: an echo of the prompt is not an answer.
const DEFAULT_MESSAGE = 'Say the agreed word.';
const FAKE_ANSWER = 'e2e-ok';
const REAL_MESSAGE = 'Reply with one short word only.';
const HARD_TIMEOUT_MS = 180_000;
const START_TIMEOUT_MS = 90_000;
const TURN_TIMEOUT_MS = 120_000;
const LOG_TAIL_CHARS = 8_000;

export function helpText() {
  return `e2e-turn — one real daemon turn from this checkout (P19.3)

Usage:
  node scripts/e2e-turn.mjs [--keep] [--json]
  node scripts/e2e-turn.mjs --provider <id> --yes-real-turn [--keep] [--json]
  node scripts/e2e-turn.mjs --help

Default: local fake CLI provider (no login, no network).
--provider <id> --yes-real-turn: one short turn with a signed-in provider.
  Both flags required together. Codex is always refused.
--keep   leave the temporary TIMON_HOME on disk
--json   print a machine-readable summary on stdout

Never touches a default home, port 3000, or another daemon. Cleans up only
its own tracked pids. Exit: 0 pass, 1 check failed, 2 usage, 3 could not start.
`;
}

/**
 * @param {string[]} argv
 * @returns {{ ok: true, value: { help: boolean, provider: string | null, yesRealTurn: boolean, keep: boolean, json: boolean } } | { ok: false, exit: number, message: string }}
 */
export function parseArgs(argv) {
  let help = false;
  let provider = null;
  let yesRealTurn = false;
  let keep = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { help = true; continue; }
    if (arg === '--keep') { keep = true; continue; }
    if (arg === '--json') { json = true; continue; }
    if (arg === '--yes-real-turn') { yesRealTurn = true; continue; }
    if (arg === '--provider') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        return { ok: false, exit: EXIT.usage, message: '--provider needs an id' };
      }
      provider = next;
      continue;
    }
    return { ok: false, exit: EXIT.usage, message: `unknown argument: ${arg}` };
  }
  if (help) return { ok: true, value: { help: true, provider: null, yesRealTurn: false, keep, json } };
  if (provider && !yesRealTurn) {
    return { ok: false, exit: EXIT.usage, message: '--provider requires --yes-real-turn' };
  }
  if (yesRealTurn && !provider) {
    return { ok: false, exit: EXIT.usage, message: '--yes-real-turn requires --provider <id>' };
  }
  if (provider && /codex/i.test(provider)) {
    return { ok: false, exit: EXIT.usage, message: 'codex is refused by this script; pick another provider or use the default fake CLI' };
  }
  return { ok: true, value: { help: false, provider, yesRealTurn, keep, json } };
}

/** @param {unknown} text @param {string[]} secrets */
export function redactSecrets(text, secrets = []) {
  if (text == null) return '';
  let out = String(text);
  const extras = [
    /Authorization:\s*Bearer\s+\S+/gi,
    /Bearer\s+[A-Za-z0-9._\-+=/]{8,}/g,
    /TIMON_API_TOKEN=\S+/g,
    /daemon-token=\S+/g,
    /cookie:\s*[^\n]+/gi,
  ];
  for (const re of extras) out = out.replace(re, '***');
  const sorted = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 6))]
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (!secret) continue;
    out = out.split(secret).join('***');
  }
  return out;
}

export function isTrackedPid(pid) {
  return Number.isInteger(pid) && pid > 0;
}

/** Every pid below `root` in a `pid ppid` table, children before grandchildren. */
export function descendantsIn(table, root) {
  const rows = table.split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([p, pp]) => isTrackedPid(p) && isTrackedPid(pp));
  const found = [];
  const queue = [root];
  while (queue.length) {
    const parent = queue.shift();
    for (const [pid, ppid] of rows) {
      if (ppid === parent && pid !== root && !found.includes(pid)) { found.push(pid); queue.push(pid); }
    }
  }
  return found;
}

function descendantPids(root) {
  const res = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
  return res.status === 0 ? descendantsIn(res.stdout, root) : [];
}

/**
 * Kill only a positive tracked pid and what it started. Never pid 0, never a negative (process
 * group) id, never by process name.
 * @param {unknown} pid
 * @returns {boolean} true when a kill was attempted on a safe pid
 */
export function killTrackedPid(pid) {
  if (!isTrackedPid(pid)) return false;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return true;
  }
  // The daemon's own children first: killing it alone would leave a provider CLI running.
  for (const id of [...descendantPids(pid), pid]) {
    try { process.kill(id, 'SIGKILL'); } catch { /* already gone */ }
  }
  return true;
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('could not bind a free port'));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else if (port === 3000) freePort().then(resolvePort, reject);
        else resolvePort(port);
      });
    });
  });
}

export function createRunHome() {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-e2e-turn-')));
}

/**
 * @param {{ home: string, port: number, pathPrefix?: string }} opts
 * @returns {NodeJS.ProcessEnv}
 */
export function daemonEnv(opts) {
  const env = { ...process.env };
  // Nothing of the machine's own Timon is inherited.
  for (const key of Object.keys(env)) {
    if (/^(TIMON_|PORT$|HOST$|NODE_OPTIONS$)/i.test(key)) delete env[key];
  }
  env.TIMON_HOME = opts.home;
  env.PORT = String(opts.port);
  env.TIMON_RESOURCE_GUARD_ENABLED = '0';
  env.TIMON_TELEMETRY = '0';
  env.TIMON_UPDATES_CHECK = '0';
  env.TIMON_NOTICES_CHECK = '0';
  env.TIMON_CLI_UPDATE_CHECK = '0';
  env.TIMON_APP_ENABLED = '0';
  env.NODE_ENV = env.NODE_ENV || 'production';
  if (opts.pathPrefix) {
    env.PATH = `${opts.pathPrefix}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`;
  }
  return env;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Witness-cli pattern: renamed Node (Windows copy / POSIX wrapper), never a link named node. */
export function installFakeCli(dir, name = 'e2e-fake-cli') {
  mkdirSync(dir, { recursive: true });
  let path;
  if (process.platform === 'win32') {
    path = join(dir, `${name}.exe`);
    if (!existsSync(path)) copyFileSync(process.execPath, path);
  } else {
    path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(path, 0o755);
  }
  return path;
}

/**
 * Write an unsigned provider plugin that drives a local fake CLI through one
 * recorded turn (system init, assistant text, result success). The CLI is
 * installed inside the plugin package so binary resolution accepts it
 * (`TIMON_HOME` only allows executables under `plugins/` and `providers/`).
 * @param {string} home
 * @returns {{ pkgDir: string, cliPath: string }}
 */
export function installFakeProviderPlugin(home) {
  const pluginsRoot = join(home, 'plugins');
  const pkgName = 'timon-e2e-fake';
  const pkgDir = join(pluginsRoot, 'node_modules', pkgName);
  mkdirSync(pkgDir, { recursive: true });
  // discoverPlugins only sees packages listed in plugins/package.json dependencies.
  writeFileSync(join(pluginsRoot, 'package.json'), JSON.stringify({
    name: 'timon-plugins',
    private: true,
    dependencies: { [pkgName]: '0.0.0' },
  }, null, 2));
  const cliPath = installFakeCli(pkgDir);
  let resolvedCli = cliPath;
  try { resolvedCli = realpathSync.native(cliPath); } catch { /* keep given path */ }
  const cliLiteral = JSON.stringify(resolvedCli);
  // Simple JSON lines; the dialect maps them through ctx.provider.runtime (apiVersion 12).
  const script = [
    `require('fs').writeFileSync(${JSON.stringify(join(home, 'fake-cli.pid'))},String(process.pid));`,
    "console.log(JSON.stringify({type:'init',session:'e2e-fake-session'}));",
    "console.log(JSON.stringify({type:'text',text:'e2e-ok'}));",
    "console.log(JSON.stringify({type:'done'}));",
  ].join('');
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: pkgName,
    version: '0.0.0',
    private: true,
    type: 'module',
    main: 'index.js',
    timon: {
      id: FAKE_PROVIDER_ID,
      apiVersion: 12,
      kind: 'provider',
      label: 'E2E fake CLI',
      description: 'Local fake provider for scripts/e2e-turn.mjs — no login, no network.',
      author: 'Timon',
      permissions: ['backends:register'],
      provider: { binaries: [{ name: 'e2e-fake-cli' }] },
      license: { required: false },
    },
  }, null, 2));
  writeFileSync(join(pkgDir, 'index.js'), `export const name = ${JSON.stringify(FAKE_PROVIDER_ID)};
export function apply(ctx) {
  const cli = ${cliLiteral};
  const script = ${JSON.stringify(script)};
  const { events, jsonLines } = ctx.provider.runtime;
  ctx.backends.registerDialect(${JSON.stringify(FAKE_DIALECT_ID)}, {
    id: ${JSON.stringify(FAKE_DIALECT_ID)},
    defaultCmd: cli,
    persistentProcess: false,
    finishMissionOnExit: false,
    sessionResumable: true,
    sessionStore: 'global',
    permissionModel: 'none',
    rateLimitReporting: 'none',
    hostedConnectors: false,
    async buildSpawn(opts) {
      return { cmd: cli, args: ['-e', script], cwd: opts.cfg.cwd, env: {}, initialStdin: null };
    },
    writeUserInput() {},
    parseLine(line) {
      const row = jsonLines.parseJsonObjectLine(line);
      if (!row) return [];
      if (row.type === 'init') {
        return [events.systemInitEvent({ sessionId: String(row.session ?? ''), backend: ${JSON.stringify(FAKE_PROVIDER_ID)} })];
      }
      if (row.type === 'text') return [events.assistantTextEvent(String(row.text ?? ''))];
      if (row.type === 'done') return [events.resultSuccessEvent()];
      return [];
    },
    extractSessionId: events.extractInitSessionId,
  });
  ctx.backends.registerProfile({
    id: ${JSON.stringify(FAKE_PROVIDER_ID)},
    dialect: ${JSON.stringify(FAKE_DIALECT_ID)},
    label: 'E2E fake CLI',
    vendor: 'Timon',
    custom: true,
    cmd: cli,
    env: {},
    defaultModel: 'e2e',
    models: [{ slug: 'e2e', label: 'e2e' }],
  });
}
`);
  return { pkgDir, cliPath: resolvedCli };
}

export function writeRunConfig(home, cliPath) {
  let allow = cliPath;
  try { allow = realpathSync.native(cliPath); } catch { /* keep given path */ }
  const config = {
    developer: { unsignedPlugins: true },
    plugins: { [FAKE_PROVIDER_ID]: { enabled: true } },
    pluginPolicy: { exec: { allow: [allow] } },
  };
  writeFileSync(join(home, 'timon.config.json'), JSON.stringify(config, null, 2));
}

/** The sources of this checkout, never `dist`: a build may be of another commit. */
export function daemonEntry() {
  const src = join(ORCHESTRATOR, 'src', 'index.ts');
  if (!existsSync(src)) throw new Error(`daemon entry missing under ${ORCHESTRATOR}`);
  return { args: ['--import', 'tsx', src], cwd: ORCHESTRATOR };
}

/** Whether a process with this pid exists. A pid nobody reported counts as alive: fail closed. */
export function pidAlive(pid) {
  if (!isTrackedPid(pid)) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function pidGone(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (pidAlive(pid)) {
    if (Date.now() > deadline) return false;
    await sleep(100);
  }
  return true;
}

/**
 * What the finished turn must show. `expected` is the answer the fake CLI gives;
 * null for a real provider, whose words are its own.
 */
export function judgeTurn({ status, events, expected }) {
  const payload = (e) => {
    try { return typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload ?? {}; } catch { return {}; }
  };
  const results = events.filter((e) => e.type === 'result').map(payload);
  const said = events.filter((e) => e.type === 'assistant').flatMap((e) => {
    const content = payload(e).message?.content;
    return Array.isArray(content) ? content.map((c) => c?.text).filter((s) => typeof s === 'string') : [];
  }).join('\n');
  return [
    { name: 'transcript_has_user', ok: events.some((e) => e.type === 'user') },
    { name: 'transcript_has_answer', ok: expected === null ? said.trim() !== '' : said.trim() === expected },
    { name: 'result_is_success', ok: results.length === 1 && results[0].is_error !== true && results[0].subtype === 'success' },
    {
      name: 'mission_status',
      ok: status?.status === 'completed' || (status?.status === 'running' && status?.turn_complete === true && status?.turn_active === false),
      detail: status?.status,
    },
  ];
}

function readDaemonToken(home) {
  const path = join(home, 'daemon-token');
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8').trim();
}

async function waitForHealth(baseUrl, child, deadlineMs, logPath) {
  const deadline = Date.now() + deadlineMs;
  let exited = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`daemon exited before ready (${exited.code ?? exited.signal})`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch { /* not listening yet */ }
    if (existsSync(join(dirname(logPath), 'daemon-token'))) {
      try {
        const res = await fetch(`${baseUrl}/api/agents`);
        if (res.status === 401 || res.ok) return { ok: true };
      } catch { /* keep waiting */ }
    }
    await sleep(250);
  }
  throw new Error(`daemon did not answer ${baseUrl} within ${deadlineMs} ms`);
}

async function api(baseUrl, token, method, path, body) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}

/**
 * @param {{ provider: string | null, yesRealTurn: boolean, keep: boolean, json: boolean }} opts
 */
export async function runE2eTurn(opts) {
  const startedAt = Date.now();
  const port = await freePort();
  const home = createRunHome();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logPath = join(home, 'orchestrator.log');
  const tracked = { daemonPid: null };
  const secrets = [];
  const keep = opts.keep;
  let logFd = null;
  const summary = {
    ok: false,
    mode: opts.provider ? 'real' : 'fake',
    provider: opts.provider ?? FAKE_PROVIDER_ID,
    home,
    port,
    missionId: null,
    cost_usd: null,
    checks: [],
    error: null,
  };

  const hardTimer = setTimeout(() => {
    cleanup();
    process.stderr.write(`e2e-turn FAIL: hard timeout after ${HARD_TIMEOUT_MS} ms\n`);
    process.exit(EXIT.start);
  }, HARD_TIMEOUT_MS);

  const interrupted = () => {
    cleanup();
    process.exit(EXIT.fail);
  };
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);

  function cleanup() {
    clearTimeout(hardTimer);
    process.removeListener('SIGINT', interrupted);
    process.removeListener('SIGTERM', interrupted);
    if (isTrackedPid(tracked.daemonPid)) killTrackedPid(tracked.daemonPid);
    tracked.daemonPid = null;
    if (logFd !== null) {
      // Its open handle would keep the home from being removed.
      try { closeSync(logFd); } catch { /* already closed */ }
      logFd = null;
    }
    if (!keep) {
      try { rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* reported below */ }
      if (existsSync(home)) process.stderr.write(`e2e-turn: the temporary home was not removed, delete it: ${home}\n`);
    }
  }

  function failStart(message) {
    summary.error = message;
    summary.ok = false;
    const bootToken = readDaemonToken(home);
    if (bootToken) secrets.push(bootToken);
    const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-LOG_TAIL_CHARS) : '';
    const redacted = redactSecrets(tail, secrets);
    if (redacted) process.stderr.write(`--- daemon log tail ---\n${redacted}\n`);
    cleanup();
    return { exit: EXIT.start, summary };
  }

  function failCheck(message, checks) {
    summary.error = message;
    summary.checks = checks;
    summary.ok = false;
    const bootToken = readDaemonToken(home);
    if (bootToken) secrets.push(bootToken);
    const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').slice(-LOG_TAIL_CHARS) : '';
    const redacted = redactSecrets(tail, secrets);
    if (redacted) process.stderr.write(`--- daemon log tail ---\n${redacted}\n`);
    cleanup();
    return { exit: EXIT.fail, summary };
  }

  try {
    const useFake = !opts.provider;
    let backend = opts.provider;
    let pathPrefix;
    if (useFake) {
      // CLI must live under TIMON_HOME/plugins or /providers: binary resolution
      // refuses every other folder under the home (mission-writable.ts).
      const installed = installFakeProviderPlugin(home);
      writeRunConfig(home, installed.cliPath);
      pathPrefix = installed.pkgDir;
      backend = FAKE_PROVIDER_ID;
    } else {
      writeFileSync(join(home, 'timon.config.json'), JSON.stringify({
        developer: { unsignedPlugins: false },
      }, null, 2));
    }

    const entry = daemonEntry();
    const env = daemonEnv({ home, port, pathPrefix });
    logFd = openSync(logPath, 'a');
    const child = spawn(process.execPath, entry.args, {
      cwd: entry.cwd,
      env,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.on('error', () => { /* no pid: refused below */ });
    if (!isTrackedPid(child.pid)) {
      return failStart('daemon spawn returned no pid');
    }
    tracked.daemonPid = child.pid;

    try {
      await waitForHealth(baseUrl, child, START_TIMEOUT_MS, logPath);
    } catch (err) {
      return failStart(err instanceof Error ? err.message : String(err));
    }

    const token = readDaemonToken(home);
    if (!token) return failStart('daemon-token missing after boot');
    secrets.push(token);

    const cwd = join(home, 'workspace');
    mkdirSync(cwd, { recursive: true });
    const created = await api(baseUrl, token, 'POST', '/api/agents', {
      name: AGENT_NAME,
      system_prompt: 'You are the e2e-turn witness. Answer briefly.',
      config: {
        backend,
        cwd,
        model: useFake ? 'e2e' : undefined,
        skills: [],
        mcp_servers: [],
        memory_scope: 'NONE',
        permission_mode: 'acceptEdits',
      },
    });
    if (created.status !== 200 && created.status !== 201) {
      return failStart(`create agent failed HTTP ${created.status}: ${redactSecrets(created.text, secrets)}`);
    }

    const message = useFake ? DEFAULT_MESSAGE : REAL_MESSAGE;
    const spawned = await api(baseUrl, token, 'POST', '/api/missions', {
      agent_name: AGENT_NAME,
      mission: message,
    });
    // Never sent a second time: it may have started a paid turn all the same.
    if (spawned.status !== 200 && spawned.status !== 201) {
      return failStart(`spawn failed HTTP ${spawned.status}: ${redactSecrets(spawned.text, secrets)}`);
    }
    summary.missionId = spawned.json?.mission_id ?? spawned.json?.id ?? null;
    if (!summary.missionId) {
      return failStart(`spawn returned no mission id: ${redactSecrets(JSON.stringify(spawned.json), secrets)}`);
    }

    const turnDeadline = Date.now() + TURN_TIMEOUT_MS;
    let statusBody = null;
    let ended = false;
    while (Date.now() < turnDeadline) {
      const st = await api(baseUrl, token, 'GET', `/api/missions/${summary.missionId}?view=status`);
      if (st.status === 200) {
        statusBody = st.json;
        const done = statusBody?.status === 'completed'
          || statusBody?.status === 'failed'
          || statusBody?.status === 'terminated'
          || (statusBody?.turn_complete === true && statusBody?.turn_active === false);
        if (done) { ended = true; break; }
      }
      await sleep(300);
    }
    if (!statusBody || !ended) {
      return failCheck('the turn did not end in time', []);
    }

    const full = await api(baseUrl, token, 'GET', `/api/missions/${summary.missionId}?view=raw`);
    const events = Array.isArray(full.json?.events) ? full.json.events : [];
    const checks = judgeTurn({ status: statusBody, events, expected: useFake ? FAKE_ANSWER : null });

    if (typeof statusBody.total_cost_usd === 'number') {
      summary.cost_usd = statusBody.total_cost_usd;
    } else if (typeof full.json?.total_cost_usd === 'number') {
      summary.cost_usd = full.json.total_cost_usd;
    }

    if (useFake) {
      const pidFile = join(home, 'fake-cli.pid');
      const cliPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : null;
      checks.push({ name: 'provider_process_gone', ok: await pidGone(cliPid), detail: cliPid });
    }
    killTrackedPid(tracked.daemonPid);
    checks.push({ name: 'daemon_gone', ok: await pidGone(tracked.daemonPid), detail: tracked.daemonPid });

    summary.checks = checks;
    summary.ok = checks.every((c) => c.ok);
    summary.elapsed_ms = Date.now() - startedAt;

    if (!summary.ok) {
      return failCheck('one or more checks failed', checks);
    }

    cleanup();
    if (!keep && existsSync(home)) {
      summary.ok = false;
      summary.error = `the temporary home was not removed: ${home}`;
      return { exit: EXIT.fail, summary };
    }
    return { exit: EXIT.pass, summary };
  } catch (err) {
    return failStart(err instanceof Error ? err.message : String(err));
  }
}

async function main(argv) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.message}\n\n${helpText()}`);
    process.exitCode = parsed.exit;
    return;
  }
  if (parsed.value.help) {
    process.stdout.write(helpText());
    process.exitCode = EXIT.pass;
    return;
  }

  const result = await runE2eTurn(parsed.value);
  if (parsed.value.json) {
    process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
  } else {
    const s = result.summary;
    if (result.exit === EXIT.pass) {
      process.stdout.write(`e2e-turn PASS mode=${s.mode} provider=${s.provider} mission=${s.missionId} port=${s.port}\n`);
      if (s.cost_usd != null) process.stdout.write(`cost_usd=${s.cost_usd}\n`);
      if (parsed.value.keep) process.stdout.write(`kept TIMON_HOME=${s.home}\n`);
    } else {
      process.stderr.write(`e2e-turn FAIL (${result.exit}): ${s.error ?? 'unknown'}\n`);
      if (s.checks?.length) {
        for (const c of s.checks) process.stderr.write(`  ${c.ok ? 'ok' : 'FAIL'} ${c.name}${c.detail ? ` ${JSON.stringify(c.detail)}` : ''}\n`);
      }
      if (parsed.value.keep) process.stderr.write(`kept TIMON_HOME=${s.home}\n`);
    }
  }
  process.exitCode = result.exit;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
    process.exitCode = EXIT.start;
  });
}
