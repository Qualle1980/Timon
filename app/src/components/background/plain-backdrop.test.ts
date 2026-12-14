import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { holdPlainBackdrop, PLAIN_BACKDROP_ATTRIBUTE } from './plain-backdrop';

test('the body stays plain while one page holds it, and is released once', async () => {
  const { JSDOM } = await import('jsdom');
  const { window } = new JSDOM('<body></body>');
  const body = window.document.body;
  const first = holdPlainBackdrop(body);
  const second = holdPlainBackdrop(body);
  assert.ok(body.hasAttribute(PLAIN_BACKDROP_ATTRIBUTE));
  first();
  first();
  assert.ok(body.hasAttribute(PLAIN_BACKDROP_ATTRIBUTE), 'the other page still holds it');
  second();
  assert.ok(!body.hasAttribute(PLAIN_BACKDROP_ATTRIBUTE));
  window.close();
});

test('the stylesheet hides only the pattern texture, not the colour or the photo', () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'styles', 'globals.css'), 'utf8');
  assert.match(css, /body\[data-plain-backdrop\] #timon-background \[data-background-mode="pattern"\] > svg \{ display: none; \}/);
});
