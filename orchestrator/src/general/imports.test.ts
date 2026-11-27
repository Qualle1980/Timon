/**
 * Import guard (§0.1): production modules may only use node:crypto, node:net (isIP),
 * import type from ../backends/types.js, and same-folder imports.
 * Test files additionally may use node:test / node:assert/strict / node:fs / node:path / node:url
 * (required to run this suite; §0.1 mandates node:test + node:assert/strict).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));

const IMPORT_RE =
  /^\s*import\s+(?:type\s+)?(?:[^'"\n]+?\s+from\s+)?['"]([^'"]+)['"]/;

function isSameFolder(spec: string): boolean {
  return spec.startsWith('./') || spec.startsWith('.\\');
}

function isAllowed(spec: string, line: string, isTestFile: boolean): boolean {
  if (isSameFolder(spec)) return true;
  if (spec === 'node:crypto') return true;
  if (spec === 'node:net') {
    // Only isIP is allowed from node:net (§0.1).
    return /\bisIP\b/.test(line);
  }
  if (
    spec === '../backends/types.js' ||
    spec === '../backends/types'
  ) {
    return /^\s*import\s+type\b/.test(line);
  }
  if (isTestFile) {
    return (
      spec === 'node:test' ||
      spec === 'node:assert' ||
      spec === 'node:assert/strict' ||
      spec === 'node:fs' ||
      spec === 'node:path' ||
      spec === 'node:url'
    );
  }
  return false;
}

test('src/general imports stay within the §0.1 allowlist', () => {
  // Catches: a general module importing db/agent/dispatcher/settings/P15 or other node builtins.
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length > 0, 'expected .ts files in general/');

  const violations: string[] = [];
  for (const file of files) {
    const isTestFile = file.endsWith('.test.ts');
    const text = readFileSync(join(dir, file), 'utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const m = IMPORT_RE.exec(line);
      if (!m) continue;
      const spec = m[1]!;
      if (!isAllowed(spec, line, isTestFile)) {
        violations.push(`${file}:${i + 1}: ${line.trim()}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});
