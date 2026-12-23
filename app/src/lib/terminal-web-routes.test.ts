/**
 * Every terminal address the interface asks for has its route in the app. A
 * missing one answers 404, which the client reads as "feature off": the
 * assistant's button once stayed invisible that way with every test green.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('..', import.meta.url));

test('every terminal address the client asks for has a route', () => {
  const source = readFileSync(join(SRC, 'lib', 'terminal-web.ts'), 'utf8');
  const addresses = [...source.matchAll(/['"`/](api\/ui\/terminal[^'"`?]*)['"`?]/g)]
    .map((m) => m[1]!.replace(/\$\{[^}]*\}/g, '[id]'))
    // The stream is upgraded by the app server itself, not by a route file.
    .filter((address) => !address.endsWith('/ws'));
  assert.ok(addresses.includes('api/ui/terminal/web/assistant'), 'the scan reads the addresses');
  for (const address of addresses) {
    assert.ok(existsSync(join(SRC, 'app', ...address.split('/'), 'route.ts')), `no route for /${address}`);
  }
});
