import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPEECH_PIECE_MAX, speechPieces } from './briefing-speech';

test('speechPieces keeps every piece within the daemon limit and loses no word', () => {
  const sentence = 'The backup was written and checked to its end.';
  const text = Array.from({ length: 20 }, (_, i) => `${i}. ${sentence}`).join(' ');
  const pieces = speechPieces(text);
  assert.ok(pieces.length > 1);
  for (const p of pieces) assert.ok(p.length <= SPEECH_PIECE_MAX, p);
  assert.equal(pieces.join(' '), text);
});

test('speechPieces cuts at sentence ends when it can', () => {
  const pieces = speechPieces('First sentence. Second one!', 20);
  assert.deepEqual(pieces, ['First sentence.', 'Second one!']);
});

test('speechPieces splits a long sentence between words and a long word hard', () => {
  const long = 'word '.repeat(60).trim();
  for (const p of speechPieces(long, 50)) assert.ok(p.length <= 50);
  const hard = speechPieces('x'.repeat(120), 50);
  assert.deepEqual(hard.map((p) => p.length), [50, 50, 20]);
});

test('speechPieces gives nothing for blank text', () => {
  assert.deepEqual(speechPieces('   \n '), []);
});

test('a piece that fails half way is read on by the browser speech, not dropped', async () => {
  const { speakBriefing } = await import('./briefing-speech');
  const g = globalThis as Record<string, unknown>;
  const saved = { fetch: g.fetch, window: g.window, Audio: g.Audio, Utter: g.SpeechSynthesisUtterance };
  const spoken: string[] = [];
  let voiceCalls = 0;
  g.fetch = async (url: string) => {
    if (String(url).includes('status')) return new Response(JSON.stringify({ enabled: true, hasKey: true, voice: 'Kore' }));
    voiceCalls += 1;
    // The first piece is fine; the second one is refused.
    return voiceCalls === 1 ? new Response(new Blob(['wav'])) : new Response('{}', { status: 502 });
  };
  g.window = { speechSynthesis: { cancel() {}, getVoices: () => [], speak: (u: { text: string }) => { spoken.push(u.text); } } };
  g.SpeechSynthesisUtterance = class { lang = ''; voice = null; onend: unknown; onerror: unknown; constructor(public text: string) {} };
  g.Audio = class {
    listeners: Record<string, () => void> = {};
    addEventListener(name: string, fn: () => void) { this.listeners[name] = fn; }
    pause() {}
    play() { queueMicrotask(() => this.listeners.ended?.()); return Promise.resolve(); }
  };
  const url = URL as unknown as { createObjectURL: (b: Blob) => string; revokeObjectURL: (u: string) => void };
  const savedUrl = { c: url.createObjectURL, r: url.revokeObjectURL };
  url.createObjectURL = () => 'blob:x';
  url.revokeObjectURL = () => undefined;
  try {
    const text = `Guten Morgen. ${'Erster Teil mit Worten. '.repeat(7).trim()} Zweiter Teil ${'wird vom Browser gelesen. '.repeat(3).trim()}`;
    const handle = speakBriefing(text, 'de-DE');
    for (let i = 0; i < 100 && spoken.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(voiceCalls >= 2, true, 'a second piece was asked for');
    assert.equal(spoken.length, 1);
    assert.match(spoken[0]!, /Zweiter Teil/);
    assert.doesNotMatch(spoken[0]!, /^Guten Morgen/);
    handle.stop();
  } finally {
    Object.assign(g, { fetch: saved.fetch, window: saved.window, Audio: saved.Audio, SpeechSynthesisUtterance: saved.Utter });
    url.createObjectURL = savedUrl.c;
    url.revokeObjectURL = savedUrl.r;
  }
});
