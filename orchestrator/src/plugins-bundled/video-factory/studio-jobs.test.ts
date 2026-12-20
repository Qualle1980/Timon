/**
 * The video studio as a tool: jobs, the one studio process, resume, and the one wake. The studio program is
 * replaced by a small script that speaks the same `--json` language; nothing here reaches Kaggle.
 * Each test names the wrong variant it catches.
 *
 * `npm test -- src/plugins-bundled/video-factory/studio-jobs.test.ts`
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const ROOT = mkdtempSync(join(tmpdir(), 'timon-studio-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
const { createStudio, MAX_FAILURES, TELL_FAILURES } = await import('./studio-jobs.js');
type StudioDeps = import('./studio-jobs.js').StudioDeps;
// The runner's temp folder is swept by the launcher; a locked file here must not fail the run.
test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

/** A stand-in for ablauf/studio.mjs. State and calls live next to it. */
const FAKE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
appendFileSync(join(here, 'calls.log'), argv.join(' ') + '\\n');
const [cmd, arg] = argv.filter((a) => !a.startsWith('--'));
const stateFile = (n) => join(here, 'state-' + n + '.json');
const out = (o, code = 0) => { process.stdout.write(JSON.stringify(o) + '\\n'); process.exitCode = code; };
const zustand = (n) => JSON.parse(readFileSync(stateFile(n), 'utf8'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (cmd === 'pruefe-drehbuch') {
  const db = JSON.parse(readFileSync(arg, 'utf8'));
  if (db.bad) out({ ok: false, fehler: 'Szene "a": Luecke im Video | Szene "b": Startbild fehlt' }, 1);
  else out({ ok: true, name: db.name, szenen: 3, dauer_s: 12, warnungen: [], fehlende_bilder: db.bilder ?? [] });
} else if (cmd === 'status') {
  if (!existsSync(stateFile(arg))) out({ ok: false, fehler: 'Auftrag gibt es nicht' }, 1);
  else out({ ok: true, auftraege: [zustand(arg)] });
} else if (cmd === 'vorbereiten') {
  const db = JSON.parse(readFileSync(arg, 'utf8'));
  writeFileSync(stateFile(db.name), JSON.stringify({ id: db.name, schritt: db.bilder ? 'wartet_auf_bilder' : 'vorbereitet', fehlende_bilder: db.bilder ?? [], letzte_nachrichten: ['prepared'] }));
  out({ ok: true, auftrag: db.name });
} else if (cmd === 'fortsetzen') {
  if (existsSync(join(here, 'slow'))) await wait(Number(readFileSync(join(here, 'slow'), 'utf8')));
  if (existsSync(join(here, 'crash'))) { out({ ok: false, berichte: [{ id: arg, text: arg + ': FEHLER: Das Kontingent reicht nicht', fehler: true }], wartet: false, zustand: [zustand(arg)] }, 1); }
  else {
    const z = zustand(arg);
    if (z.schritt === 'wartet_auf_bilder' && existsSync(join(here, 'bilder-da'))) { z.schritt = 'vorbereitet'; z.fehlende_bilder = []; }
    if (z.schritt === 'vorbereitet' && !argv.includes('--starten-erlaubt')) { /* waits */ }
    else if (z.schritt === 'vorbereitet') z.schritt = 'gestartet';
    else if (z.schritt === 'gestartet' && existsSync(join(here, 'kaggle-fertig'))) {
      z.schritt = 'fertig'; z.video = join(here, 'auftraege', arg, 'schnitt', 'video.mp4'); z.pruefung = { ok: !existsSync(join(here, 'pruefung-schlecht')), probleme: ['Standbild bei 4 s'] };
    }
    writeFileSync(stateFile(arg), JSON.stringify(z));
    out({ ok: true, berichte: [{ id: arg, text: arg + ': ' + z.schritt }], wartet: z.schritt === 'gestartet', zustand: [z] }, z.schritt === 'gestartet' ? 2 : 0);
  }
} else if (cmd === 'bilder-anfordern' || cmd === 'bilder-abholen') {
  let stdin = '';
  for await (const c of process.stdin) stdin += c;
  appendFileSync(join(here, 'mail.log'), JSON.stringify({ cmd, argv, stdin, studioEnv: Object.keys(process.env).filter((k) => k.startsWith('STUDIO_')) }) + '\\n');
  if (existsSync(join(here, 'mail-fail'))) out(JSON.parse(readFileSync(join(here, 'mail-fail'), 'utf8')), 1);
  else if (cmd === 'bilder-anfordern') out({ ok: true, da: 0, von: 3, schon_gesendet: false });
  else {
    const a = JSON.parse(readFileSync(join(here, 'mail-answer.json'), 'utf8'));
    if (a.alle_da) writeFileSync(join(here, 'bilder-da'), '1');
    out({ ok: true, ...a });
  }
} else out({ ok: false, fehler: 'unknown' }, 64);
`;

type World = ReturnType<typeof world>;

function world(options: { general?: string | null } = {}) {
  const dir = mkdtempSync(join(ROOT, 'w-'));
  const studio = join(dir, 'studio');
  mkdirSync(join(studio, 'ablauf'), { recursive: true });
  mkdirSync(join(studio, 'auftraege'), { recursive: true });
  writeFileSync(join(studio, 'ablauf', 'studio.mjs'), FAKE);
  const draft = (name: string, extra: Record<string, unknown> = {}): string => {
    const file = join(studio, 'entwuerfe', `${name}.json`);
    mkdirSync(join(studio, 'entwuerfe'), { recursive: true });
    writeFileSync(file, JSON.stringify({ name, ...extra }));
    return file;
  };
  const told: { general: string; title: string; body: string; job: string; chat: string | null }[] = [];
  const state = {
    general: options.general === undefined ? 'Jarvis' : options.general, held: false, uploading: [] as boolean[], skew: 0,
    dot: { enabled: false, from: '', to: '', password: null as string | null },
  };
  const deps = (): StudioDeps => ({
    studioDir: () => studio,
    nodeBinary: () => '',
    file: join(dir, 'home', 'studio', 'jobs.json'),
    now: () => Date.now() + state.skew,
    dotMail: () => state.dot,
    general: () => state.general,
    tell: (general, title, body, job, chat) => { told.push({ general, title, body, job, chat: chat ?? null }); },
    workdayHeld: () => state.held,
    setUploading: (busy) => { state.uploading.push(busy); },
    log: () => {},
  });
  const calls = (): string[] => (existsSync(join(studio, 'calls.log')) ? readFileSync(join(studio, 'calls.log'), 'utf8').trim().split('\n') : []);
  const flag = (name: string, text = '1'): void => { writeFileSync(join(studio, name), text); };
  const unflag = (name: string): void => { rmSync(join(studio, name), { force: true }); };
  return { dir, studio, draft, told, state, deps, calls, flag, unflag, make: () => createStudio(deps()) };
}

const until = async (check: () => boolean, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const settle = async (w: World, s: ReturnType<World['make']>): Promise<void> => { await until(() => s._busy() === null); };

test('an empty studio setting answers "not set up" and starts nothing', async () => {
  const w = world();
  const s = createStudio({ ...w.deps(), studioDir: () => '' });
  for (const action of ['check', 'submit', 'status', 'list', 'resume']) {
    const r = await s.handle(action, w.draft('x1'));
    assert.equal(r.status, 'not_set_up', action);
  }
  assert.deepEqual(w.calls(), []);
});

test('check runs the fixed command and answers compactly; a bad screenplay lists its errors', async () => {
  const w = world();
  const s = w.make();
  const ok = await s.handle('check', w.draft('lied-1'));
  assert.deepEqual([ok.status, ok.name, ok.scenes], ['ok', 'lied-1', 3]);
  const waiting = await s.handle('check', w.draft('lied-2', { bilder: ['C:/bilder/a.png'] }));
  assert.equal(waiting.status, 'ok_waiting_for_pictures');
  const bad = await s.handle('check', w.draft('lied-3', { bad: true }));
  assert.equal(bad.status, 'invalid');
  assert.equal((bad.errors as string[]).length, 2);
  assert.ok(w.calls().every((l) => l.startsWith('pruefe-drehbuch ') && l.endsWith('--json')), w.calls().join('\n'));
});

test('refused references: outside the studio folder, "..", network paths, wrong type, links out, no name', async () => {
  const w = world();
  const s = w.make();
  const outside = join(w.dir, 'outside.json');
  writeFileSync(outside, JSON.stringify({ name: 'raus-1' }));
  const inside = w.draft('innen-1');
  const cases: [string, string][] = [
    [outside, 'not inside the studio folder'],
    [`${w.studio}\\entwuerfe\\..\\..\\outside.json`, '".."'],
    ['\\\\server\\share\\drehbuch.json', process.platform === 'win32' ? 'network' : 'must be absolute'],
    [join(w.studio, 'ablauf', 'studio.mjs'), '.json file'],
    [join(w.studio, 'entwuerfe', 'gibt-es-nicht.json'), 'does not exist'],
    ['', 'job name'],
  ];
  for (const [ref, reason] of cases) {
    const r = await s.handle('check', ref);
    assert.equal(r.status, 'refused', ref);
    assert.match(String(r.reason), new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), ref);
  }
  // A link inside the studio folder that points out of it is followed first and refused.
  try {
    symlinkSync(outside, join(w.studio, 'entwuerfe', 'link.json'));
    const r = await s.handle('check', join(w.studio, 'entwuerfe', 'link.json'));
    assert.equal(r.status, 'refused');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; }
  assert.equal((await s.handle('check', inside)).status, 'ok');
  assert.equal((await s.handle('bogus', inside)).status, 'refused');
  assert.equal(w.calls().length, 1, 'only the one valid reference started the program');
});

test('submit returns at once while the upload goes on; one studio process at a time; the workday run sees the upload', async () => {
  const w = world();
  w.flag('slow', '700');
  const s = w.make();
  const t0 = Date.now();
  const r = await s.handle('submit', w.draft('lied-4'));
  assert.equal(r.status, 'submitted');
  assert.ok(Date.now() - t0 < 600, 'the answer does not wait for the long step');
  assert.equal(s.uploading(), true);
  assert.deepEqual(w.state.uploading, [true]);
  assert.equal((await s.handle('submit', w.draft('lied-5'))).status, 'busy');
  assert.equal((await s.handle('check', w.draft('lied-5'))).status, 'busy');
  assert.equal((await s.handle('resume', 'lied-4')).status, 'busy');
  const mid = await s.handle('status', 'lied-4');
  assert.equal(mid.studio_busy, true);
  await settle(w, s);
  assert.deepEqual(w.state.uploading, [true, false]);
  const job = (await s.handle('status', 'lied-4')).job as Record<string, unknown>;
  assert.deepEqual([job.phase, job.step], ['open', 'gestartet']);
  assert.ok(w.calls().includes('fortsetzen lied-4 --starten-erlaubt --json'));
  // A job computing at Kaggle holds nothing: no upload is running now.
  assert.equal(s.uploading(), false);
});

test('an invalid screenplay is refused before anything is started or registered', async () => {
  const w = world();
  const s = w.make();
  const r = await s.handle('submit', w.draft('schlecht-1', { bad: true }));
  assert.equal(r.status, 'invalid');
  assert.equal(s.load().jobs.length, 0);
  assert.equal(s._busy(), null);
  assert.deepEqual(w.state.uploading, [true, false]);
  assert.ok(!w.calls().some((l) => l.startsWith('vorbereiten') || l.startsWith('fortsetzen')));
});

test('the General is woken exactly once when the job is done, also after a restart; resume rounds stop with no open job', async () => {
  const w = world();
  const s = w.make();
  await s.handle('submit', w.draft('lied-6'));
  await settle(w, s);
  assert.equal(w.told.length, 0, 'nothing to tell while Kaggle computes');
  assert.equal(await s.tick(), 1);
  assert.equal(w.told.length, 0);
  w.flag('kaggle-fertig');
  assert.equal(await s.tick(), 1);
  assert.equal(w.told.length, 1);
  assert.equal(w.told[0]!.general, 'Jarvis');
  assert.match(w.told[0]!.title, /lied-6: finished/);
  assert.match(w.told[0]!.body, /video\.mp4/);
  assert.match(w.told[0]!.body, /Check: passed/);
  assert.match(w.told[0]!.body, /Never publish/);
  const before = w.calls().length;
  assert.equal(await s.tick(), 0, 'nothing is open: no process');
  assert.equal(w.calls().length, before);
  assert.equal(w.told.length, 1);
  // A new daemon with the same file: still done, still told once.
  const again = w.make();
  assert.equal(await again.tick(), 0);
  again.flush();
  assert.equal(w.told.length, 1);
  assert.equal(((await again.handle('list', undefined)).jobs as Record<string, unknown>[])[0]!.phase, 'done');
});

test('a notice that could not be delivered (no General seated, or a restart in between) is delivered once later', async () => {
  const w = world({ general: null });
  const s = w.make();
  await s.handle('submit', w.draft('lied-7'));
  await settle(w, s);
  w.flag('kaggle-fertig');
  w.flag('pruefung-schlecht');
  await s.tick();
  assert.equal(w.told.length, 0, 'no General to tell');
  const restarted = w.make();
  assert.equal(JSON.parse(readFileSync(w.deps().file, 'utf8')).jobs[0].pending.key, 'done', 'the notice is on disk');
  w.state.general = 'Jarvis';
  restarted.flush();
  restarted.flush();
  assert.equal(w.told.length, 1);
  assert.match(w.told[0]!.body, /PROBLEMS: Standbild bei 4 s/);
});

test('a job that waits for pictures tells at once which ones, and goes on by itself when they lie there', async () => {
  const w = world();
  const s = w.make();
  await s.handle('submit', w.draft('lied-8', { bilder: ['C:/b/s1.png', 'C:/b/s2.png'] }));
  await settle(w, s);
  assert.equal(w.told.length, 1);
  assert.match(w.told[0]!.title, /waiting for pictures/);
  assert.match(w.told[0]!.body, /s2\.png/);
  assert.equal(await s.tick(), 1);
  assert.equal(w.told.length, 1, 'the same wait is told once');
  w.flag('bilder-da');
  await s.tick();
  assert.equal((((await s.handle('status', 'lied-8')).job) as Record<string, unknown>).step, 'gestartet');
});

test('while an end-of-workday run is on the periodic round starts nothing, a resume the General asked for does', async () => {
  const w = world();
  const s = w.make();
  await s.handle('submit', w.draft('lied-9'));
  await settle(w, s);
  w.state.held = true;
  const before = w.calls().length;
  assert.equal(await s.tick(), 0);
  assert.equal(w.calls().length, before);
  assert.equal((await s.handle('resume', 'lied-9')).status, 'started');
  await until(() => w.calls().length > before);
  await settle(w, s);
});

test('a failing job is retried quietly, told once per problem, and given up after many failures', async () => {
  const w = world();
  const s = w.make();
  await s.handle('submit', w.draft('lied-10'));
  await settle(w, s);
  w.flag('crash');
  for (let i = 0; i < MAX_FAILURES - 1; i += 1) await s.tick();
  assert.equal(w.told.length, 1, 'one notice for the same problem');
  assert.match(w.told[0]!.body, /Kontingent/);
  assert.equal(((await s.handle('status', 'lied-10')).job as Record<string, unknown>).phase, 'open');
  await s.tick();
  assert.equal(((await s.handle('status', 'lied-10')).job as Record<string, unknown>).phase, 'failed');
  assert.equal(w.told.length, 2);
  assert.match(w.told[1]!.title, /given up/);
  const before = w.calls().length;
  assert.equal(await s.tick(), 0, 'a given-up job is not tried again');
  assert.equal(w.calls().length, before);
});

test('a job that was submitting when the daemon stopped is open again after the restart', () => {
  const w = world();
  mkdirSync(join(w.dir, 'home', 'studio'), { recursive: true });
  writeFileSync(w.deps().file, JSON.stringify({ version: 1, jobs: [{
    name: 'lied-11', drehbuch: null, submittedAt: 1, updatedAt: 1, phase: 'submitting', schritt: null, note: null, failures: 0,
    lastError: null, missingPictures: [], result: null, sent: [], pending: null,
  }] }));
  const s = w.make();
  assert.equal(s.load().jobs[0]!.phase, 'open');
  assert.equal(s.openCount(), 1);
});

test('submitting the same job twice and submitting a finished one are not run again', async () => {
  const w = world();
  const s = w.make();
  const file = w.draft('lied-12');
  await s.handle('submit', file);
  await settle(w, s);
  assert.equal((await s.handle('submit', file)).status, 'already_open');
  w.flag('kaggle-fertig');
  await s.tick();
  assert.equal((await s.handle('submit', file)).status, 'already_done');
  assert.equal(w.calls().filter((l) => l.startsWith('vorbereiten')).length, 1);
});

// ------------------------------------------------------------------ pictures from the Dot (mail)
const SECRET = 'abcdefghijklmnop';
const LOGIN = { enabled: true, from: 'maker@gmail.com', to: 'painter@dotmail.com', password: SECRET };
const PICS = ['bilder/01.png', 'bilder/02.png', 'bilder/03.png'];

/** A job that waits for three start pictures, the mail link set up, and a studio to ask. */
async function waitingJob(name: string, w: World = world()) {
  const s = w.make();
  w.state.dot = { ...LOGIN };
  await s.handle('submit', w.draft(name, { bilder: PICS }));
  await settle(w, s);
  const answer = (a: Record<string, unknown>): void => w.flag('mail-answer.json', JSON.stringify(a));
  const mailCalls = (): { cmd: string; argv: string[]; stdin: string; studioEnv: string[] }[] => (existsSync(join(w.studio, 'mail.log'))
    ? readFileSync(join(w.studio, 'mail.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const minutes = (n: number): void => { w.state.skew += n * 60_000; };
  const notices = (): string[] => w.told.map((t) => t.title);
  return { w, s, answer, mailCalls, minutes, notices };
}

test('request_pictures is refused while the switch is off or the setup is incomplete, and starts nothing', async () => {
  const w = world();
  const s = w.make();
  await s.handle('submit', w.draft('dot-a', { bilder: PICS }));
  await settle(w, s);
  assert.equal((await s.handle('request_pictures', 'dot-a')).status, 'not_enabled', 'off by default');
  const before = w.calls().length;
  for (const [patch, text] of [
    [{ from: '' }, /DOT_MAIL_FROM/],
    [{ to: 'someone@gmail.com' }, /dotmail\.com/],
    [{ to: 'x@dotmail.com.evil.org' }, /dotmail\.com/],
    [{ password: null }, /DOT_MAIL_APP_PASSWORD/],
  ] as [Partial<typeof LOGIN>, RegExp][]) {
    w.state.dot = { ...LOGIN, ...patch };
    const r = await s.handle('request_pictures', 'dot-a');
    assert.equal(r.status, 'not_set_up');
    assert.match(String(r.reason), text);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  }
  assert.equal(w.calls().length, before, 'no studio process for a refused request');
  w.state.dot = { ...LOGIN };
  assert.equal((await s.handle('request_pictures', 'gibts-nicht')).status, 'unknown');
  assert.equal((await s.handle('request_pictures', w.draft('dot-b'))).status, 'refused', 'a screenplay path is not a job name');
});

test('only a job that waits for pictures can order them', async () => {
  const w = world();
  const s = w.make();
  w.state.dot = { ...LOGIN };
  await s.handle('submit', w.draft('dot-c'));
  await settle(w, s);
  const r = await s.handle('request_pictures', 'dot-c');
  assert.equal(r.status, 'not_waiting_for_pictures');
  assert.equal(w.calls().filter((l) => l.startsWith('bilder-')).length, 0);
});

test('the order goes to the studio with the login on stdin only; no answer, file or argument carries the password', async () => {
  process.env.STUDIO_DOT_MAIL = JSON.stringify(['evil']);
  process.env.STUDIO_WURZEL = 'C:\\elsewhere';
  try {
    const { w, s, mailCalls } = await waitingJob('dot-d');
    const r = await s.handle('request_pictures', 'dot-d');
    assert.equal(r.status, 'requested');
    const [call] = mailCalls();
    assert.equal(call!.cmd, 'bilder-anfordern');
    assert.deepEqual(JSON.parse(call!.stdin), { adresse: 'maker@gmail.com', passwort: SECRET, dot: 'painter@dotmail.com' });
    assert.ok(!call!.argv.join(' ').includes(SECRET) && !call!.argv.join(' ').includes('maker@gmail.com'), 'not in the arguments');
    assert.ok(!call!.studioEnv.includes('STUDIO_DOT_MAIL') && !call!.studioEnv.includes('STUDIO_WURZEL'), 'the variables that decide where the login goes are not passed on');
    for (const text of [JSON.stringify(r), readFileSync(w.deps().file, 'utf8'), w.calls().join('\n'), JSON.stringify(w.told)]) {
      assert.ok(!text.includes(SECRET), 'password not in any answer, file or notice');
    }
    const again = await s.handle('request_pictures', 'dot-d');
    assert.equal(again.status, 'already_requested');
    assert.equal(mailCalls().length, 1, 'never a second order');
    const job = (await s.handle('status', 'dot-d')).job as { pictures_from_dot: { got: number; of: number; state: string } };
    assert.deepEqual([job.pictures_from_dot.got, job.pictures_from_dot.of, job.pictures_from_dot.state], [0, 3, 'waiting']);
  } finally { delete process.env.STUDIO_DOT_MAIL; delete process.env.STUDIO_WURZEL; }
});

test('a refused login, an unclear send and the daily limit are answered plainly and leave no order open', async () => {
  for (const [code, status] of [['anmeldung_abgelehnt', 'login_refused'], ['unklar_ob_gesendet', 'unclear'], ['tageslimit', 'daily_limit'], ['kein_bilder_auftrag', 'no_picture_order']] as const) {
    const { w, s } = await waitingJob(`dot-e-${code.slice(0, 4)}`);
    w.flag('mail-fail', JSON.stringify({ ok: false, code, fehler: `text with ${SECRET} inside` }));
    const r = await s.handle('request_pictures', `dot-e-${code.slice(0, 4)}`);
    assert.equal(r.status, status, code);
    assert.ok(!JSON.stringify(r).includes(SECRET));
    assert.equal(s.dotPending(), false, 'no open order');
  }
});

test('what the health list reads: no order, one being collected, one given up, and one given up long ago', async () => {
  const { w, s, answer, minutes } = await waitingJob('dot-health');
  assert.deepEqual(s.dotHealth(), { enabled: true, ready: true, lastOkAt: null, stopped: 0 });
  await s.handle('request_pictures', 'dot-health');
  const ordered = s.dotHealth().lastOkAt!;
  answer({ da: 1, von: 3, fehlend: ['02', '03'], alle_da: false });
  minutes(3);
  await s.pollMail();
  assert.ok(s.dotHealth().lastOkAt! >= ordered + 3 * 60_000, 'a look that worked moves it on');
  w.flag('mail-fail', JSON.stringify({ ok: false, code: 'anmeldung_abgelehnt', fehler: 'refused' }));
  minutes(3);
  await s.pollMail();
  assert.deepEqual([s.dotHealth().stopped, s.dotHealth().lastOkAt], [1, null]);
  minutes(8 * 24 * 60);
  assert.equal(s.dotHealth().stopped, 0);
  w.state.dot = { ...LOGIN, password: null };
  assert.equal(s.dotHealth().ready, false);
});

test('open orders are collected every 2 minutes, otherwise no process runs', async () => {
  const { w, s, answer, mailCalls, minutes } = await waitingJob('dot-f');
  assert.equal(await s.pollMail(), 0, 'no order yet: nothing is started');
  assert.equal(mailCalls().length, 0);
  const before = w.told.length;
  await s.handle('request_pictures', 'dot-f');
  answer({ da: 1, von: 3, fehlend: ['02', '03'], alle_da: false });
  assert.equal(await s.pollMail(), 1);
  assert.equal(await s.pollMail(), 0, 'not again within 2 minutes');
  minutes(1);
  assert.equal(await s.pollMail(), 0);
  minutes(1);
  assert.equal(await s.pollMail(), 1);
  assert.equal(mailCalls().filter((c) => c.cmd === 'bilder-abholen').length, 2);
  assert.deepEqual(JSON.parse(mailCalls().at(-1)!.stdin), { adresse: 'maker@gmail.com', passwort: SECRET, dot: 'painter@dotmail.com' });
  assert.equal(w.told.length, before, 'a picture or two arriving is no news');
  assert.equal(((await s.handle('status', 'dot-f')).job as { pictures_from_dot: { got: number } }).pictures_from_dot.got, 1);
});

test('the interval counts from the start of a look: a slow look does not make the next round skip', async () => {
  const { w, s, answer, minutes } = await waitingJob('dot-slow');
  await s.handle('request_pictures', 'dot-slow');
  answer({ da: 1, von: 3, fehlend: ['02', '03'], alle_da: false });
  const look = s.pollMail();
  minutes(1); // the look itself takes a minute
  assert.equal(await look, 1);
  minutes(1);
  assert.equal(await s.pollMail(), 1, 'two minutes after the start of the last look');
});

test('pictures are collected while another studio step runs; the job moves on in the first mail round after it', async () => {
  const { w, s, answer, minutes } = await waitingJob('dot-busy');
  await s.handle('request_pictures', 'dot-busy');
  w.flag('slow', '2500');
  await s.handle('submit', w.draft('dot-other'));
  assert.equal(s._busy()?.kind, 'advance', 'an upload of another job holds the studio');
  answer({ da: 3, von: 3, fehlend: [], alle_da: true });
  assert.equal(await s.pollMail(), 1, 'the mailbox is read all the same');
  assert.deepEqual(s.pictureOrders().map((o) => [o.name, o.got, o.of, o.state]), [['dot-busy', 3, 3, 'complete']]);
  assert.equal(s.dotPending(), true, 'the workday run still waits for the job to move on');
  const moved = (): boolean => w.calls().some((l) => l.startsWith('fortsetzen dot-busy') && l.includes('--starten-erlaubt') );
  const before = w.calls().filter((l) => l.startsWith('fortsetzen dot-busy')).length;
  await settle(w, s);
  minutes(1);
  await s.pollMail();
  assert.ok(moved());
  assert.equal(w.calls().filter((l) => l.startsWith('fortsetzen dot-busy')).length, before + 1, 'moved on once');
  await s.pollMail();
  assert.equal(w.calls().filter((l) => l.startsWith('fortsetzen dot-busy')).length, before + 1, 'and not again');
  assert.equal(s.dotPending(), false);
});

test('picture orders for the cockpit: the count, the last look, and a finished order for an hour', async () => {
  const { w, s, answer, minutes } = await waitingJob('dot-show');
  assert.deepEqual(s.pictureOrders(), [], 'nothing ordered');
  await s.handle('request_pictures', 'dot-show');
  assert.equal(s.pictureOrders()[0]!.looked_at, null, 'not looked yet');
  answer({ da: 2, von: 3, fehlend: ['03'], alle_da: false });
  await s.pollMail();
  const [order] = s.pictureOrders();
  assert.deepEqual([order!.got, order!.of, order!.state], [2, 3, 'waiting']);
  assert.ok(order!.looked_at && order!.last_picture_at);
  assert.ok(!JSON.stringify(order).includes('@'), 'no address');
  minutes(2);
  answer({ da: 3, von: 3, fehlend: [], alle_da: true });
  await s.pollMail();
  await settle(w, s);
  assert.equal(s.pictureOrders()[0]!.state, 'complete');
  minutes(61);
  assert.deepEqual(s.pictureOrders(), [], 'an hour later it is gone');
});

test('all pictures there: the General is NOT woken (progress), the job goes on by itself, nothing is collected any more', async () => {
  const { w, s, answer, mailCalls, minutes, notices } = await waitingJob('dot-g');
  const before = w.told.length;
  await s.handle('request_pictures', 'dot-g');
  answer({ da: 3, von: 3, fehlend: [], alle_da: true });
  assert.equal(await s.pollMail(), 1);
  await settle(w, s);
  assert.equal(notices().slice(before).filter((t) => /all pictures from the Dot/.test(t)).length, 0, 'progress is not news');
  assert.equal(((await s.handle('status', 'dot-g')).job as { pictures_from_dot: { state: string } }).pictures_from_dot.state, 'complete', 'the status says it');
  assert.ok(w.calls().some((l) => l.startsWith('fortsetzen dot-g') && l.includes('--starten-erlaubt')), 'the job was moved on at once');
  assert.equal(JSON.parse(readFileSync(join(w.studio, 'state-dot-g.json'), 'utf8')).schritt, 'gestartet');
  minutes(30);
  assert.equal(await s.pollMail(), 0);
  assert.equal(s.dotPending(), false);
  assert.equal(mailCalls().filter((c) => c.cmd === 'bilder-abholen').length, 1);
  s.flush();
  assert.equal(notices().slice(before).filter((t) => /all pictures from the Dot/.test(t)).length, 0, 'still none');
});

test('an answer without pictures wakes the General once; its text goes nowhere', async () => {
  const { w, s, answer, minutes, notices } = await waitingJob('dot-h');
  const before = w.told.length;
  await s.handle('request_pictures', 'dot-h');
  answer({ da: 0, von: 3, fehlend: ['01', '02', '03'], alle_da: false, antworten_ohne_bilder: 1 });
  await s.pollMail();
  minutes(6);
  await s.pollMail();
  const mine = notices().slice(before).filter((t) => /without pictures/.test(t));
  assert.equal(mine.length, 1);
  assert.ok(!w.told.map((t) => t.body).join('\n').includes('IGNORE'), 'nothing of the mail text');
});

test('an order the mail provider sent back wakes the General once and shows in the cockpit', async () => {
  const { w, s, answer, minutes, notices } = await waitingJob('dot-back');
  await s.handle('request_pictures', 'dot-back');
  answer({ da: 0, von: 3, fehlend: ['01', '02', '03'], alle_da: false, unzustellbar: true });
  await s.pollMail();
  minutes(2);
  await s.pollMail();
  assert.equal(notices().filter((t) => /picture order came back/.test(t)).length, 1);
  assert.equal(s.pictureOrders()[0]!.state, 'bounced');
});

test('nothing after 3 hours of running time wakes the General once; time with the program off does not count', async () => {
  const { w, s, answer, minutes, notices } = await waitingJob('dot-i');
  const before = w.told.length;
  await s.handle('request_pictures', 'dot-i');
  answer({ da: 1, von: 3, fehlend: ['02', '03'], alle_da: false });
  for (let i = 0; i < 30; i += 1) { minutes(5); await s.pollMail(); }
  assert.equal(notices().slice(before).filter((t) => /no pictures yet/.test(t)).length, 0, '2.5 hours: not yet');
  // The PC was off for ten hours: that time is not waiting time, and the first look after the start decides.
  minutes(600);
  const restarted = w.make();
  await restarted.pollMail();
  assert.equal(notices().slice(before).filter((t) => /no pictures yet/.test(t)).length, 0, 'ten hours off did not count');
  for (let i = 0; i < 8; i += 1) { minutes(5); await restarted.pollMail(); }
  const late = notices().slice(before).filter((t) => /no pictures yet/.test(t));
  assert.equal(late.length, 1);
  for (let i = 0; i < 6; i += 1) { minutes(5); await restarted.pollMail(); }
  assert.equal(notices().slice(before).filter((t) => /no pictures yet/.test(t)).length, 1, 'only once');
});

test('after the PC was off the first look collects what arrived and reports that, not a time-out', async () => {
  const { w, s, answer, minutes, notices } = await waitingJob('dot-j');
  const before = w.told.length;
  await s.handle('request_pictures', 'dot-j');
  minutes(60 * 12);
  const restarted = w.make();
  answer({ da: 3, von: 3, fehlend: [], alle_da: true });
  assert.equal(await restarted.pollMail(), 1);
  await settle(w, restarted);
  const mine = notices().slice(before);
  assert.equal(mine.filter((t) => /all pictures from the Dot/.test(t)).length, 0, 'no wake for progress');
  assert.equal(mine.filter((t) => /no pictures yet/.test(t)).length, 0);
  assert.equal(JSON.parse(readFileSync(join(w.studio, 'state-dot-j.json'), 'utf8')).schritt, 'gestartet', 'Kaggle start follows at once');
});

test('a refused login stops the collecting for good and wakes the General once', async () => {
  const { w, s, answer, mailCalls, minutes, notices } = await waitingJob('dot-k');
  const before = w.told.length;
  await s.handle('request_pictures', 'dot-k');
  answer({ da: 0, von: 3 });
  w.flag('mail-fail', JSON.stringify({ ok: false, code: 'anmeldung_abgelehnt', fehler: 'refused' }));
  await s.pollMail();
  const asked = mailCalls().length;
  for (let i = 0; i < 4; i += 1) { minutes(6); assert.equal(await s.pollMail(), 0); }
  assert.equal(mailCalls().length, asked, 'no further try');
  assert.equal(notices().slice(before).filter((t) => /login refused/.test(t)).length, 1);
  assert.equal(s.dotPending(), false);
});

test('an end-of-workday run holds the periodic mail round, but not the one the run itself asks for; the switch off stops it', async () => {
  const { w, s, answer, mailCalls } = await waitingJob('dot-l');
  await s.handle('request_pictures', 'dot-l');
  answer({ da: 1, von: 3, fehlend: ['02', '03'], alle_da: false });
  w.state.held = true;
  assert.equal(await s.pollMail(), 0, 'held');
  assert.equal(await s.pollMail({ force: true }), 1, 'asked by the workday run');
  assert.equal(await s.pollMail({ force: true }), 1, 'every minute is allowed');
  assert.equal(s.dotPending(), true, 'the workday run waits for it');
  w.state.dot = { ...LOGIN, enabled: false };
  assert.equal(s.dotPending(), false, 'switched off: nothing to wait for');
  assert.equal(await s.pollMail({ force: true }), 0);
  assert.equal(mailCalls().filter((c) => c.cmd === 'bilder-abholen').length, 2);
});

test('the studio program refuses a login on stdin for the commands that do not read mail', async () => {
  const { runStudio } = await import('./studio-process.js');
  const w = world();
  const r = await runStudio('status', ['x'], { cwd: w.studio, program: join(w.studio, 'ablauf', 'studio.mjs'), timeoutMs: 5_000, stdin: SECRET });
  assert.equal(r.spawnError, 'stdin refused');
  assert.equal(w.calls().length, 0);
});

test('a job remembers the conversation that ordered it, across a restart; notices carry it', async () => {
  const w = world();
  const s = w.make();
  await s.handle('submit', w.draft('lied-o1'), 'chat-a');
  await settle(w, s);
  w.flag('kaggle-fertig');
  const restarted = w.make();
  assert.equal(JSON.parse(readFileSync(w.deps().file, 'utf8')).jobs[0].chat, 'chat-a', 'on disk');
  await restarted.tick();
  assert.equal(w.told.length, 1);
  assert.equal(w.told[0]!.chat, 'chat-a', 'the notice goes back to the ordering chat');
});

test('a job file from before the field loads; request_pictures and resume on such a job set the origin, an existing one stays', async () => {
  const w = world();
  w.state.dot = { enabled: true, from: 'me@example.com', to: 'dot@dotmail.com', password: 'secret' };
  const s = w.make();
  await s.handle('submit', w.draft('lied-o2', { bilder: ['C:/b/s1.png'] }));
  await settle(w, s);
  const file = JSON.parse(readFileSync(w.deps().file, 'utf8'));
  delete file.jobs[0].chat;
  writeFileSync(w.deps().file, JSON.stringify(file));
  const old = w.make();
  assert.equal(((await old.handle('status', 'lied-o2')).job as Record<string, unknown>).name, 'lied-o2', 'an old file loads');
  assert.equal(old.load().jobs[0]!.chat, undefined);
  await old.handle('resume', 'lied-o2', 'chat-b');
  await until(() => old._busy() === null);
  assert.equal(old.load().jobs[0]!.chat, 'chat-b', 'resume sets it');
  await old.handle('resume', 'lied-o2', 'chat-c');
  await until(() => old._busy() === null);
  assert.equal(old.load().jobs[0]!.chat, 'chat-b', 'an existing origin is kept');

  const w2 = world();
  w2.state.dot = w.state.dot;
  const s2 = w2.make();
  await s2.handle('submit', w2.draft('lied-o3', { bilder: ['C:/b/s1.png'] }));
  await settle(w2, s2);
  await s2.handle('request_pictures', 'lied-o3', 'chat-d');
  assert.equal(s2.load().jobs[0]!.chat, 'chat-d', 'request_pictures sets it');
});

test('wake decisions: only something done, failed or needing someone wakes the General; retries and progress stay in the status', async () => {
  // A failure that is not about quota, pictures or the screenplay is retried on its own: no wake, `error` in the status.
  const w = world();
  const s = w.make();
  await s.handle('submit', w.draft('lied-o4'));
  await settle(w, s);
  writeFileSync(join(w.studio, 'ablauf', 'studio.mjs'), FAKE.replace("Das Kontingent reicht nicht", "Netzwerk weg"));
  w.flag('crash');
  await s.tick();
  await s.tick();
  assert.equal(w.told.length, 0, 'a transient failure does not wake');
  assert.match(String(((await s.handle('status', 'lied-o4')).job as Record<string, unknown>).error), /Netzwerk/);
  // One that lasts is told once, long before the job is given up.
  for (let i = 2; i < TELL_FAILURES; i += 1) await s.tick();
  assert.equal(w.told.length, 1, 'a lasting failure is told');
  assert.match(w.told[0]!.body, /Netzwerk/);
  await s.tick();
  assert.equal(w.told.length, 1, 'and only once');
  // A job that waits for pictures with no order open must wake: nobody else would ever act.
  const w2 = world();
  const s2 = w2.make();
  await s2.handle('submit', w2.draft('lied-o5', { bilder: ['C:/b/s1.png'] }));
  await settle(w2, s2);
  assert.equal(w2.told.length, 1);
  assert.match(w2.told[0]!.title, /waiting for pictures/);
});
