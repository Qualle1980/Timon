/**
 * Distribution brand gate (P18.4): a tree that still carries the protected
 * upstream trademarks, or that ships a third-party asset without a notice,
 * must refuse to be distributed.
 *
 * Collected by orchestrator's `../scripts/*.test.mjs`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRAND_SOURCE,
  LOGO_PATHS,
  NOTICES_FILE,
  PROTECTED_DOMAIN,
  PROTECTED_DISPLAY_NAME,
  PROTECTED_MASCOT,
  SHIPPED_ASSETS,
  checkDistributionBrand,
  parseBrandSource,
  reasonsForTree,
} from './check-distribution-brand.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'check-distribution-brand.mjs');

const REBRANDED_BRAND = `export const BRAND = Object.freeze({
  displayName: 'Riverboat',
  id: 'riverboat',
  cliName: 'riverboat',
  domain: 'example.invalid',
  npmScope: '@riverboat',
  sdkPackage: '@riverboat/sdk',
  manifestKey: 'riverboat',
  mascot: 'otter',
});
`;

const NOTICES_WITH_ASSETS = `# Third-party notices

| Path | Component | Licence | Notice |
|---|---|---|---|
| \`app/src/vendor/vault-graph/\` | Sigma.js | MIT | note |
| \`app/src/styles/fonts/SymbolsNerdFontMono-Regular.woff2\` | Nerd Font | MIT | note |
| \`app/src/styles/fonts/InterVariable.woff2\` | Inter | OFL-1.1 | note |
`;

function scratch() {
  return mkdtempSync(join(tmpdir(), 'dist-brand-'));
}

function writeTree(dir, {
  brand = REBRANDED_BRAND,
  notices = NOTICES_WITH_ASSETS,
  logos = false,
  assets = true,
  brandMode = 'file',
  noticesMode = 'file',
} = {}) {
  mkdirSync(join(dir, 'orchestrator', 'src'), { recursive: true });
  mkdirSync(join(dir, 'app', 'public'), { recursive: true });
  mkdirSync(join(dir, 'app', 'src', 'styles', 'fonts'), { recursive: true });
  mkdirSync(join(dir, 'app', 'src', 'vendor', 'vault-graph'), { recursive: true });
  mkdirSync(join(dir, 'desktop', 'assets', 'tray'), { recursive: true });
  mkdirSync(join(dir, '.github', 'assets'), { recursive: true });

  if (brandMode === 'file') writeFileSync(join(dir, BRAND_SOURCE), brand);
  else if (brandMode === 'unreadable') {
    writeFileSync(join(dir, BRAND_SOURCE), brand);
    try { chmodSync(join(dir, BRAND_SOURCE), 0); } catch { /* Windows may ignore */ }
  }

  if (noticesMode === 'file') writeFileSync(join(dir, NOTICES_FILE), notices);
  else if (noticesMode === 'unreadable') {
    writeFileSync(join(dir, NOTICES_FILE), notices);
    try { chmodSync(join(dir, NOTICES_FILE), 0); } catch { /* Windows may ignore */ }
  }

  if (logos) {
    for (const rel of LOGO_PATHS) {
      const src = join(ROOT, rel);
      try {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        copyFileSync(src, join(dir, rel));
      } catch {
        writeFileSync(join(dir, rel), `upstream-logo:${rel}`);
      }
    }
  }

  if (assets) {
    writeFileSync(join(dir, 'app/src/styles/fonts/SymbolsNerdFontMono-Regular.woff2'), 'font');
    writeFileSync(join(dir, 'app/src/styles/fonts/InterVariable.woff2'), 'font');
    writeFileSync(join(dir, 'app/src/vendor/vault-graph/NOTICE.md'), 'mit');
  }
  return dir;
}

test('parseBrandSource reads the frozen BRAND fields', () => {
  const brand = parseBrandSource(readFileSync(join(ROOT, BRAND_SOURCE), 'utf8'));
  assert.equal(brand.displayName, PROTECTED_DISPLAY_NAME);
  assert.equal(brand.mascot, PROTECTED_MASCOT);
  assert.equal(brand.domain, PROTECTED_DOMAIN);
});

test('parseBrandSource fails closed on unreadable or incomplete source', () => {
  assert.throws(() => parseBrandSource(''), /brand/i);
  assert.throws(() => parseBrandSource('export const BRAND = {};'), /displayName|brand/i);
  assert.throws(() => parseBrandSource('not typescript'), /brand/i);
});

test('this checkout still carries the protected upstream brand and must refuse distribution', () => {
  const { ok, reasons } = checkDistributionBrand(ROOT);
  assert.equal(ok, false);
  assert.ok(reasons.length >= 1, 'lists every reason');
  const text = reasons.join('\n');
  assert.match(text, /Timon|TRADEMARKS|LICENSING|rebrand|distribute/i);
  assert.match(text, new RegExp(PROTECTED_DISPLAY_NAME));
});

test('a rebranded tree with notices and no upstream logos may be distributed', () => {
  const dir = scratch();
  try {
    writeTree(dir, { logos: false, assets: true });
    // Replace logo paths with different bytes so upstream hashes do not match.
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-artwork-${rel}`);
    }
    const { ok, reasons } = checkDistributionBrand(dir);
    assert.deepEqual(reasons, [], reasons.join('\n'));
    assert.equal(ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('each protected brand field is reported on its own when still upstream', () => {
  const dir = scratch();
  try {
    writeTree(dir, {
      brand: `export const BRAND = Object.freeze({
  displayName: '${PROTECTED_DISPLAY_NAME}',
  id: 'riverboat',
  cliName: 'riverboat',
  domain: 'example.invalid',
  npmScope: '@riverboat',
  sdkPackage: '@riverboat/sdk',
  manifestKey: 'riverboat',
  mascot: 'otter',
});
`,
      logos: false,
    });
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-${rel}`);
    }
    const reasons = reasonsForTree(dir);
    assert.ok(reasons.some((r) => r.includes(PROTECTED_DISPLAY_NAME) && /TRADEMARKS|LICENSING/i.test(r)));
    assert.ok(!reasons.some((r) => r.includes(PROTECTED_MASCOT) && /mascot/i.test(r)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upstream logo bytes at a known path are refused', () => {
  const dir = scratch();
  try {
    writeTree(dir, { logos: false });
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-${rel}`);
    }
    // Plant one real upstream logo.
    const logo = LOGO_PATHS[0];
    copyFileSync(join(ROOT, logo), join(dir, logo));
    const reasons = reasonsForTree(dir);
    assert.ok(reasons.some((r) => r.includes(logo) && /logo|TRADEMARKS/i.test(r)), reasons.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing THIRD_PARTY_NOTICES.md is refused', () => {
  const dir = scratch();
  try {
    writeTree(dir, { noticesMode: 'absent', logos: false });
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-${rel}`);
    }
    const reasons = reasonsForTree(dir);
    assert.ok(reasons.some((r) => /THIRD_PARTY_NOTICES/i.test(r) && /missing/i.test(r)), reasons.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a shipped asset without a notices entry is refused', () => {
  const dir = scratch();
  try {
    writeTree(dir, {
      notices: '# Third-party notices\n\nNothing listed.\n',
      logos: false,
      assets: true,
    });
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-${rel}`);
    }
    const reasons = reasonsForTree(dir);
    for (const asset of SHIPPED_ASSETS) {
      assert.ok(reasons.some((r) => r.includes(asset)), `missing reason for ${asset}: ${reasons.join('\n')}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unreadable brand source fails closed', () => {
  const dir = scratch();
  try {
    writeTree(dir, { brandMode: 'absent', logos: false });
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-${rel}`);
    }
    const { ok, reasons } = checkDistributionBrand(dir);
    assert.equal(ok, false);
    assert.ok(reasons.some((r) => /brand|unreadable|missing/i.test(r)), reasons.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unreadable notices file fails closed', () => {
  const dir = scratch();
  try {
    writeTree(dir, { noticesMode: 'absent', logos: false, assets: false });
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-${rel}`);
    }
    // No shipped assets on disk, but notices file itself is missing → fail.
    const { ok, reasons } = checkDistributionBrand(dir);
    assert.equal(ok, false);
    assert.ok(reasons.some((r) => /THIRD_PARTY_NOTICES/i.test(r)), reasons.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the CLI exits 1, lists every reason, and offers no bypass flag', () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.doesNotMatch(`${help.stdout}${help.stderr}`, /--force|--bypass|--skip/i);

  const run = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const out = `${run.stdout}${run.stderr}`;
  assert.match(out, /cannot be distributed|must not be distributed|refuses distribution/i);
  assert.match(out, /TRADEMARKS\.md|LICENSING\.md/);
  assert.doesNotMatch(out, /--force|--bypass/);
});

test('the CLI accepts an explicit tree root for fixtures', () => {
  const dir = scratch();
  try {
    writeTree(dir, { logos: false });
    for (const rel of LOGO_PATHS) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), `fork-${rel}`);
    }
    const run = spawnSync(process.execPath, [SCRIPT, '--root', dir], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(`${run.stdout}${run.stderr}`, /ok|may be distributed/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a name that only adds to the protected one, or changes its case, is refused', () => {
  for (const name of ['Timon Plus', 'TIMON', 'MyTimon']) {
    const dir = scratch();
    try {
      writeTree(dir, { brand: REBRANDED_BRAND.replace("'Riverboat'", `'${name}'`) });
      assert.ok(reasonsForTree(dir).some((r) => r.startsWith('displayName')), name);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('the names of the desktop package are read too', () => {
  const dir = scratch();
  try {
    writeTree(dir);
    writeFileSync(join(dir, 'desktop', 'electron-builder.yml'), 'appId: com.timon.desktop\r\nproductName: Riverboat\r\n');
    assert.deepEqual(reasonsForTree(dir).map((r) => r.split(' ')[0]), ['desktop/electron-builder.yml:1']);
    const refused = [
      'productName: >\n  Timon\n', 'productName: >\n  tiMon\n', 'productName: "River # Timon"\n', 'productName: A\nappId : com.timon.desktop\n', 'productName: A\ncopyright : Timon\n',
      'productName: A\nproductName: Timon\n', 'productName: A\nlinux:\n  desktop:\n    Comment: Timon desktop client\n',
    ];
    for (const yml of refused) {
      writeFileSync(join(dir, 'desktop', 'electron-builder.yml'), yml);
      assert.notEqual(reasonsForTree(dir).length, 0, yml);
    }
    const allowed = ['productName: Riverboat # was Timon\n', '# Timon\nproductName: Riverboat\ncopyright: 2026 Riverboat. Not affiliated with Timon.\n'];
    for (const yml of allowed) {
      writeFileSync(join(dir, 'desktop', 'electron-builder.yml'), yml);
      assert.deepEqual(reasonsForTree(dir), [], yml);
    }
    writeFileSync(join(dir, 'desktop', 'package.json'), JSON.stringify({ name: 'timon-desktop', author: { name: 'Timon' } }));
    assert.match(reasonsForTree(dir).join(), /author "Timon"/);
    writeFileSync(join(dir, 'desktop', 'package.json'), JSON.stringify({ name: 'Timon', author: 'Riverboat' }));
    assert.match(reasonsForTree(dir).join(), /name "Timon"/);
    writeFileSync(join(dir, 'desktop', 'package.json'), '{');
    assert.match(reasonsForTree(dir).join(), /package\.json.*fail closed/);
    rmSync(join(dir, 'desktop', 'package.json'));
    writeFileSync(join(dir, 'desktop', 'electron-builder.yml'), 'directories: {}\n');
    assert.match(reasonsForTree(dir).join(), /no productName: fail closed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an upstream SVG is recognised whatever its line endings', () => {
  const dir = scratch();
  try {
    writeTree(dir);
    const svg = readFileSync(join(ROOT, 'app/public/icon.svg'), 'utf8').replace(/\r\n/g, '\n');
    for (const text of [svg, svg.replace(/\n/g, '\r\n'), svg.replace(/\n/g, '\r'), `\uFEFF${svg}`]) {
      writeFileSync(join(dir, 'app', 'public', 'icon.svg'), text);
      assert.ok(reasonsForTree(dir).some((r) => r.includes('icon.svg')));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a comment neither hides the protected name nor refuses a rebranded tree', () => {
  const dir = scratch();
  try {
    writeTree(dir, { brand: `// displayName: 'Riverboat'\n${REBRANDED_BRAND.replace("'Riverboat'", "'Timon'")}` });
    assert.ok(reasonsForTree(dir).some((r) => r.startsWith('displayName')));
    writeTree(dir, { brand: `/* displayName: 'Timon' */\n// mascot: 'suricate'\n${REBRANDED_BRAND}` });
    assert.deepEqual(reasonsForTree(dir), []);
    const glued = (name) => `const see = "https://x.invalid"// displayName: '${name}'\n`;
    writeTree(dir, { brand: `${glued('Timon')}${REBRANDED_BRAND}` });
    assert.deepEqual(reasonsForTree(dir), []);
    writeTree(dir, { brand: `${glued('Riverboat')}${REBRANDED_BRAND.replace("'Riverboat'", "'Timon'")}` });
    assert.ok(reasonsForTree(dir).some((r) => r.startsWith('displayName')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the brand copy of the interface must be rebranded too', () => {
  const dir = scratch();
  try {
    writeTree(dir);
    mkdirSync(join(dir, 'app', 'src', 'lib'), { recursive: true });
    const file = join(dir, 'app', 'src', 'lib', 'brand.ts');
    writeFileSync(file, "export const BRAND = { displayName: 'Timon' };\n");
    assert.ok(reasonsForTree(dir).some((r) => r.includes('app/src/lib/brand.ts')));
    writeFileSync(file, "export const BRAND = { displayName: 'Riverboat' };\n");
    assert.deepEqual(reasonsForTree(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
