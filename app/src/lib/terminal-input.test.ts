/**
 * Input cut for the daemon's limits, and the pictures a paste carries.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isTerminalReport, pastedFiles, readClipboard, splitTerminalInput, terminalImageProblem, terminalPath,
  TERMINAL_IMAGE_MAX_BYTES, TERMINAL_INPUT_CHUNK_CHARS,
} from './terminal-input';
import { holdCursorSteady } from './terminal-cursor';

test('a short input goes as it is', () => {
  assert.deepEqual(splitTerminalInput('ls\r'), ['ls\r']);
});

test('a large paste goes whole, in order, each piece within both limits of the daemon', () => {
  // ESC is the worst case once in JSON: six bytes a character.
  const paste = `\u001b[200~${'\u001b'.repeat(70_000)}${'ß€'.repeat(70_000)}\u001b[201~`;
  const chunks = splitTerminalInput(paste);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), paste);
  for (const data of chunks) {
    assert.ok(data.length > 0 && data.length <= 65_536);
    assert.ok(Buffer.byteLength(JSON.stringify({ type: 'input', data })) < 128 * 1024);
  }
});

test('a surrogate pair is never cut', () => {
  const text = `a${'😀'.repeat(TERMINAL_INPUT_CHUNK_CHARS)}`;
  const chunks = splitTerminalInput(text);
  assert.equal(chunks.join(''), text);
  for (const chunk of chunks) assert.ok(!/\p{Surrogate}/u.test(chunk), 'no half pair');
});

test('a bracketed paste marker is never cut', () => {
  for (let before = 0; before <= 8; before++) {
    const text = `${'x'.repeat(20 - before)}\u001b[201~tail`;
    const chunks = splitTerminalInput(text, 20);
    assert.equal(chunks.join(''), text);
    assert.equal(chunks.filter((c) => c.includes('\u001b[201~')).length, 1, `offset ${before}`);
  }
});

test('the terminal talking by itself is told from input', () => {
  for (const report of ['\u001b[I', '\u001b[O', '\u001b[<0;10;5M', '\u001b[?1;2c', '\u001b[12;40R']) {
    assert.equal(isTerminalReport(report), true, JSON.stringify(report));
  }
  for (const input of ['a', '\r', '\u0003', '\u001b', '\u001b[A', '\u001b[200~text\u001b[201~', 'hello']) {
    assert.equal(isTerminalReport(input), false, JSON.stringify(input));
  }
});

function transfer(text: string, ...types: string[]) {
  return { getData: () => text, files: types.map((type) => new File(['x'], 'f', { type })) };
}

test('a paste gives its files only when it holds no text', () => {
  assert.equal(pastedFiles(transfer('', 'image/png', 'application/pdf')).length, 2);
  assert.deepEqual(pastedFiles(transfer('words', 'image/png')), []);
  assert.deepEqual(pastedFiles(null), []);
});

test('a path with a space stays one word', () => {
  assert.equal(terminalPath('D:\\a\\offer.pdf'), 'D:\\a\\offer.pdf ');
  assert.equal(terminalPath('D:\\my files\\offer.pdf'), '"D:\\my files\\offer.pdf" ');
});

test('only the four formats up to 10 MB are sent', () => {
  assert.equal(terminalImageProblem({ type: 'image/png', size: 1 }), null);
  assert.equal(terminalImageProblem({ type: 'image/svg+xml', size: 1 }), 'unsupported');
  assert.equal(terminalImageProblem({ type: 'image/jpeg', size: TERMINAL_IMAGE_MAX_BYTES + 1 }), 'tooLarge');
});

test('the menu reads text first, then a picture, and falls back on readText', async () => {
  const image = new Blob(['i'], { type: 'image/png' });
  const item = (entries: Record<string, Blob>) => ({ types: Object.keys(entries), getType: async (t: string) => entries[t]! });
  const both = item({ 'text/plain': new Blob(['words']), 'image/png': image });
  assert.deepEqual(await readClipboard({ read: async () => [both] }), { text: 'words' });
  assert.deepEqual(await readClipboard({ read: async () => [item({ 'image/png': image })] }), { image });
  const refused = async () => { throw new Error('denied'); };
  assert.deepEqual(await readClipboard({ read: refused, readText: async () => 'kept' }), { text: 'kept' });
  assert.equal(await readClipboard({ readText: async () => '' }), null);
  await assert.rejects(readClipboard({ read: refused }));
});

test('a held cursor ignores the sequences that turn blinking on, and only those', () => {
  const handlers = new Map<string, (params: (number | number[])[]) => boolean>();
  holdCursorSteady({ registerCsiHandler: (id, callback) => handlers.set(id.final, callback) });
  const decset = handlers.get('h')!;
  assert.equal(decset([12]), true);
  assert.equal(decset([2004]), false, 'bracketed paste still reaches xterm');
  assert.equal(decset([12, 25]), false);
  const shape = handlers.get('q')!;
  assert.equal(shape([1]), true);
  assert.equal(shape([5]), true);
  assert.equal(shape([0]), false);
  assert.equal(shape([2]), false);
});
