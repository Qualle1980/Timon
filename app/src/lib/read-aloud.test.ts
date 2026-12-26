import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReadAloud, fetchPieceFromDaemon, htmlToSpeechInput, markdownToSpeech, splitForSpeech, webAudioPlayer, type ReadAloudDeps } from './read-aloud';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
async function settle() { for (let i = 0; i < 8; i += 1) await tick(); }

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** A fake voice: fetches and playback are held until the test releases them. */
function fakeDeps() {
  const log: string[] = [];
  const fetches: Array<{ text: string; signal: AbortSignal; d: Deferred<ArrayBuffer> }> = [];
  const plays: Array<{ d: Deferred<void>; onStart: () => void }> = [];
  const browser: string[] = [];
  const deps: ReadAloudDeps = {
    fetchPiece: (text, signal) => {
      const d = deferred<ArrayBuffer>();
      fetches.push({ text, signal, d });
      log.push(`fetch ${fetches.length - 1}`);
      signal.addEventListener('abort', () => d.reject(new Error('aborted')));
      return d.promise;
    },
    play: (_wav, onStart) => { const d = deferred<void>(); plays.push({ d, onStart }); log.push(`play ${plays.length - 1}`); return d.promise; },
    stopPlayback: () => { log.push('stopPlayback'); },
    speakBrowser: async (text) => { browser.push(text); },
    cancelBrowser: () => { log.push('cancelBrowser'); },
  };
  return { deps, log, fetches, plays, browser };
}

const LONG = Array.from({ length: 30 }, (_, i) => `Das ist Satz Nummer ${i + 1} und er ist ein wenig l\u00e4nger.`).join(' ');

test('splitting: a short first piece, small later ones, always at sentence ends', () => {
  const pieces = splitForSpeech(LONG);
  assert.ok(pieces.length >= 3);
  assert.ok(pieces[0]!.length <= 150);
  for (const p of pieces.slice(1)) assert.ok(p.length <= 240);
  for (const p of pieces) assert.match(p, /[.!?]$/);
  assert.equal(pieces.join(' '), LONG);
  // One sentence longer than the limit is cut at a space, not inside a word.
  const words = Array.from({ length: 80 }, () => 'wort').join(' ');
  const cut = splitForSpeech(`${words}.`);
  assert.ok(cut.every((p) => p.length <= 150 || cut.indexOf(p) > 0));
  assert.equal(cut.join(' '), `${words}.`);
  assert.deepEqual(splitForSpeech('   '), []);
});

test('speech text: markdown symbols, code blocks, URLs and tables become natural speech', () => {
  const md = '# Titel\n\n**Wichtig:** siehe [die Seite](https://example.com/x) oder https://example.com/y\n\n```ts\nconst a = 1;\n```\n\n| Name | Wert |\n|---|---|\n| A | 1 |\n\n- Punkt eins\n- `code` zwei';
  const out = markdownToSpeech(md, { code: 'Codeblock.', table: 'Tabelle.', link: 'Link' });
  assert.equal(out, 'Titel. Wichtig: siehe die Seite oder Link. Codeblock. Name, Wert. A, 1. Punkt eins. code zwei.');
  assert.ok(!/[*#`|]|https?:/.test(out));
  const html = '<p>Hallo &amp; willkommen</p><pre><code>x = 1</code></pre><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table><p>Ende</p>';
  assert.equal(htmlToSpeechInput(html, { code: 'Codeblock.', table: 'Tabelle.', link: 'Link' }), 'Hallo & willkommen. Codeblock. Tabelle. A, B. 1, 2. Ende.');
});

test('nothing is fetched until a reading starts', async () => {
  const f = fakeDeps();
  createReadAloud(f.deps);
  await settle();
  assert.equal(f.fetches.length, 0);
});

test('pieces: loading until the first sound; three are asked for at the click, more as they arrive, all queued at once', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  const total = splitForSpeech(LONG).length;
  assert.ok(total >= 4);
  reader.start(LONG);
  await settle();
  assert.equal(reader.state, 'loading');
  assert.equal(f.fetches.length, 3);
  f.fetches[0]!.d.resolve(new ArrayBuffer(8));
  await settle();
  assert.equal(f.plays.length, 1);
  assert.equal(f.fetches.length, 4);
  assert.equal(reader.state, 'loading');
  f.plays[0]!.onStart();
  assert.equal(reader.state, 'speaking');
  // Piece 1 arrives while 0 still plays: queued at once (gapless), and the one after is asked for.
  f.fetches[1]!.d.resolve(new ArrayBuffer(8));
  await settle();
  assert.equal(f.plays.length, 2);
  assert.equal(f.fetches.length, Math.min(5, total));
  for (let i = 2; i < total; i += 1) {
    f.fetches[i]!.d.resolve(new ArrayBuffer(8));
    await settle();
    // What has been heard lets the making go on.
    f.plays[i - 2]!.d.resolve();
    await settle();
  }
  assert.equal(f.plays.length, total);
  assert.equal(f.fetches.length, total);
  for (const p of f.plays) { p.d.resolve(); await settle(); }
  assert.equal(reader.state, 'idle');
  assert.equal(reader.usedFallback, false);
  assert.deepEqual(f.browser, []);
});

test('the audio device is prepared synchronously inside start (the click), before any fetch answers', () => {
  const f = fakeDeps();
  let prepared = 0;
  const reader = createReadAloud({ ...f.deps, prepare: () => { prepared += 1; } });
  reader.start('Ein Satz.');
  assert.equal(prepared, 1);
  reader.stop();
});

test('stop works at once: aborts the pending fetch, stops the sound, ends the state', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  reader.start(LONG);
  await settle();
  f.fetches[0]!.d.resolve(new ArrayBuffer(8));
  await settle();
  f.plays[0]!.onStart();
  const pending = f.fetches[1]!;
  reader.stop();
  assert.equal(reader.state, 'idle');
  assert.equal(pending.signal.aborted, true);
  assert.ok(f.log.includes('stopPlayback') && f.log.includes('cancelBrowser'));
  await settle();
  // Nothing more is fetched or spoken after the stop.
  assert.equal(f.fetches.length, 4);
  assert.deepEqual(f.browser, []);
  assert.equal(reader.state, 'idle');
});

test('fallback: a piece that finally fails hands the rest of the text to the browser voice and says so', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  const pieces = splitForSpeech(LONG);
  reader.start(LONG);
  await settle();
  f.fetches[0]!.d.resolve(new ArrayBuffer(8));
  await settle();
  f.plays[0]!.onStart();
  f.fetches[1]!.d.reject(new Error('gemini_live_incomplete'));
  await settle();
  // The first piece is still playing: the browser voice waits for it.
  assert.deepEqual(f.browser, []);
  f.plays[0]!.d.resolve();
  await settle();
  assert.deepEqual(f.browser, [pieces.slice(1).join(' ')]);
  assert.equal(reader.usedFallback, true);
  assert.equal(reader.state, 'idle');
});

test('fallback: Gemini off or without key (the first piece fails) reads the whole text with the browser voice', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  reader.start('Ein kurzer Text. Noch einer.');
  await settle();
  f.fetches[0]!.d.reject(new Error('read-aloud 409'));
  await settle();
  assert.deepEqual(f.browser, ['Ein kurzer Text. Noch einer.']);
  assert.equal(reader.usedFallback, true);
  assert.equal(reader.state, 'idle');
});

test('fallback never repeats or skips: a piece that cannot play is spoken by the browser, those heard before are not', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  const pieces = splitForSpeech(LONG);
  reader.start(LONG);
  await settle();
  f.fetches[0]!.d.resolve(new ArrayBuffer(8));
  await settle();
  f.fetches[1]!.d.resolve(new ArrayBuffer(8));
  await settle();
  f.plays[0]!.onStart();
  f.plays[0]!.d.resolve();
  f.plays[1]!.d.reject(new Error('decode'));
  await settle();
  assert.deepEqual(f.browser, [pieces.slice(1).join(' ')]);
  assert.equal(reader.usedFallback, true);
});

test('fallback: the last piece failing to play is not lost', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  reader.start('Erster Satz. Zweiter Satz.');
  await settle();
  const pieces = splitForSpeech('Erster Satz. Zweiter Satz.');
  assert.equal(pieces.length, 1);
  f.fetches[0]!.d.resolve(new ArrayBuffer(8));
  await settle();
  f.plays[0]!.d.reject(new Error('decode'));
  await settle();
  assert.deepEqual(f.browser, ['Erster Satz. Zweiter Satz.']);
});

/** A fake audio device: each decode is held until the test releases it; `started` lists the durations in start order. */
function fakeAudio() {
  const decodes: Array<Deferred<{ duration: number }>> = [];
  const started: Array<{ duration: number; at: number }> = [];
  class FakeContext {
    state = 'running';
    currentTime = 0;
    destination = {};
    resume() { return Promise.resolve(); }
    decodeAudioData() { const d = deferred<{ duration: number }>(); decodes.push(d); return d.promise; }
    createBufferSource() {
      return {
        buffer: { duration: 0 },
        onended: null,
        connect() { /* no device */ },
        start(at: number) { started.push({ duration: this.buffer.duration, at }); },
        stop() { /* no device */ },
      };
    }
  }
  return { decodes, started, create: () => new FakeContext() as unknown as AudioContext };
}

test('player: a short piece never overtakes the longer one before it', async () => {
  const audio = fakeAudio();
  const player = webAudioPlayer(audio.create);
  void player.play(new ArrayBuffer(8), () => undefined);
  void player.play(new ArrayBuffer(8), () => undefined);
  await settle();
  // The second piece is ready first wherever the player decodes both at once.
  audio.decodes[1]?.resolve({ duration: 2 });
  await settle();
  audio.decodes[0]!.resolve({ duration: 40 });
  await settle();
  audio.decodes[1]!.resolve({ duration: 2 });
  await settle();
  assert.deepEqual(audio.started.map((s) => s.duration), [40, 2]);
  assert.ok(audio.started[1]!.at >= audio.started[0]!.at + 40);
});

test('player: a stop while a piece is decoded keeps it silent, and the next reading plays', async () => {
  const audio = fakeAudio();
  const player = webAudioPlayer(audio.create);
  const cut = [player.play(new ArrayBuffer(8), () => undefined), player.play(new ArrayBuffer(8), () => undefined)];
  await settle();
  player.stopPlayback();
  audio.decodes[0]!.resolve({ duration: 40 });
  // Both settle: the one being decoded and the one waiting behind it.
  await Promise.all(cut);
  assert.equal(audio.started.length, 0);
  void player.play(new ArrayBuffer(8), () => undefined);
  await settle();
  audio.decodes[1]!.resolve({ duration: 3 });
  await settle();
  assert.deepEqual(audio.started.map((s) => s.duration), [3]);
});

const BRIEFING = `Guten Morgen, Boss. ${Array.from({ length: 30 }, (_, i) => `Das ist Satz Nummer ${i + 1} und er ist ein wenig l\u00e4nger.`).join(' ')}`;

/**
 * Reads `text` on a fake clock: making a piece takes longer the longer it is, one piece (the one
 * holding `slow`) takes three times as long, as after a rejected try. Returns the longest silence
 * between the first and the last sound.
 */
async function longestSilence(text: string, slow: string): Promise<number> {
  let now = 0;
  const timers: Array<{ at: number; run: () => void }> = [];
  const at = (time: number, run: () => void) => { timers.push({ at: time, run }); };
  let playedUntil: number | null = null;
  let longest = 0;
  const reader = createReadAloud({
    fetchPiece: (piece) => new Promise<ArrayBuffer>((resolve) => {
      const ms = (1500 + piece.length * 30) * (piece.includes(slow) ? 3 : 1);
      at(now + ms, () => resolve(new ArrayBuffer(piece.length)));
    }),
    play: (wav) => {
      const startAt = Math.max(now, playedUntil ?? now);
      if (playedUntil !== null) longest = Math.max(longest, startAt - playedUntil);
      playedUntil = startAt + wav.byteLength * 65;
      const end = playedUntil;
      return new Promise<void>((resolve) => { at(end, resolve); });
    },
    stopPlayback: () => undefined,
    speakBrowser: async () => undefined,
    cancelBrowser: () => undefined,
  });
  reader.start(text);
  await settle();
  while (timers.length > 0) {
    timers.sort((a, b) => a.at - b.at);
    const timer = timers.shift()!;
    now = timer.at;
    timer.run();
    await settle();
  }
  assert.equal(reader.state, 'idle');
  assert.equal(reader.usedFallback, false);
  return longest;
}

test('BUG 2026-12-22: no long silence after the first sentence, even when one piece is slow to make', async () => {
  const silence = await longestSilence(BRIEFING, 'Satz Nummer 8 ');
  assert.ok(silence <= 3000, `silent for ${silence} ms`);
});

test('splitting: the greeting goes first, the rest comes in small pieces without tiny fragments', () => {
  const pieces = splitForSpeech(BRIEFING);
  assert.ok(pieces[0]!.startsWith('Guten Morgen, Boss.') && pieces[0]!.length <= 60);
  assert.ok(pieces[1]!.length <= 120);
  for (const p of pieces.slice(2)) assert.ok(p.length <= 240, p);
  for (const p of pieces.slice(1, -1)) assert.ok(p.length >= 40, p);
  assert.equal(pieces.join(' '), BRIEFING);
  const long = 'Heute steht im Plan, dass wir die Bilder sortieren, die alten Videos in den Papierkorb legen und danach gemeinsam die Rangliste ansehen.';
  const mixed = `Hallo. ${long} Gut. ${long} Ja.`;
  const cut = splitForSpeech(mixed);
  assert.equal(cut.join(' '), mixed);
  assert.equal(cut[0], 'Hallo.');
  for (const p of cut.slice(1)) assert.ok(p.length >= 40, p);
});

test('fetch ahead: several pieces at the click, never more than three in the making, never far ahead of the sound', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  const pieces = splitForSpeech(BRIEFING);
  assert.ok(pieces.length >= 8);
  reader.start(BRIEFING);
  await settle();
  assert.equal(f.fetches.length, 3);
  // Answers out of order: the sound keeps the order of the text.
  f.fetches[1]!.d.resolve(new ArrayBuffer(8));
  await settle();
  assert.equal(f.plays.length, 0);
  assert.equal(f.fetches.length, 4);
  for (let i = 0; i < f.fetches.length; i += 1) { f.fetches[i]!.d.resolve(new ArrayBuffer(8)); await settle(); }
  // Nothing has ended yet, so the making stops a few pieces ahead instead of racing through the text.
  assert.equal(f.fetches.length, 5);
  assert.deepEqual(f.fetches.map((x) => x.text), pieces.slice(0, 5));
  f.plays[0]!.d.resolve();
  await settle();
  assert.equal(f.fetches.length, 6);
  reader.stop();
  await settle();
  assert.equal(f.fetches.length, 6);
  assert.equal(f.fetches[5]!.signal.aborted, true);
});

test('fallback: the pieces still being made are given up when the browser voice takes over', async () => {
  const f = fakeDeps();
  const reader = createReadAloud(f.deps);
  reader.start(BRIEFING);
  await settle();
  f.fetches[0]!.d.reject(new Error('read-aloud 502'));
  await settle();
  assert.deepEqual(f.browser, [splitForSpeech(BRIEFING).join(' ')]);
  assert.equal(f.fetches.length, 3);
  assert.ok(f.fetches.every((x) => x.signal.aborted));
});

test('a piece Google did not finish is asked for once more, any other refusal is not', async () => {
  const run = async (statuses: number[]) => {
    let asked = 0;
    const get = (async () => new Response(new ArrayBuffer(4), { status: statuses[asked++] })) as typeof fetch;
    const ok = await fetchPieceFromDaemon('Guten Morgen.', new AbortController().signal, get).then(() => true, () => false);
    return { ok, asked };
  };
  assert.deepEqual(await run([502, 200]), { ok: true, asked: 2 });
  assert.deepEqual(await run([502, 502]), { ok: false, asked: 2 });
  assert.deepEqual(await run([429]), { ok: false, asked: 1 });
});
