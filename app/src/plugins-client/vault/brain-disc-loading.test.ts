import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'brain-disc.tsx'), 'utf8');

test('the Brain disc says it is loading at once, before the fetch returns', () => {
  assert.match(src, /useState\(true\)/);
  assert.match(src, /data-brain-loading/);
  assert.match(src, /vault\.loadingDisc/);
  assert.match(src, /loadVaultGraphLibs/);
  assert.match(src, /libsPromise/);
});
