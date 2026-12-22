/**
 * The General deletes only after a person's click, into the trash (pattern of
 * `general-integrate.test.ts`). The trash is injected here: the real Recycle Bin has its own
 * test (`host/recycle-bin.win.test.ts`). Each test names the wrong variant it catches.
 *
 * `npm test -- src/general-path-delete.test.ts`
 */
import './test-home.js';
import '../tests/helpers/all-backends.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-path-delete-test-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });

const { dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { listPending, resolvePermission, PERSON_ONLY_TOOLS, replaysLateAnswer } = await import('./permissions.js');
const { approvalMotif } = await import('./approval-rules.js');
const { personOnlyReason } = await import('./general/person-only.js');
const { generalRouteAllowed } = await import('./general/guard.js');
const {
  PATH_DELETE_TOOL, PATH_DELETE_WAKE_WORD, requestPathDelete, setPathDeleteDepsForTest, answerMessage, buildProtectionContext,
} = await import('./general-path-delete.js');
const { registerPathDeleteRoutes } = await import('./plugins-bundled/general/path-delete-routes.js');
const { driveOf, resetTrashGuardForTest } = await import('./trash-guard.js');

// A loss stops its drive until the daemon restarts: no test inherits the stop of another.
beforeEach(() => resetTrashGuardForTest());

const GENERAL = 'Jarvis';
upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);

const ctx = () => ({
  platform: process.platform, env: {}, home: join(ROOT, 'users', 'pat'), timonHome: join(ROOT, 'home'), installDirs: [], projectRoots: [], workDirs: [], configured: [],
});

type Calls = { preflight: number; trash: string[][] };
/**
 * A trash that really removes, like the OS would; `lie` reports success and leaves the path;
 * `lose` removes the path and says the Recycle Bin holds no record of it.
 */
function fakeTrash(calls: Calls, mode: 'ok' | 'lie' | 'fail' | 'lose' = 'ok'): void {
  setPathDeleteDepsForTest({
    context: ctx,
    preflight: async (items) => { calls.preflight++; return items.map((i) => ({ path: i.path, ok: true })); },
    trash: async (items) => {
      calls.trash.push(items.map((i) => i.path));
      return items.map((i) => {
        if (mode === 'fail') return { path: i.path, ok: false, error: 'the Recycle Bin said no' };
        if (mode === 'lose') {
          rmSync(i.path, { recursive: true, force: true });
          return { path: i.path, ok: false, lost: true as const, error: 'the path is gone but the Recycle Bin holds no record of it: it may have been deleted for good' };
        }
        if (mode === 'ok') rmSync(i.path, { recursive: true, force: true });
        return { path: i.path, ok: true };
      });
    },
  });
}

function makeDir(name: string, files = 2): string {
  const dir = join(ROOT, `${name}-${randomUUID().slice(0, 6)}`);
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < files; i++) writeFileSync(join(dir, `f${i}.txt`), `file ${i}`);
  return dir;
}

function general(): { agent: string; missionId: string } {
  const id = randomUUID();
  dbApi.createMission(id, GENERAL, 'the General');
  return { agent: GENERAL, missionId: id };
}

async function answerOf(missionId: string): Promise<string> {
  for (let i = 0; i < 60; i++) {
    const found = dbApi.listMessagesForMission(missionId).map((m) => String(m.payload)).find((p) => p.includes(PATH_DELETE_WAKE_WORD));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  return '';
}

const cardOf = (missionId: string) => listPending(missionId).find((p) => p.tool_name === PATH_DELETE_TOOL);

test('the card is the person\'s alone: person-only, no remembered rule, no replay (Wrong: a rule or the daemon token answers a delete)', () => {
  assert.ok(PERSON_ONLY_TOOLS.has(PATH_DELETE_TOOL));
  assert.notEqual(personOnlyReason(PATH_DELETE_TOOL, { items: [] }), null);
  assert.equal(approvalMotif(PATH_DELETE_TOOL, { items: [] }), null);
  assert.equal(replaysLateAnswer(PATH_DELETE_TOOL), false);
  assert.equal(generalRouteAllowed('POST', '/api/general/path-delete'), true);
  assert.equal(generalRouteAllowed('POST', '/api/general/path-deletes'), false);
});

test('a yes moves exactly the shown paths to the trash, checks they are gone and wakes the General (Wrong: nothing is checked or told)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls);
  const g = general();
  const a = makeDir('a');
  const b = makeDir('b');
  const outside = makeDir('outside');
  const r = await requestPathDelete(g, [a, b], 'old copies');
  assert.equal(r.status, 'waiting_for_person');
  const card = cardOf(g.missionId)!;
  const input = card.input as { items: { path: string; files: number }[]; trash: boolean };
  assert.equal(input.trash, true);
  assert.deepEqual(input.items.map((i) => i.path).sort(), [a, b].sort());
  assert.equal(input.items[0]!.files, 2);
  assert.ok(existsSync(a), 'nothing is deleted before the click');
  assert.ok(resolvePermission(card.id, { behavior: 'allow' }, 'user'));
  const message = await answerOf(g.missionId);
  assert.match(message, /moved to the Recycle Bin \(checked: gone\)/);
  assert.equal(existsSync(a) || existsSync(b), false);
  assert.ok(existsSync(outside), 'a path nobody named is untouched');
  assert.deepEqual(calls.trash.flat().sort(), [a, b].sort());
  assert.ok(dbApi.listAuditLog(50).some((e) => e.action === 'path_delete.trashed' && e.target === a), 'the deletion is on the audit log');
});

test('a second call with the same paths opens no second card, in any order (Wrong: a card per call)', async () => {
  fakeTrash({ preflight: 0, trash: [] });
  const g = general();
  const a = makeDir('a');
  const b = makeDir('b');
  const first = await requestPathDelete(g, [a, b], '');
  const second = await requestPathDelete(g, [b, a], '');
  assert.equal(first.status, 'waiting_for_person');
  assert.equal(second.status, 'waiting_for_person');
  if (second.status === 'waiting_for_person') assert.equal(second.reused, true);
  assert.equal(listPending(g.missionId).filter((p) => p.tool_name === PATH_DELETE_TOOL).length, 1);
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'deny', message: 'cleanup' }, 'user');
  await answerOf(g.missionId);
});

test('declining deletes nothing and tells the General (Wrong: a no still deletes)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls);
  const g = general();
  const a = makeDir('a');
  await requestPathDelete(g, [a], '');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'deny', message: 'keep it' }, 'user');
  const message = await answerOf(g.missionId);
  assert.match(message, /declined/);
  assert.match(message, /keep it/);
  assert.ok(existsSync(a));
  assert.equal(calls.trash.length, 0);
});

test('content that appeared after the card is not deleted: a new card opens (Wrong: the yes covers contents nobody saw)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls);
  const g = general();
  const a = makeDir('a', 0); // empty when asked
  await requestPathDelete(g, [a], '');
  assert.equal((cardOf(g.missionId)!.input as { items: { empty: boolean }[] }).items[0]!.empty, true);
  writeFileSync(join(a, 'new.txt'), 'surprise');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  const message = await answerOf(g.missionId);
  assert.match(message, /NOT deleted, it changed since the card/);
  assert.match(message, /was empty/);
  assert.ok(existsSync(a));
  assert.equal(calls.trash.length, 0);
  const again = cardOf(g.missionId)!;
  assert.ok(again, 'a new card is open');
  assert.equal((again.input as { items: { empty: boolean }[] }).items[0]!.empty, false);
  resolvePermission(again.id, { behavior: 'deny', message: 'no' }, 'user');
});

test('a folder replaced after the card (another identity) is not deleted (Wrong: same name, other folder)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls);
  const g = general();
  const a = makeDir('a');
  await requestPathDelete(g, [a], '');
  rmSync(a, { recursive: true });
  mkdirSync(a);
  writeFileSync(join(a, 'f0.txt'), 'file 0');
  writeFileSync(join(a, 'f1.txt'), 'file 1');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  const message = await answerOf(g.missionId);
  assert.match(message, /not the same/);
  assert.ok(existsSync(a));
  assert.equal(calls.trash.length, 0);
  const again = cardOf(g.missionId);
  if (again) resolvePermission(again.id, { behavior: 'deny', message: 'no' }, 'user');
});

test('a trash that reports success but leaves the path is never reported as done (Wrong: the tool\'s word is taken)', async () => {
  fakeTrash({ preflight: 0, trash: [] }, 'lie');
  const g = general();
  const a = makeDir('a');
  await requestPathDelete(g, [a], '');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  const message = await answerOf(g.missionId);
  assert.match(message, /still there/);
  assert.doesNotMatch(message, /moved to the Recycle Bin \(checked/);
});

test('a path that vanished without a record is told as lost, the person is alerted with the path, and nothing claims it can be restored (Wrong: "NOT deleted" next to "nothing was deleted for good")', async () => {
  fakeTrash({ preflight: 0, trash: [] }, 'lose');
  const g = general();
  const a = makeDir('a');
  await requestPathDelete(g, [a], '');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  const message = await answerOf(g.missionId);
  assert.match(message, /GONE WITHOUT A RECORD IN THE RECYCLE BIN/);
  assert.match(message, /may have been deleted for good/);
  assert.doesNotMatch(message, /Nothing was deleted for good/);
  assert.doesNotMatch(message, /NOT deleted/);
  assert.match(message, /Tell the person now/);
  const alert = dbApi.listNotifications({ limit: 200 }).find((n) => n.source === 'trash' && (n.body ?? '').includes(a));
  assert.ok(alert, 'the person is told, not only the General');
  assert.equal(alert.urgent, 1);
  assert.ok(dbApi.listAuditLog(200).some((e) => e.action === 'path_delete.lost' && e.target === a));
  assert.ok(dbApi.listAuditLog(200).some((e) => e.action === 'trash.lost' && e.target === a));
});

test('after a loss, the next request on that drive is refused before a card and nothing reaches the trash (Wrong: the person is asked again and the next folder follows)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls, 'lose');
  const g = general();
  const a = makeDir('a');
  const b = makeDir('b');
  await requestPathDelete(g, [a], '');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  await answerOf(g.missionId);
  const asked = calls.preflight;
  const again = await requestPathDelete(g, [b], 'the next one');
  assert.equal(again.status, 'refused');
  if (again.status === 'refused') {
    assert.match(again.refused[0]!.reason, /moves nothing more on that drive until it is restarted/);
    assert.ok(again.refused[0]!.reason.includes(driveOf(b)));
  }
  assert.equal(calls.preflight, asked, 'the trash is not even asked');
  assert.equal(cardOf(g.missionId), undefined, 'no card');
  assert.deepEqual(calls.trash, [[a]]);
  assert.ok(existsSync(b));
});

test('a failed move is told with its reason, and nothing is claimed (Wrong: failure reported as success)', async () => {
  fakeTrash({ preflight: 0, trash: [] }, 'fail');
  const g = general();
  const a = makeDir('a');
  await requestPathDelete(g, [a], '');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  const message = await answerOf(g.missionId);
  assert.match(message, /the Recycle Bin said no/);
  assert.ok(existsSync(a));
});

test('a refused path means no card at all, with the reason per path (Wrong: a card for a protected folder)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls);
  const g = general();
  const a = makeDir('a');
  const repo = makeDir('repo');
  mkdirSync(join(repo, '.git'));
  const r = await requestPathDelete(g, [a, repo, join(ROOT, 'home'), 'relative/x', join(ROOT, 'missing')], '');
  assert.equal(r.status, 'refused');
  if (r.status === 'refused') {
    assert.equal(r.refused.length, 4);
    assert.ok(r.refused.every((x) => x.reason.length > 5));
    assert.ok(!r.refused.some((x) => x.path === a));
  }
  assert.equal(cardOf(g.missionId), undefined);
  assert.equal(calls.preflight, 0, 'the trash is not even asked');
});

test('a trash that cannot take it refuses before the card (Wrong: the shell deletes what the bin cannot hold)', async () => {
  setPathDeleteDepsForTest({ context: ctx, preflight: async (items) => items.map((i) => ({ path: i.path, ok: false, error: 'too big for the Recycle Bin' })) });
  const g = general();
  const r = await requestPathDelete(g, [makeDir('a')], '');
  assert.equal(r.status, 'refused');
  assert.equal(cardOf(g.missionId), undefined);
});

test('names with spaces, umlauts, an apostrophe and a dollar sign go through whole (Wrong: quoting mangles the path)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls);
  const g = general();
  const odd = join(ROOT, `Ünï cöde's $HOME ${randomUUID().slice(0, 4)}`); // french-ok: umlauts in a path are the case under test
  mkdirSync(odd);
  writeFileSync(join(odd, "it's.txt"), 'x');
  await requestPathDelete(g, [odd], '');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  await answerOf(g.missionId);
  assert.deepEqual(calls.trash[0], [odd]);
  assert.equal(existsSync(odd), false);
});

test('answerMessage names each path and what became of it', () => {
  const m = answerMessage({ behavior: 'allow', updatedInput: {} }, [
    { path: 'D:\\a', outcome: 'trashed' }, { path: 'D:\\b', outcome: 'failed', detail: 'locked' },
  ]);
  assert.match(m.title, /1 of 2/);
  assert.match(m.body, /D:\\a: moved/);
  assert.match(m.body, /D:\\b: NOT deleted: locked/);
});

test('the protection context holds Timon\'s home and a registered project\'s folder (Wrong: the real rules ignore the daemon\'s own state)', () => {
  const proj = join(ROOT, 'registered');
  mkdirSync(proj);
  dbApi.upsertProject('registered-proj', { cwd: proj });
  const c = buildProtectionContext();
  assert.ok(c.projectRoots.includes(proj));
  assert.equal(c.timonHome, process.env.TIMON_HOME);
});

/** `X-Test-Mission` stands for that mission's token; `X-Test-Anonymous` for no auth at all. */
async function withApi<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.header('X-Test-Anonymous')) { next(); return; }
    const mission = req.header('X-Test-Mission');
    req.auth = mission
      ? { kind: 'api-token', user: null, actorId: 'u-owner', isSuperadmin: true, missionId: mission, permissions: ['kanban:write'] } as unknown as typeof req.auth
      : { kind: 'daemon-token', user: null, isSuperadmin: true };
    next();
  });
  registerPathDeleteRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try { return await fn(`http://127.0.0.1:${port}`); } finally { server.close(); }
}

test('route: anonymous 401, the daemon token 403, a worker 403, only the General opens a card (Wrong: anyone with a token deletes)', async () => {
  fakeTrash({ preflight: 0, trash: [] });
  const g = general();
  const workerMission = randomUUID();
  dbApi.createMission(workerMission, 'p.coder', 'a worker');
  const a = makeDir('a');
  const body = JSON.stringify({ paths: [a], reason: 'x' });
  await withApi(async (base) => {
    const call = (headers: Record<string, string>, payload = body) => fetch(`${base}/api/general/path-delete`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload,
    });
    assert.equal((await call({ 'X-Test-Anonymous': '1' })).status, 401);
    assert.equal((await call({})).status, 403, 'the daemon token');
    assert.equal((await call({ 'X-Test-Mission': workerMission })).status, 403, 'a worker mission');
    assert.equal(cardOf(workerMission), undefined);
    assert.equal((await call({ 'X-Test-Mission': g.missionId }, '{"paths":[]}')).status, 400);
    assert.equal((await call({ 'X-Test-Mission': g.missionId }, JSON.stringify({ paths: [a], force: true }))).status, 400);
    const ok = await call({ 'X-Test-Mission': g.missionId });
    assert.equal(ok.status, 202);
    assert.equal((await ok.json() as { status: string }).status, 'waiting_for_person');
    assert.ok(existsSync(a));
    const refused = await call({ 'X-Test-Mission': g.missionId }, JSON.stringify({ paths: [process.platform === 'win32' ? 'C:\\' : '/'] }));
    assert.equal(refused.status, 200);
    assert.equal((await refused.json() as { status: string }).status, 'refused');
  });
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'deny', message: 'test over' }, 'user');
  await answerOf(g.missionId);
});

test('one single file added after the card asks again (Wrong: a tolerance lets unseen files go with the yes)', async () => {
  const calls: Calls = { preflight: 0, trash: [] };
  fakeTrash(calls);
  const g = general();
  const a = makeDir('a', 3);
  await requestPathDelete(g, [a], '');
  writeFileSync(join(a, 'one-more.txt'), 'x');
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  const message = await answerOf(g.missionId);
  assert.match(message, /more files than the person was shown \(3, now 4\)/);
  assert.equal(calls.trash.length, 0);
  assert.ok(existsSync(a));
  const again = cardOf(g.missionId);
  assert.ok(again, 'a new card is open');
  resolvePermission(again!.id, { behavior: 'deny', message: 'no' }, 'user');
});

test('the asking General gets only its scratch folders; another running mission keeps its whole folder (Wrong: every mission folder is protected, or the exception is too wide)', () => {
  const cwd = join(ROOT, `general-cwd-${randomUUID().slice(0, 6)}`);
  const other = join(ROOT, `other-cwd-${randomUUID().slice(0, 6)}`);
  for (const dir of [join(cwd, 'cache', 'receipts'), join(cwd, 'cache', 'npm'), join(cwd, 'memory'), join(other, 'cache', 'x')]) mkdirSync(dir, { recursive: true });
  const asking = randomUUID();
  const helper = randomUUID();
  dbApi.createMission(asking, GENERAL, 'the General');
  dbApi.createMission(helper, 'p.coder', 'a helper');
  dbApi.setMissionCwdOverride(asking, cwd);
  dbApi.setMissionCwdOverride(helper, other);
  const own = buildProtectionContext({ missionId: asking });
  assert.ok(own.ownWorkDirs?.includes(cwd));
  assert.ok(!own.workDirs.includes(cwd), 'its own folder is not a plain mission folder any more');
  assert.ok(own.workDirs.includes(other), 'a helper\'s folder is');
  assert.ok(own.ownScratchDirs?.includes(join(cwd, 'cache')));
  for (const name of ['npm', 'ms-playwright', 'provider-cache', 'grok-login']) assert.ok(own.runtimeDirs?.includes(join(cwd, 'cache', name)), name);
  const blind = buildProtectionContext();
  assert.ok(blind.workDirs.includes(cwd), 'with no asking mission the old rule stands');
  assert.equal(blind.ownWorkDirs?.length, 0);
});

test('a leftover in the General\'s scratch folder gets a card; the check at the click refuses it once it became protected (Wrong: the click trusts the old check)', async () => {
  const cwd = join(ROOT, `general-cwd-${randomUUID().slice(0, 6)}`);
  const leftover = join(cwd, 'cache', 'receipts');
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, 'copy.pdf'), 'x');
  mkdirSync(join(cwd, 'cache', 'npm'), { recursive: true });
  mkdirSync(join(cwd, 'memory'), { recursive: true });
  const g = general();
  dbApi.setMissionCwdOverride(g.missionId, cwd);
  let swapped = false;
  const calls: Calls = { preflight: 0, trash: [] };
  setPathDeleteDepsForTest({
    context: (asking) => {
      const real = buildProtectionContext(asking);
      return { ...real, projectRoots: swapped ? [...real.projectRoots, leftover] : real.projectRoots, installDirs: [], timonHome: join(ROOT, 'home'), home: join(ROOT, 'users', 'pat') };
    },
    preflight: async (items) => items.map((i) => ({ path: i.path, ok: true })),
    trash: async (items) => { calls.trash.push(items.map((i) => i.path)); return items.map((i) => { rmSync(i.path, { recursive: true, force: true }); return { path: i.path, ok: true }; }); },
  });
  const refusedNpm = await requestPathDelete(g, [join(cwd, 'cache', 'npm')], '');
  assert.equal(refusedNpm.status, 'refused');
  const refusedMix = await requestPathDelete(g, [leftover, join(cwd, 'memory')], '');
  assert.equal(refusedMix.status, 'refused');
  if (refusedMix.status === 'refused') {
    assert.equal(refusedMix.refused.length, 1, 'only the refused path is reported');
    assert.equal(refusedMix.refused[0]!.path, join(cwd, 'memory'));
  }
  const r = await requestPathDelete(g, [leftover], 'receipt copies');
  assert.equal(r.status, 'waiting_for_person');
  swapped = true; // between the card and the click the folder became a registered project
  resolvePermission(cardOf(g.missionId)!.id, { behavior: 'allow' }, 'user');
  const answer = await answerOf(g.missionId);
  assert.match(answer, /NOT deleted, refused: .*registered/);
  assert.ok(existsSync(join(leftover, 'copy.pdf')));
  assert.equal(calls.trash.length, 0);
});
