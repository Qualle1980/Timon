/**
 * The briefing's read-aloud made ahead of the click: what is made, what is kept over a restart, and
 * that a click joins rather than doubles. Temporary home, fake voice and clock, no network.
 */
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Briefing } from '../../daily-briefing.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-briefing-preload-'));

const { createReadPieces, READ_CACHE_MAX_FILES } = await import('./read-pieces.js');
const { createBriefingPreload, MAX_ROUNDS } = await import('./briefing-preload.js');
const { localDay } = await import('../../daily-briefing.js');
type Sampler = import('./routes.js').ReadSampler;

const NOW = Date.parse('2026-12-22T08:00:00');
const logged: string[] = [];
for (const level of ['log', 'warn'] as const) console[level] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };

const briefing: Briefing = {
  day: localDay(NOW), createdAt: NOW, since: 0,
  sections: [
    { key: 'workday', ok: true, count: 0, items: [] },
    { key: 'jobs', ok: true, count: 0, items: [], ownerUserId: 'someone-else' },
  ],
};

/** A voice that reads every text correctly and records what it was asked. */
function voice(fail?: string) {
  const asked: string[] = [];
  const read: Sampler = async (_key, _voice, _strategy, text) => {
    asked.push(text);
    if (text === fail) throw new Error('refused');
    return { pcm: Buffer.from([1, 0]), transcript: text };
  };
  return { asked, read };
}

const cacheDir = () => join(mkdtempSync(join(tmpdir(), 'timon-read-cache-')), 'read-aloud');

function preload(read: Sampler, texts: () => string[] | null, opts: { dir?: string; enabled?: boolean; day?: number } = {}) {
  const dir = opts.dir ?? cacheDir();
  const pieces = createReadPieces({ read, now: () => opts.day ?? NOW, dir });
  const sections: string[][] = [];
  const tick = createBriefingPreload({
    pieces,
    now: () => opts.day ?? NOW,
    briefing: () => briefing,
    reader: () => ({ userId: 'owner', locale: 'de' }),
    speech: async (seen) => { sections.push(seen.sections.map((s) => s.key)); return texts(); },
    voice: () => (opts.enabled === false ? null : { key: 'k', voice: null }),
  });
  return { tick, pieces, dir, sections };
}

const click = { key: 'k', voice: null, by: 'click' as const };

test('makes each piece of the reader\'s briefing once; a changed text makes only the changed piece', async () => {
  const v = voice();
  let texts = ['Guten Morgen.', 'Der Lauf ist fertig.'];
  const p = preload(v.read, () => texts);
  await p.tick();
  await p.tick();
  assert.deepEqual(v.asked, texts);
  assert.deepEqual(p.sections[0], ['workday']);
  texts = ['Guten Morgen.', 'Nichts ist offen.'];
  await p.tick();
  assert.deepEqual(v.asked, ['Guten Morgen.', 'Der Lauf ist fertig.', 'Nichts ist offen.']);
  await p.pieces.get({ ...click, text: 'Guten Morgen.' });
  assert.equal(v.asked.length, 3);
});

test('nothing without the voice, without today\'s briefing or without a text from the app', async () => {
  const v = voice();
  await preload(v.read, () => ['A.'], { enabled: false }).tick();
  await preload(v.read, () => ['A.'], { day: NOW + 24 * 3_600_000 }).tick();
  const silent = preload(v.read, () => null);
  const before = logged.length;
  await silent.tick();
  await silent.tick();
  assert.equal(v.asked.length, 0);
  assert.equal(logged.length - before, 1);
});

test('a failure ends that text with its one line and is not tried again', async () => {
  const v = voice('Zwei.');
  const p = preload(v.read, () => ['Eins.', 'Zwei.', 'Drei.']);
  const before = logged.length;
  await p.tick();
  await p.tick();
  assert.deepEqual(v.asked, ['Eins.', 'Zwei.', 'Zwei.', 'Zwei.']);
  const lines = logged.slice(before);
  assert.equal(lines.filter((l) => !l.includes('result=ok')).length, 1);
  assert.ok(!lines.some((l) => l.includes('Zwei')));
});

test('BUG 2026-12-27: a piece read wrongly does not cost the other pieces; it is tried again, but not for ever', async () => {
  let heals = false;
  const asked: string[] = [];
  const read: Sampler = async (_key, _voice, _strategy, text) => {
    asked.push(text);
    return { pcm: Buffer.from([1, 0]), transcript: text === 'Eins ist fertig.' && !heals ? 'Hallo' : text };
  };
  const texts = ['Eins ist fertig.', 'Zwei.', 'Drei.'];
  const healing = preload(read, () => texts);
  await healing.tick();
  assert.deepEqual(asked, ['Eins ist fertig.', 'Eins ist fertig.', 'Eins ist fertig.', 'Zwei.', 'Drei.']);
  heals = true;
  await healing.tick();
  await healing.tick();
  assert.equal(asked.length, 6);
  // The click finds all of it ready.
  for (const text of texts) await healing.pieces.get({ ...click, text });
  assert.equal(asked.length, 6);

  heals = false;
  asked.length = 0;
  const hopeless = preload(read, () => texts);
  for (let i = 0; i < MAX_ROUNDS + 3; i += 1) await hopeless.tick();
  assert.equal(asked.filter((t) => t === 'Eins ist fertig.').length, 3 * MAX_ROUNDS);
  assert.equal(asked.length, 3 * MAX_ROUNDS + 2);
});

test('audio survives a restart on the same day; other days are removed and names carry no text', async () => {
  const dir = cacheDir();
  mkdirSync(join(dir, '2026-12-01'), { recursive: true });
  const v = voice();
  await preload(v.read, () => ['Geheimer Satz.'], { dir }).tick();
  assert.deepEqual(readdirSync(dir), [localDay(NOW)]);
  const names = readdirSync(join(dir, localDay(NOW)));
  assert.equal(names.length, 1);
  assert.match(names[0]!, /^[0-9a-f]{64}\.A-100\.wav$/);
  // A new daemon: nothing is spoken again, for the click or the preload.
  const after = voice();
  const restarted = preload(after.read, () => ['Geheimer Satz.'], { dir });
  const piece = await restarted.pieces.get({ ...click, text: 'Geheimer Satz.' });
  await restarted.tick();
  assert.equal(after.asked.length, 0);
  assert.equal(piece.coverage, 1);
  assert.equal(piece.wav.subarray(0, 4).toString('latin1'), 'RIFF');
});

test('the folder is bounded; a text that is only clicked (a chat message) is not written', async () => {
  const dir = cacheDir();
  const day = join(dir, localDay(NOW));
  mkdirSync(day, { recursive: true });
  for (let i = 0; i < READ_CACHE_MAX_FILES + 5; i += 1) writeFileSync(join(day, `old${i}.A-100.wav`), 'x');
  const v = voice();
  const p = preload(v.read, () => ['Neu.'], { dir });
  await p.pieces.get({ ...click, text: 'Eine Nachricht.' });
  assert.equal(readdirSync(day).length, READ_CACHE_MAX_FILES + 5);
  await p.tick();
  assert.equal(readdirSync(day).length, READ_CACHE_MAX_FILES);
});

test('a click while the piece is being made joins it, and leaving does not stop the preload', async () => {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  const signals: AbortSignal[] = [];
  const read: Sampler = async (_k, _v, _s, text, _style, signal) => {
    signals.push(signal!);
    await held;
    return { pcm: Buffer.from([1, 0]), transcript: text };
  };
  const p = preload(read, () => ['Guten Morgen.']);
  const running = p.tick();
  await new Promise((r) => setImmediate(r));
  const left = new AbortController();
  const gone = p.pieces.get({ ...click, text: 'Guten Morgen.', signal: left.signal });
  const stays = p.pieces.get({ ...click, text: 'Guten Morgen.' });
  left.abort();
  release();
  await Promise.all([running, gone, stays]);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);
});

test('the session ends when the only caller leaves', async () => {
  let seen: AbortSignal | undefined;
  const read: Sampler = (_k, _v, _s, _t, _style, signal) => new Promise((_resolve, reject) => {
    seen = signal;
    signal!.addEventListener('abort', () => reject(new Error('closed')));
  });
  const pieces = createReadPieces({ read, now: () => NOW, dir: cacheDir() });
  const left = new AbortController();
  const run = pieces.get({ ...click, text: 'Weg.', signal: left.signal });
  left.abort();
  await assert.rejects(run);
  assert.equal(seen!.aborted, true);
});
