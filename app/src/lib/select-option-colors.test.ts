import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The open list of a native <select> is drawn by the system: on Windows it opened
// white while the options kept the theme's light text (the cockpit's project
// picker, 14/12/2026). The options take the app's menu surface.

const here = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.join(here, '..', 'styles/globals.css'), 'utf8');

test('select options use the menu surface and its text colour', () => {
  const rule = /select option, select optgroup \{([^}]*)\}/.exec(css);
  const body = rule?.[1] ?? '';
  assert.ok(rule, 'a rule for select options');
  assert.match(body, /background-color: hsl\(var\(--popover\)\)/);
  assert.match(body, /color: hsl\(var\(--popover-foreground\)\)/);
});

