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
const { createStudio, MAX_FAILURES } = await import('./studio-jobs.js');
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
  const told: { general: string; title: string; body: string; job: string }[] = [];
  const state = { general: options.general === undefined ? 'Jarvis' : options.general, held: false, uploading: [] as boolean[] };
  const deps = (): StudioDeps => ({
    studioDir: () => studio,
    nodeBinary: () => '',
    file: join(dir, 'home', 'studio', 'jobs.json'),
    now: () => Date.now(),
    general: () => state.general,
    tell: (general, title, body, job) => { told.push({ general, title, body, job }); },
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
