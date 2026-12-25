/**
 * Web links in the terminal, found in a real xterm buffer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { openWebLink, webLinksAt } from './terminal-links';

const { Terminal } = createRequire(import.meta.url)('@xterm/xterm') as typeof import('@xterm/xterm');

async function linksOn(output: string, row = 1, cols = 80) {
  const term = new Terminal({ cols, rows: 10, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(output, resolve));
  const links = webLinksAt(term.buffer.active, row);
  term.dispose();
  return links;
}

const texts = async (output: string) => (await linksOn(output)).map((link) => link.text);

test('an address is found without the punctuation, brackets or asterisks around it', async () => {
  const url = 'http://localhost:4480/rama-skin/de/';
  for (const output of [url, `see ${url}.`, `(${url})`, `**${url}**`, `[${url}], then`, `"${url}"!`, `│ ${url}│`]) {
    assert.deepEqual(await texts(output), [url], output);
  }
});

test('brackets the address opened itself stay', async () => {
  assert.deepEqual(await texts('(https://en.wikipedia.org/wiki/A_(b))'), ['https://en.wikipedia.org/wiki/A_(b)']);
  assert.deepEqual(await texts('http://[::1]:80/'), ['http://[::1]:80/']);
});

test('a markdown link gives both of its addresses', async () => {
  assert.deepEqual(await texts('[http://a.example](http://b.example)'), ['http://a.example', 'http://b.example']);
});

test('nothing but http and https is a link', async () => {
  assert.deepEqual(await texts('file:///etc/passwd javascript:alert(1) ftp://a.example http:// localhost:80'), []);
});

test('a wrapped address is whole from each of its rows', async () => {
  const output = 'go http://localhost:4480/rama-skin/de/ now';
  const expected = [{ text: 'http://localhost:4480/rama-skin/de/', range: { start: { x: 4, y: 1 }, end: { x: 18, y: 2 } } }];
  assert.deepEqual(await linksOn(output, 1, 20), expected);
  assert.deepEqual(await linksOn(output, 2, 20), expected);
  assert.deepEqual(await linksOn(output, 3, 20), []);
});

test('umlauts and wide characters before an address do not shift it', async () => {
  // A precomposed umlaut one column, "e" with a combining accent one column, "漢" two columns.
  const [link] = await linksOn('\u00fc e\u0301 漢 http://a.example/\u00fc');
  assert.deepEqual(link, { text: 'http://a.example/\u00fc', range: { start: { x: 8, y: 1 }, end: { x: 25, y: 1 } } });
});

test('only a plain left click on a web address opens it, without an opener', () => {
  const opened: unknown[][] = [];
  const before = globalThis.window;
  globalThis.window = { open: (...args: unknown[]) => { opened.push(args); return null; } } as unknown as typeof window;
  try {
    const left = { button: 0 } as MouseEvent;
    openWebLink({ button: 2 } as MouseEvent, 'http://a.example/', false);
    openWebLink(left, 'http://a.example/', true);
    openWebLink(left, 'file:///etc/passwd', false);
    openWebLink(left, 'javascript:alert(1)', false);
    openWebLink(left, 'http://localhost:4480/', false);
    assert.deepEqual(opened, [['http://localhost:4480/', '_blank', 'noopener,noreferrer']]);
  } finally {
    globalThis.window = before;
  }
});
