/**
 * The assistant of the web terminal: the status never carries the path, the
 * client cannot choose the program, only a person opens it, and one owner has
 * one of them.
 */
import { createTestAccount } from '../../../tests/helpers/accounts.js';
import '../../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

await import('../../../tests/helpers/paid-license.js');
for (const key of ['TIMON_TERMINAL_WEB_ENABLED', 'TIMON_TERMINAL_ASSISTANT_SCRIPT', 'TIMON_TERMINAL_ASSISTANT_NAME', 'TIMON_TERMINAL_ASSISTANT_AUTO_OPEN']) delete process.env[key];

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes } = await import('./routes.js');
const { assistantCommand, assistantNoticePath, readAssistantNotice, ASSISTANT_SCOPE } = await import('./assistant.js');
const { TerminalSessions } = await import('../../terminal-host/sessions.js');
const { localStore } = await import('./store.js');
const { dbApi } = await import('../../db.js');
const { hashSessionToken } = await import('../../users/session.js');
const { issueMissionApiToken } = await import('../../users/api-tokens.js');
const { invalidateSettingsCache } = await import('../../settings.js');

const spawned: Array<{ shell: string; args: string[]; cwd: string }> = [];
const exits: Array<() => void> = [];
const inProcess = new TerminalSessions({
  idleMs: () => 60_000,
  spawn: (opts) => {
    spawned.push({ shell: opts.shell, args: opts.args, cwd: opts.cwd });
    return {
      pid: 1,
      onData: () => {},
      onExit: (l) => { exits.push(() => l({ exitCode: 0 })); },
      write: () => {},
      resize: () => {},
      kill: () => {},
    };
  },
});

const admin = createTestAccount(dbApi, { email: 'assistant@example.com', name: 'Admin', passwordHash: 'x', isSuperadmin: true });
dbApi.createSession({ tokenHash: hashSessionToken('assistant-session'), userId: admin.id, expiresAt: Date.now() + 3_600_000 });
const cookie = { cookie: 'timon_session=assistant-session' };

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'assistant-daemon', required: true }));
app.use(express.json());
registerRoutes(app, localStore(inProcess));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
test.after(() => { inProcess.disposeAll(); server.closeAllConnections(); server.close(); });
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const folder = mkdtempSync(join(tmpdir(), 'assistant-'));
const script = join(folder, 'attach-to-assistant.ps1');
writeFileSync(script, '');

/** The environment wins over the settings table, so it is the shortest way to configure. */
function configure(path: string | undefined): void {
  if (path === undefined) delete process.env.TIMON_TERMINAL_ASSISTANT_SCRIPT;
  else process.env.TIMON_TERMINAL_ASSISTANT_SCRIPT = path;
  invalidateSettingsCache();
}

const open = (body: object, headers: Record<string, string> = cookie) => fetch(`${origin}/api/terminal/web/sessions`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const status = async () => (await fetch(`${origin}/api/terminal/web`, { headers: cookie })).text();
function closeAll(): void {
  for (const s of inProcess.list(admin.id)) inProcess.kill(admin.id, s.id);
  spawned.length = 0;
}

test.describe('terminal assistant', { concurrency: false }, () => {
  test('anonymous, daemon and mission tokens are refused', async () => {
    configure(script);
    assert.equal((await open({ assistant: true }, {})).status, 401);
    assert.equal((await open({ assistant: true }, { authorization: 'Bearer assistant-daemon' })).status, 403);
    dbApi.createMission('mission-assistant-0001', 'witness', 'try to open the assistant', undefined, admin.id);
    const mission = issueMissionApiToken('mission-assistant-0001');
    assert.equal((await open({ assistant: true }, { authorization: `Bearer ${mission}` })).status, 403);
    assert.equal(spawned.length, 0);
  });

  test('the status names the assistant, never its path', async () => {
    configure(undefined);
    assert.equal(JSON.parse(await status()).assistant, null);
    configure(script);
    const text = await status();
    assert.deepEqual(JSON.parse(text).assistant, { name: 'Assistant', autoOpen: true, notice: null });
    assert.ok(!text.includes('attach-to-assistant'));
  });

  test('the client cannot name a program, a folder or a scope', async () => {
    configure(script);
    for (const extra of [{ path: script }, { args: ['x'] }, { cwd: folder }, { scope: { kind: 'project', slug: 'a' } }]) {
      assert.equal((await open({ assistant: true, ...extra })).status, 400, JSON.stringify(extra));
    }
    assert.equal((await open({ assistant: false })).status, 400);
    assert.equal((await open({ scope: { kind: ASSISTANT_SCOPE } })).status, 400);
    assert.equal(spawned.length, 0);
  });

  test('unset, relative and missing programs are typed errors without the path', async () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'terminal_assistant_unset'],
      ['attach-to-assistant.ps1', 'terminal_assistant_relative'],
      [join(folder, 'gone.ps1'), 'terminal_assistant_missing'],
      [folder, 'terminal_assistant_missing'],
    ];
    for (const [value, code] of cases) {
      configure(value);
      const res = await open({ assistant: true });
      assert.equal(res.status, 409);
      const text = await res.text();
      assert.equal(JSON.parse(text).code, code);
      assert.ok(!text.includes('.ps1') && !text.includes(folder));
    }
    assert.equal(spawned.length, 0);
  });

  test('one live assistant per owner, two requests at once included; an ended one starts again', async () => {
    configure(script);
    closeAll();
    const both = await Promise.all([open({ assistant: true, cols: 90, rows: 20 }), open({ assistant: true })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);
    const ids = await Promise.all(both.map(async (r) => (await r.json() as { session: { id: string } }).session.id));
    assert.equal(ids[0], ids[1]);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]!.cwd, homedir());
    assert.equal(spawned[0]!.args.at(-1), process.platform === 'win32' ? script : undefined);
    assert.equal(inProcess.list(admin.id)[0]!.scope, ASSISTANT_SCOPE);
    assert.equal((await open({ assistant: true })).status, 200);
    exits.at(-1)!();
    const again = await open({ assistant: true });
    assert.equal(again.status, 201);
    assert.notEqual((await again.json() as { session: { id: string } }).session.id, ids[0]);
    closeAll();
  });

  test('the notice file: valid, with a byte order mark, missing, broken, too large, unclean', () => {
    const file = assistantNoticePath(script);
    assert.equal(file, join(folder, 'attach-to-assistant.notice.json'));
    assert.equal(assistantNoticePath(join(folder, 'program')), join(folder, 'program.notice.json'));
    const read = (content: string) => { writeFileSync(file, content); return readAssistantNotice(script); };
    rmSync(file, { force: true });
    assert.equal(readAssistantNotice(script), null);
    assert.deepEqual(read('\uFEFF{"id":"1","text":"hello"}'), { id: '1', text: 'hello' });
    for (const broken of ['{', '[]', 'null', '{"id":1,"text":"x"}', '{"id":"1"}', '{"id":"","text":"x"}', JSON.stringify({ id: '1', text: 'x'.repeat(5000) })]) {
      assert.equal(read(broken), null, broken.slice(0, 40));
    }
    assert.deepEqual(read(JSON.stringify({ id: '2', text: 'a\u0000\u001b\n\u202eb <b>' })), { id: '2', text: 'a b <b>' });
    assert.equal(read(JSON.stringify({ id: '3', text: 'y'.repeat(300) }))!.text.length, 200);
    assert.equal(readAssistantNotice('attach-to-assistant.ps1'), null);
    rmSync(file);
    mkdirSync(file);
    assert.equal(readAssistantNotice(script), null);
    rmSync(file, { recursive: true });
  });

  test('the polled route: people only, the notice but no path', async () => {
    configure(script);
    writeFileSync(assistantNoticePath(script), '{"id":"n1","text":"look"}');
    const poll = (headers: Record<string, string>) => fetch(`${origin}/api/terminal/web/assistant`, { headers });
    assert.equal((await poll({})).status, 401);
    assert.equal((await poll({ authorization: 'Bearer assistant-daemon' })).status, 403);
    const mission = issueMissionApiToken('mission-assistant-0001');
    assert.equal((await poll({ authorization: `Bearer ${mission}` })).status, 403);
    const text = await (await poll(cookie)).text();
    assert.deepEqual(JSON.parse(text), { assistant: { name: 'Assistant', autoOpen: true, notice: { id: 'n1', text: 'look' } } });
    assert.ok(!text.includes('attach-to-assistant'));
    assert.deepEqual(JSON.parse(await status()).assistant.notice, { id: 'n1', text: 'look' });
    configure(undefined);
    assert.deepEqual(await (await poll(cookie)).json(), { assistant: null });
    rmSync(assistantNoticePath(script));
  });

  test('Windows runs a .ps1 through PowerShell and a batch file through cmd; elsewhere the file runs itself', () => {
    const flags = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'];
    assert.deepEqual(assistantCommand('C:\\a b\\x.ps1', 'win32', () => 'C:\\pwsh.exe'), { shell: 'C:\\pwsh.exe', args: [...flags, 'C:\\a b\\x.ps1'] });
    assert.deepEqual(assistantCommand('C:\\x.PS1', 'win32', () => null), { shell: 'powershell.exe', args: [...flags, 'C:\\x.PS1'] });
    assert.deepEqual(assistantCommand('C:\\a b\\x.cmd', 'win32', () => null, 'C:\\cmd.exe'), { shell: 'C:\\cmd.exe', args: ['/d', '/c', 'call', 'C:\\a b\\x.cmd'] });
    assert.deepEqual(assistantCommand('C:\\x.exe', 'win32', () => null), { shell: 'C:\\x.exe', args: [] });
    assert.deepEqual(assistantCommand('/opt/x.ps1', 'linux', () => null), { shell: '/opt/x.ps1', args: [] });
  });
});
