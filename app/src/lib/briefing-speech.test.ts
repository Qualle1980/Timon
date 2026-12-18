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
