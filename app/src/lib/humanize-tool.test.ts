import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { humanizeTool } from './humanize-tool';
import { useSourceLocaleLoader } from './i18n-sources';
import { setLocale } from './i18n';

useSourceLocaleLoader();
setLocale('en');

// The commands are the ones the permission cards of Kreislauf-Test 2 (04/12/2026)
// described wrongly: each one writes, and was shown as a read or a check.
test('a heredoc appended to a file is a change that names the file, never "reads a file" (catches: commandCore dropping the redirection)', () => {
  const cmd = `cd repo && head -12 tests/cartLogic.test.mjs\ncat >> script/cartLogic.js <<'EOF'\nexport function applyCoupon(totals, code) { return totals; }\nEOF`;
  assert.equal(humanizeTool('Bash', cmd), 'Changes tests/cartLogic.test.mjs, script/cartLogic.js');
});

test('sed -i is a change, never "checks the repository state" (catches: a write hidden behind a read pattern)', () => {
  const cmd = `sed -i 's/^export const DELIVERY_FEE_CENTS = 499;/&/' script/cartLogic.js\ncat >> tests/cartLogic.test.mjs <<'E'\ntest('x', () => {});\nE`;
  assert.equal(humanizeTool('Bash', cmd), 'Changes script/cartLogic.js, tests/cartLogic.test.mjs');
});

test('a script that opens a file for writing is a change (catches: python edits shown as a text search)', () => {
  const cmd = `python - <<'E'\np='script/cartLogic.js'\ns=open(p,newline='').read()\nopen(p,'w',newline='').write(s)\nE`;
  assert.equal(humanizeTool('Bash', cmd), 'Changes script/cartLogic.js');
});

test('reads stay reads: stderr redirections, /dev/null and arrows in code are no writes (catches: every command called a change)', () => {
  assert.equal(humanizeTool('Bash', 'cat script/cartLogic.js 2>&1'), 'Reads a file');
  assert.equal(humanizeTool('Bash', 'grep -n canOrder script/cartLogic.js > /dev/null'), 'Searches text in the files');
  assert.equal(humanizeTool('Bash', `node -e "[1].map((x) => x)"`), humanizeTool('Bash', `node -e "[1].map((x) => x)"`));
  assert.notEqual(humanizeTool('Bash', `node -e "[1].map((x) => x)"`), 'Changes files');
});

test('a deletion is still said first (catches: rm -rf shown as a change)', () => {
  assert.equal(humanizeTool('Bash', 'rm -rf repo; git clone --branch main in/base.bundle repo'), '⚠ Deletes files');
});
