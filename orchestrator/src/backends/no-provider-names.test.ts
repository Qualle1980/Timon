/**
 * The core names no provider (`docs/PROVIDERS-SDK.md` § 4, volets 5b and 7).
 *
 * Until this test, adding a provider meant finding sixteen places that spelled the
 * names of the others: an npm package here, a folder there, an order of fallback, a
 * logo, a list of "CLIs that count". A third-party provider was second class for
 * that reason alone. The product's own providers now declare themselves in their
 * plugins — the profile in its code, the rest in its manifest
 * (`timon.provider.backends`, read by `builtin-declarations.ts`) — and the core
 * reads declarations.
 *
 * The test reads the code, comments aside: a string literal that IS a provider's
 * name, or an object key that is one, is refused in `orchestrator/src` and
 * `app/src` unless the file is on the list below with its reason and the volet that
 * removes it. The list only gets shorter: an entry that no longer matches anything
 * fails too. The names are the ones below AND every backend id the official
 * manifests declare, so a provider added tomorrow is covered without editing this file.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import ts from 'typescript';

process.env.TIMON_HOME ??= mkdtempSync(join(tmpdir(), 'timon-no-provider-names-'));
const { builtinProviderIds } = await import('./builtin-declarations.js');

const REPO = resolve(import.meta.dirname, '..', '..', '..');
const ROOTS = ['orchestrator/src', 'app/src'];

/** The product's backend ids, as its official plugins declare them. */
const PRODUCT_IDS = builtinProviderIds();
const PROVIDER_NAMES = new Set(['claude', 'codex', 'grok', 'copilot', 'opencode', 'hermes', 'hermes-acp', 'pi-acp', 'pi', 'kimi', 'ollama-cloud', ...PRODUCT_IDS]);
/** `pi` is also a number, and a key by that name is not a provider. */
const NOT_AS_KEY = new Set(['pi']);

type Exemption = { reason: string; until: string };

/** Paths relative to the repository, `/`-separated; a trailing `/` is a whole folder. */
const EXEMPT: Record<string, Exemption> = {
  'orchestrator/src/plugins/policy.ts': { reason: 'E13 — EXEC_DENIED / isSubscriptionCli: a plugin may not run the subscription CLIs for its own account; a denylist read from manifests would shrink when one is missing or altered, so it is written here, fail-closed', until: 'stays (security policy, lists names on purpose)' },
  'app/src/components/brand-mark.tsx': { reason: 'the logo registry: keys are logo names (a brand can outlive or precede a provider), not providers', until: 'stays (logo assets)' },
  'orchestrator/src/backends/quota-probe-scope.ts': { reason: 'the read-only quota command each denied backend may run inside its quota probe (codex app-server); the owner allowed it by name, a manifest flag would let any plugin claim it, fail-closed', until: 'stays (security allowlist, lists names on purpose)' },
  'orchestrator/src/backends/registry.ts': { reason: 'PROCESS_FREE_USAGE_PROBES and READ_ONLY_CLI_USAGE_PROBES: the backends whose usage probe was read and starts no process (or a CLI only to read the quota), so it may run while the backend is denied; a manifest flag would let any plugin claim it, so the allowlist is written here, fail-closed', until: 'stays (security allowlist, lists names on purpose)' },
  // TIMON_DENIED_BACKENDS: the shipped default must name the excluded provider even before
  // plugins load; reading it from manifests would open a hole when a plugin is missing.
  'orchestrator/src/backends/denied-backends.ts': { reason: 'TIMON_DENIED_BACKENDS default denial: the owner excludes Codex by id before any provider plugin loads; a manifest-derived default would lift when that plugin is absent', until: 'stays (product default deny list)' },
  'orchestrator/src/settings.ts': { reason: 'TIMON_DENIED_BACKENDS setting default value spells the same excluded provider id as denied-backends.ts; must stay a fixed string default, not a declaration lookup', until: 'stays (settings table default for denied providers)' },
  'orchestrator/src/review-independence.ts': { reason: 'VENDOR_OF_BRAND maps logo keys (`brand`, `modelBrands` of the declarations) onto the vendor running the model; the keys are logo names, like brand-mark.tsx, not provider ids', until: 'stays (brand-to-vendor table)' },
  'orchestrator/src/context/replay.ts': { reason: 'P14 S0 offline replay: drives the official ChatGPT-plan dialect module directly (loaded from its plugin path, fake fetch, no provider contacted) and passes that dialect its own profile id; it measures exactly this one dialect, so no declaration lookup applies', until: 'stays while the replay measures only the ChatGPT-plan dialect' },
  'orchestrator/src/backends/quota-pool.ts': { reason: 'OpenAI terms R1/R3: the ChatGPT pool (chatgpt-plan measured on codex) and the pools barred from trial spawns are written here, fail-closed; read from manifests they would vanish when a plugin is absent and a usage limit could be probed or rotated around', until: 'stays (terms safeguard, lists names on purpose)' },
  'orchestrator/src/slot-mission-home.ts': { reason: 'host.isolation.windows.claudeHome is a setting for one CLI: its account folder (CLAUDE_CONFIG_DIR), sign-in file and cleanup seed are that CLI\'s own layout, not a capability another declaration could claim', until: 'stays while claudeHome is a Claude-only setting' },
  'orchestrator/src/general-context-window.ts': { reason: 'the General\'s context limit is handed over as CLAUDE_CODE_AUTO_COMPACT_WINDOW, an environment variable of one CLI; no declaration says which CLI reads which compaction override', until: 'stays until provider declarations carry an auto-compact window variable' },
  'app/src/lib/general-context-window.ts': { reason: 'mirror of orchestrator/src/general-context-window.ts: the limit field shows only on the General\'s chat when it runs on the CLI that reads the override', until: 'stays as long as the daemon side does' },
  'orchestrator/src/agent.ts': { reason: 'orchestrator seed prompt: blurb and create-example for each active backend id, filtered through backendNames() so a denied provider is never offered', until: 'stays (main-agent prompt must name the backends it may create on)' },
};

function exemption(file: string): string | undefined {
  return Object.keys(EXEMPT).find((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return ['node_modules', 'dist', '.next', '__fixtures__', 'locales'].includes(name) ? [] : walk(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.|\.d\.ts$/.test(name) ? [path] : [];
  });
}

/** `line:text` of every provider name the code spells, comments aside. */
function hits(path: string): string[] {
  const source = readFileSync(path, 'utf8');
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const at = (node: ts.Node): number => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && PROVIDER_NAMES.has(node.text)) {
      found.push(`${at(node)}:'${node.text}'`);
    } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && PROVIDER_NAMES.has(node.name.text) && !NOT_AS_KEY.has(node.name.text)) {
      found.push(`${at(node)}:${node.name.text}:`);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

const scanned = ROOTS.flatMap((root) => walk(join(REPO, root)).map((path) => relative(REPO, path).split(sep).join('/')))
  .map((file) => ({ file, found: hits(join(REPO, file)) }))
  .filter(({ found }) => found.length > 0);

test('the core spells no provider name outside the declarations and the justified exceptions', () => {
  const offenders = scanned.filter(({ file }) => !exemption(file)).map(({ file, found }) => `${file} ${found.join(' ')}`);
  assert.deepEqual(offenders, [], 'read the declaration of the provider instead (profileDeclarations, the catalogue, the doctor report), or justify the file in EXEMPT');
});

test('every exception still matches something, and says why and until when', () => {
  for (const [entry, { reason, until }] of Object.entries(EXEMPT)) {
    assert.ok(reason.length > 10 && until.length > 3, entry);
    assert.ok(scanned.some(({ file }) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry)), `${entry} no longer names a provider: remove it from EXEMPT`);
  }
});

test('the scan sees what it is meant to see', () => {
  const sample = ts.createSourceFile('x.ts', "const a = { claude: 1, pi: 3 }; const b = 'codex'; // 'grok'\nconst c = `kimi`; const d = 'not-a-provider';", ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && PROVIDER_NAMES.has(node.text)) names.push(node.text);
    else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && PROVIDER_NAMES.has(node.name.text) && !NOT_AS_KEY.has(node.name.text)) names.push(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sample);
  assert.deepEqual(names, ['claude', 'codex', 'kimi']);
});

test('the official manifests declare the product\'s backends', () => {
  for (const id of ['claude', 'codex', 'grok', 'copilot', 'opencode', 'hermes', 'pi', 'kimi', 'ollama-cloud']) assert.ok(PRODUCT_IDS.includes(id), id);
});

/**
 * Durable guard of volet 7: a profile of the product lives in its plugin. An object literal that carries
 * the `id` of a product backend next to a `dialect` is a profile declaration, refused anywhere in
 * `orchestrator/src` — the exemptions above included, and tests aside (a test may build one).
 */
test('no profile of a product backend is declared in orchestrator/src', () => {
  const declared: string[] = [];
  for (const path of walk(join(REPO, 'orchestrator/src'))) {
    const source = readFileSync(path, 'utf8');
    const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const keys = new Map(node.properties.flatMap((prop) => (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
          ? [[prop.name.text, prop.initializer] as const] : [])));
        const id = keys.get('id');
        if (id && keys.has('dialect') && ts.isStringLiteralLike(id) && PRODUCT_IDS.includes(id.text)) {
          declared.push(`${relative(REPO, path).split(sep).join('/')}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${id.text}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  assert.deepEqual(declared, [], 'a product profile belongs to its official provider plugin (registerProductProfile)');
});
