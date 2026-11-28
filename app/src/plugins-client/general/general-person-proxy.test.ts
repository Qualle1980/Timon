import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(process.cwd(), 'src', 'app', 'api', 'ui', 'general');

test('p13s7codex4 M4: each General read forwards the page person to the daemon', () => {
  for (const file of ['state/route.ts', 'plans/route.ts', 'plans/[id]/route.ts', 'turns/[id]/route.ts', 'stream/route.ts']) {
    const src = readFileSync(join(dir, file), 'utf8');
    assert.match(src, /personQuery\(/, `wrong: ${file} drops ?person=, the daemon cannot bind the answer`);
  }
});

test('p13s7codex4: the page leaves on another person instead of resetting in place', () => {
  const src = readFileSync(join(process.cwd(), 'src', 'plugins-client', 'general', 'general-page.tsx'), 'utf8');
  assert.match(src, /window\.location\.reload\(\)/);
  assert.doesNotMatch(src, /adoptPerson/, 'the in-place reset is gone');
  assert.match(src, /GENERAL_HELLO_KIND/, 'the stream hello is checked');
});
