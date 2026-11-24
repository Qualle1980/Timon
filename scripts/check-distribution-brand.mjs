#!/usr/bin/env node
/**
 * Distribution brand gate (P18.4).
 *
 * Decides whether THIS tree may be distributed as a product. The licences
 * cover the code; they do not grant the Timon name, logo or mascot
 * (LICENSING.md § Trademarks, TRADEMARKS.md: "A fork is welcome, under its
 * own name: change the name, the logo and the mascot before you distribute
 * it."). A checkout that still carries those marks, or that ships a
 * third-party asset without an entry in THIRD_PARTY_NOTICES.md, is refused.
 *
 * Check only: this script never renames the brand. There is no bypass flag.
 * A fork that has not been rebranded fails on purpose.
 *
 *   node scripts/check-distribution-brand.mjs [--root <dir>]
 *
 * Exit 0 when the tree may be distributed; exit 1 and list every reason
 * otherwise. Unreadable inputs fail closed.
 *
 * Not run by anything yet: the release workflow, the installers and RELEASING.md
 * are protected paths, so hooking it is the maintainer's decision. The technical
 * ids (`id`, `cliName`, npm scope) are not names of a product and stay as they are.
 * Not checked: text and drawings inside the source, such as the animated mascot.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BRAND_SOURCE = join('orchestrator', 'src', 'brand.ts');
export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.md';

/** Protected upstream trademarks (TRADEMARKS.md / LICENSING.md § Trademarks). */
export const PROTECTED_DISPLAY_NAME = 'Timon';
export const PROTECTED_MASCOT = 'suricate';
export const PROTECTED_DOMAIN = 'timon-ai.com';

/**
 * Product logo and banner files whose bytes, in this repository, are the
 * protected Timon marks. A fork must replace the artwork (different digest)
 * before distributing. Paths use forward slashes.
 */
export const UPSTREAM_LOGO_HASHES = Object.freeze({
  'app/public/icon.svg': '21ed70c1729080d580b481205fd931b3e33aab36199ad1b64e9c2ad539526f17',
  'app/public/icon-512.png': '64280b71e57aaba386dd2e12ed563aa395778243a8863c6c6b22d2944861e5b9',
  'app/public/icon-512-dark.png': '7710c8b4eccc968d9b601fb4250d1aba0d4017502a9aa29a4bbdc5e7d9bb97ae',
  'app/public/icon-192.png': '6df31cd887d46ed2e6f3b1ad18e599e38d4330c38822f0b7834d685772400763',
  'app/public/icon-192-dark.png': '4a5c04053c06a6b3a8776558d3efa3da19d43be72ec889a1b6239926d7c509f8',
  'app/public/apple-icon-180.png': '1ccb98eea12c05a330aa6fe9c6d8f5d40d332db01c76bbd1b021ceacb17da841',
  'app/public/apple-icon-180-dark.png': '3482252b7a5df17ea88a4a031658cebe6aa3fead6fa36f2af943a7d115a0f19f',
  'desktop/assets/tray/tray.png': 'a64f37f36054094dbc003ce32b7d979df00edbc74ad85f6f5a07ebe57dc1ddf5',
  'desktop/assets/tray/tray.ico': '682b57f7284aa5f5bc727bca25033ef3883afefa61d3451228a6382debec48e2',
  'desktop/assets/tray/tray@2x.png': 'e424089a0f54b07ebcf7b4195b0872cda2c229119eb6bcef1dad8ae73fdb5543',
  'desktop/assets/tray/trayTemplate.png': '86d2e4fe597708025a8d08748a4c8ad20326d34b13376c6042d97ed4187c9edf',
  'desktop/assets/tray/trayTemplate@2x.png': '2fa3aa73f0834b61a1bd38f46895baa9893e07870c3f41f988cbcf6a910865d8',
  '.github/assets/banner.png': 'c9a7b186deb69d2a1a77b3a056e4e6b2d5a7537d56373fe9d5ea7c4926adc87d',
});

export const LOGO_PATHS = Object.freeze(Object.keys(UPSTREAM_LOGO_HASHES));

/**
 * Third-party assets this gate can verify on disk. When the path exists, an
 * entry naming it must appear in THIRD_PARTY_NOTICES.md (LICENSING.md table).
 */
export const SHIPPED_ASSETS = Object.freeze([
  'app/src/vendor/vault-graph/',
  'app/src/styles/fonts/SymbolsNerdFontMono-Regular.woff2',
  'app/src/styles/fonts/InterVariable.woff2',
]);

const FIELD = (name) => new RegExp(`\\b${name}\\s*:\\s*['"]([^'"]+)['"]`);

/** Comments say nothing about the brand, in either direction. Strings are kept whole. */
function withoutComments(source) {
  return source.replace(/(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\/.*|\/\*[\s\S]*?\*\//g, (found, quote) => (quote ? found : ''));
}

/** Parse the frozen BRAND object from orchestrator/src/brand.ts source text. */
export function parseBrandSource(source) {
  if (typeof source !== 'string' || !source.trim()) {
    throw new Error('brand source is empty or unreadable');
  }
  if (!/\bBRAND\b/.test(source)) {
    throw new Error('brand source does not declare BRAND');
  }
  const code = withoutComments(source);
  const displayName = code.match(FIELD('displayName'))?.[1];
  const mascot = code.match(FIELD('mascot'))?.[1];
  const domain = code.match(FIELD('domain'))?.[1];
  const id = code.match(FIELD('id'))?.[1];
  const cliName = code.match(FIELD('cliName'))?.[1];
  if (!displayName || !mascot || !domain || !id || !cliName) {
    throw new Error('brand source is missing displayName, mascot, domain, id or cliName');
  }
  return { displayName, mascot, domain, id, cliName };
}

/** A name that contains the protected one, whatever its case, is not a name of its own.
 *  Saying that a fork is not affiliated with it is allowed. */
function carriesMark(value) {
  return value.replace(/not affiliated with timon\b/gi, '').toLowerCase().includes(PROTECTED_DISPLAY_NAME.toLowerCase());
}

/** A text file reads the same whatever line endings the checkout gave it. */
function sha256File(abs) {
  const bytes = readFileSync(abs);
  const same = abs.endsWith('.svg') ? Buffer.from(bytes.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')) : bytes;
  return createHash('sha256').update(same).digest('hex');
}

/** What the desktop package shows to people and to the system. */
export const DESKTOP_PACKAGING = 'desktop/electron-builder.yml';
export const DESKTOP_PACKAGE = 'desktop/package.json';
/** The copy of the brand the interface shows: it must move with BRAND_SOURCE. */
export const APP_BRAND_SOURCE = 'app/src/lib/brand.ts';

function desktopReasons(root) {
  const yml = join(root, ...DESKTOP_PACKAGING.split('/'));
  const pkg = join(root, ...DESKTOP_PACKAGE.split('/'));
  const reasons = [];
  if (existsSync(yml)) {
    try {
      const lines = readFileSync(yml, 'utf8').split(/\r\n?|\n/);
      if (!lines.some((line) => /^['"]?productName['"]?\s*:/.test(line))) reasons.push(`${DESKTOP_PACKAGING} has no productName: fail closed`);
      // Line by line, whatever the key: YAML has many ways to write one value. The
      // lower-case `timon-…` file and program names are technical, as `cliName` is.
      for (const [index, raw] of lines.entries()) {
        // A `#` next to a quote may belong to the value: the line is read whole.
        const line = /^\s*#/.test(raw) ? '' : /['"]/.test(raw) ? raw : raw.replace(/\s#.*$/, '');
        const name = carriesMark(line.replace(/\btimon-[a-z0-9-]+/g, ''));
        if (name) reasons.push(`${DESKTOP_PACKAGING}:${index + 1} still carries "${PROTECTED_DISPLAY_NAME}": ${line.trim()} (TRADEMARKS.md: change the name before you distribute)`);
      }
    } catch (error) {
      reasons.push(`cannot read ${DESKTOP_PACKAGING} (${error.message}): fail closed`);
    }
  }
  if (existsSync(pkg)) {
    try {
      const { name, author, productName, description } = JSON.parse(readFileSync(pkg, 'utf8'));
      for (const [field, value] of Object.entries({ author: typeof author === 'object' && author ? author.name : author, productName, description, name: typeof name === 'string' ? name.replace(/^timon-[a-z0-9-]+$/, '') : undefined })) {
        if (typeof value === 'string' && carriesMark(value)) reasons.push(`${field} "${value}" in ${DESKTOP_PACKAGE} still carries "${PROTECTED_DISPLAY_NAME}" (TRADEMARKS.md)`);
      }
    } catch (error) {
      reasons.push(`cannot read ${DESKTOP_PACKAGE} (${error.message}): fail closed`);
    }
  }
  return reasons;
}

/** The copy in the interface: any quoted value of a shown field. */
function appBrandReasons(root) {
  const abs = join(root, ...APP_BRAND_SOURCE.split('/'));
  if (!existsSync(abs)) return [];
  try {
    const source = withoutComments(readFileSync(abs, 'utf8'));
    const shown = [...source.matchAll(/\b(displayName|domain|mascot)\s*:\s*(['"`])(.*?)\2/g)];
    if (!shown.some((m) => m[1] === 'displayName')) return [`${APP_BRAND_SOURCE} has no displayName: fail closed`];
    return shown.filter((m) => carriesMark(m[3]) || m[3].toLowerCase().includes(PROTECTED_MASCOT))
      .map((m) => `${m[1]} "${m[3]}" in ${APP_BRAND_SOURCE} still carries the upstream brand (TRADEMARKS.md)`);
  } catch (error) {
    return [`cannot read ${APP_BRAND_SOURCE} (${error.message}): fail closed`];
  }
}

function readText(abs) {
  return readFileSync(abs, 'utf8');
}

function assetExists(root, rel) {
  const abs = join(root, ...rel.replace(/\/+$/, '').split('/'));
  if (!existsSync(abs)) return false;
  try {
    const st = statSync(abs);
    return rel.endsWith('/') ? st.isDirectory() : st.isFile();
  } catch {
    return false;
  }
}

/**
 * Every reason this tree must not be distributed. Empty when it may.
 * Fail closed: an unreadable brand or notices file becomes a reason.
 */
export function reasonsForTree(root) {
  const reasons = [];
  const brandPath = join(root, BRAND_SOURCE);

  let brand;
  try {
    if (!existsSync(brandPath)) throw new Error(`missing ${BRAND_SOURCE}`);
    brand = parseBrandSource(readText(brandPath));
  } catch (error) {
    reasons.push(
      `cannot read ${BRAND_SOURCE} (${error.message}): fail closed — ` +
      `TRADEMARKS.md / LICENSING.md require a rebranded product name before distribution`,
    );
    brand = null;
  }

  if (brand) {
    if (carriesMark(brand.displayName)) {
      reasons.push(
        `displayName "${brand.displayName}" still carries "${PROTECTED_DISPLAY_NAME}" in ${BRAND_SOURCE} ` +
        `(LICENSING.md § Trademarks / TRADEMARKS.md: change the name before you distribute a modified tree)`,
      );
    }
    if (brand.mascot.toLowerCase().includes(PROTECTED_MASCOT)) {
      reasons.push(
        `mascot "${brand.mascot}" is still "${PROTECTED_MASCOT}" in ${BRAND_SOURCE} ` +
        `(TRADEMARKS.md: change the mascot before you distribute a modified tree)`,
      );
    }
    if (carriesMark(brand.domain)) {
      reasons.push(
        `domain "${brand.domain}" still carries the upstream name ("${PROTECTED_DOMAIN}") in ${BRAND_SOURCE} ` +
        `(TRADEMARKS.md: do not use the upstream domain for a product of your own)`,
      );
    }
  }

  reasons.push(...desktopReasons(root), ...appBrandReasons(root));

  for (const rel of LOGO_PATHS) {
    const abs = join(root, ...rel.split('/'));
    if (!existsSync(abs)) continue;
    let digest;
    try {
      digest = sha256File(abs);
    } catch (error) {
      reasons.push(`cannot read logo ${rel} (${error.message}): fail closed`);
      continue;
    }
    if (digest === UPSTREAM_LOGO_HASHES[rel]) {
      reasons.push(
        `logo ${rel} still carries the upstream Timon artwork ` +
        `(TRADEMARKS.md: replace the logo before you distribute a modified tree)`,
      );
    }
  }

  const noticesPath = join(root, NOTICES_FILE);
  let noticesText = null;
  try {
    if (!existsSync(noticesPath)) {
      reasons.push(
        `${NOTICES_FILE} is missing (LICENSING.md: third-party code bundled in this repository must be listed there)`,
      );
    } else {
      noticesText = readText(noticesPath);
    }
  } catch (error) {
    reasons.push(`cannot read ${NOTICES_FILE} (${error.message}): fail closed`);
  }

  if (noticesText !== null) {
    for (const asset of SHIPPED_ASSETS) {
      if (!assetExists(root, asset)) continue;
      const needle = asset.replace(/\/+$/, '');
      if (!noticesText.includes(needle)) {
        reasons.push(
          `${NOTICES_FILE} lacks an entry for shipped asset ${asset} ` +
          `(LICENSING.md table: third-party code bundled here must be listed)`,
        );
      }
    }
  }

  return reasons;
}

export function checkDistributionBrand(root) {
  const reasons = reasonsForTree(root);
  return { ok: reasons.length === 0, reasons };
}

function printHelp() {
  console.log(`Usage: node scripts/check-distribution-brand.mjs [--root <dir>]

Refuses distribution when this tree still carries the protected upstream
name, mascot, logo artwork or domain (LICENSING.md / TRADEMARKS.md), or when
THIRD_PARTY_NOTICES.md is missing or omits a shipped asset this check can
verify. There is no bypass flag: a fork that has not been rebranded fails
on purpose. Local development does not run this check.`);
}

export function parseArgs(argv) {
  let root = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true, root: null };
    if (arg === '--root') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--root needs a directory');
      root = value;
      continue;
    }
    throw new Error(`unexpected argument ${arg}`);
  }
  return { help: false, root };
}

export function main(argv = process.argv.slice(2), io = console) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    io.error(error.message);
    printHelp();
    return 2;
  }
  if (opts.help) {
    printHelp();
    return 0;
  }
  const root = opts.root ?? join(dirname(fileURLToPath(import.meta.url)), '..');
  const { ok, reasons } = checkDistributionBrand(root);
  if (ok) {
    io.log('ok: this tree may be distributed (brand and third-party notices).');
    return 0;
  }
  io.error('This tree must not be distributed until every reason below is fixed.');
  io.error('Rule: LICENSING.md § Trademarks / TRADEMARKS.md — a fork needs its own name, logo and mascot; there is no bypass.');
  for (const reason of reasons) io.error(`  - ${reason}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
