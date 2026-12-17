import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The Brain view's links wear their source note's colour (one grey for all of them made the
 * whole picture grey). page.js needs WebGL to run, so this guards the wiring in the source:
 * the resting colour comes from the note's colour through the cached tint, the hover and dim
 * mixes start from it, and a theme read empties the cache.
 */
const source = readFileSync(new URL('../vendor/vault-graph/page.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('the resting link colour is the source note colour, thinned towards the surface', () => {
  assert.match(source, /var tint = edgeTintOf\(nodeColor\(graph\.source\(id\)\)\);\n\s+r\.color = tint;/);
  assert.match(source, /mixHex\(THEME\.surface, noteColor, THEME\.dark \? 0\.5 : 0\.42\)/);
  assert.doesNotMatch(source, /r\.color = THEME\.edge;/, 'no single grey for every link');
});

test('hover and dimming start from the tint, and the highlight colour stays', () => {
  assert.match(source, /mixHex\(tint, THEME\.edgeHi, ht\)/);
  assert.match(source, /mixHex\(tint, THEME\.dim, ht\)/);
});

test('a theme read recolours the links: the tint cache is emptied there, and only there', () => {
  const read = source.slice(source.indexOf('function readTheme()'), source.indexOf('readTheme();\n'));
  assert.match(read, /edgeTints = Object\.create\(null\);/);
  assert.equal((source.match(/edgeTints = Object\.create\(null\)/g) ?? []).length, 2, 'declared once, emptied once');
});
