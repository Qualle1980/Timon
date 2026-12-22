/**
 * The night's `ergebnis.json`: read strictly. Anything missing, foreign or broken is "not finished".
 *
 * `npm test -- src/night-shift-result.test.ts`
 */
import './test-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { readNightResult } = await import('./night-shift-result.js');
type Probe = Parameters<typeof readNightResult>[0]['probe'];

let folder: string;
let workspace: string;
let outside: string;

beforeEach(() => {
  const base = mkdtempSync(join(tmpdir(), 'timon-night-result-'));
  folder = join(base, 'night');
  workspace = join(base, 'workspace');
  outside = join(base, 'outside');
  for (const dir of [folder, workspace, outside]) mkdirSync(dir);
  writeFileSync(join(folder, 'film.mp4'), 'not really a film');
  writeFileSync(join(folder, 'idea.md'), 'an idea');
  writeFileSync(join(outside, 'secret.txt'), 'secret');
});

const GOOD = {
  kind: 'proposal', title: 'A title', summary: 'One sentence. Two sentences.', state: 'done',
  files: ['idea.md'], sources: [], next: '',
};
const portrait: Probe = async () => ({ seconds: 22, width: 1080, height: 1920 });

function write(value: unknown): void {
  writeFileSync(join(folder, 'ergebnis.json'), typeof value === 'string' ? value : JSON.stringify(value));
}

const read = (kind: 'proposal' | 'video_idea' | 'video_question' = 'proposal', probe: Probe = portrait) =>
  readNightResult({ folder, workspace, kind, probe });

async function refused(value: unknown, why: RegExp): Promise<void> {
  write(value);
  const r = await read();
  assert.equal(r.ok, false, JSON.stringify(value));
  if (!r.ok) assert.match(r.reason, why);
}

test('a good result is read, its files as absolute paths', async () => {
  write(GOOD);
  const r = await read();
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.state, 'done');
  assert.equal(r.title, 'A title');
  assert.equal(r.files.length, 1);
  assert.ok(r.files[0]!.endsWith('idea.md'));
});

test('more than two sentences are cut to two', async () => {
  write({ ...GOOD, summary: 'One. Two! Three? Four.' });
  const r = await read();
  assert.equal(r.ok && r.summary, 'One. Two!');
});

test('a file in the workspace counts, by relative or absolute path', async () => {
  writeFileSync(join(workspace, 'draft.md'), 'x');
  write({ ...GOOD, files: [join(workspace, 'draft.md'), '../workspace/draft.md'] });
  assert.equal((await read()).ok, true);
});

test('missing, broken and incomplete results are not finished', async () => {
  const r = await read();
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /ergebnis\.json is missing/);
  await refused('{ "kind": ', /not valid JSON/);
  await refused({ ...GOOD, title: '' }, /title/);
  await refused({ ...GOOD, state: 'almost' }, /state/);
  await refused({ ...GOOD, files: 'idea.md' }, /files/);
  await refused({ ...GOOD, kind: 'video_idea' }, /kind/);
  await refused({ ...GOOD, files: [] }, /no file/);
  await refused('x'.repeat(70_000), /too large/);
});

test('a path out of the allowed folders is refused, relative or absolute', async () => {
  await refused({ ...GOOD, files: ['../outside/secret.txt'] }, /outside/);
  await refused({ ...GOOD, files: [join(outside, 'secret.txt')] }, /outside/);
  await refused({ ...GOOD, files: ['nothing-here.md'] }, /does not exist/);
  await refused({ ...GOOD, files: ['.'] }, /outside|not a file/);
});

test('links are refused: a linked folder, a second name of a file, a linked result file', async () => {
  symlinkSync(outside, join(folder, 'door'), process.platform === 'win32' ? 'junction' : 'dir');
  await refused({ ...GOOD, files: ['door/secret.txt'] }, /link/);
  linkSync(join(outside, 'secret.txt'), join(folder, 'copy.txt'));
  await refused({ ...GOOD, files: ['copy.txt'] }, /link/);
  writeFileSync(join(outside, 'ergebnis.json'), JSON.stringify(GOOD));
  const linked = mkdtempSync(join(tmpdir(), 'timon-night-linked-'));
  linkSync(join(outside, 'ergebnis.json'), join(linked, 'ergebnis.json'));
  const r = await readNightResult({ folder: linked, workspace, kind: 'proposal', probe: portrait });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /link/);
});

test('an empty file is not a result', async () => {
  writeFileSync(join(folder, 'empty.md'), '');
  await refused({ ...GOOD, files: ['empty.md'] }, /empty/);
});

test('a finished video needs a film of 10 to 60 seconds in upright format', async () => {
  const video = { ...GOOD, kind: 'video_idea', files: ['film.mp4'] };
  write(video);
  assert.equal((await read('video_idea')).ok, true);
  for (const [probe, why] of [
    [{ seconds: 9, width: 1080, height: 1920 }, /seconds/],
    [{ seconds: 61, width: 1080, height: 1920 }, /seconds/],
    [{ seconds: 20, width: 1920, height: 1080 }, /upright/],
    [null, /could not be read/],
  ] as const) {
    const r = await read('video_idea', async () => probe);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, why);
  }
  write({ ...video, files: ['idea.md'] });
  assert.equal((await read('video_idea')).ok, false);
});

test('without a way to check the film, it counts and says it was not checked', async () => {
  write({ ...GOOD, kind: 'video_idea', files: ['film.mp4'] });
  const r = await read('video_idea', async () => 'unavailable');
  assert.equal(r.ok, true);
  if (r.ok) assert.match(r.note, /not checked/);
});

test('a podcast question without a named source is not finished', async () => {
  write({ ...GOOD, kind: 'video_question', files: ['film.mp4'] });
  const r = await read('video_question');
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /source/);
  write({ ...GOOD, kind: 'video_question', files: ['film.mp4'], sources: ['Some podcast, 12:30'] });
  assert.equal((await read('video_question')).ok, true);
});

test('a partial video needs no finished film', async () => {
  write({ ...GOOD, kind: 'video_idea', state: 'partial', files: ['idea.md'], next: 'render' });
  const r = await read('video_idea');
  assert.equal(r.ok && r.state, 'partial');
});

test('a long summary, title or next step is cut, not a lost night', async () => {
  write({ ...GOOD, title: 't'.repeat(900), summary: 'x'.repeat(2000), next: 'n'.repeat(5000) });
  const r = await read();
  assert.equal(r.ok, true, r.ok ? '' : r.reason);
  if (!r.ok) return;
  assert.equal(r.title.length, 200);
  assert.equal(r.summary.length, 400);
  assert.equal(r.next.length, 600);
});
