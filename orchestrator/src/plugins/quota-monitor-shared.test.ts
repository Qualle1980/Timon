/**
 * The quota monitor's browser half on a SHARED entry (P12-Q): ChatGPT Plan
 * shows the Codex figures, says so, says when they were read, and links to the
 * page where the pool is managed — never to anything that buys or resets.
 *
 * The client is plain ESM importing `react` and `@timon/ui`, which the
 * orchestrator does not install: it is loaded with stand-ins that build a plain
 * element tree, so what is asserted is what the rows would render. Each test
 * names the wrong variant it catches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type Messages = Record<string, Record<string, string>>;

let locale = 'en';
const Fragment = Symbol('Fragment');
const React = {
  Fragment,
  createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node {
    return { type, props: props ?? {}, children: children.flat(Infinity) };
  },
};
const ui = {
  Tile: () => null, BrandMark: () => null, Input: () => null, Switch: () => null, AnchoredPopover: () => null,
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
  getLocale: () => locale,
  // Key by key, then English: the platform translator's fallback, without its ICU parser.
  createTranslator: (messages: Messages) => (key: string, vars: Record<string, unknown> = {}) => {
    const template = messages[locale]?.[key] ?? messages['en']?.[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`));
  },
};

const CLIENT = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', 'examples', 'plugin-quota-monitor', 'lib', 'client.js');
const source = readFileSync(CLIENT, 'utf8');
const platform = source
  .replace(/import React from 'react'\r?\n/, 'const React = globalThis.__quotaSharedReact\n')
  .replace(/import \{([^}]*)\} from '@timon\/ui'\r?\n/, 'const {$1} = globalThis.__quotaSharedUi\n')
  .replace(/import \* as platform from '@timon\/ui'\r?\n/, 'const platform = globalThis.__quotaSharedUi\n');
assert.notEqual(platform, source, 'the client still imports react and @timon/ui');
Object.assign(globalThis, { __quotaSharedReact: React, __quotaSharedUi: ui });
const dir = mkdtempSync(join(tmpdir(), 'quota-monitor-shared-'));
const file = join(dir, 'client.mjs');
writeFileSync(file, platform);
const client = await import(pathToFileURL(file).href) as {
  QuotaRows?: (props: Record<string, unknown>) => Node;
  ringEntries?: (entries: Array<{ backend: string; sharedWith?: string }>) => Array<{ backend: string }>;
};
rmSync(dir, { recursive: true, force: true });

/** Render every function component down to plain elements (the rows use no hooks). */
function expand(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object') return node;
  const element = node as Node;
  if (typeof element.type === 'function') {
    return expand((element.type as (props: Record<string, unknown>) => unknown)({ ...element.props, children: element.children }));
  }
  return { ...element, children: element.children.map(expand) };
}

function texts(node: unknown): string[] {
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (!node || typeof node !== 'object') return [];
  return (node as Node).children.flatMap(texts);
}

/** Each element's own text, joined: a line as a reader sees it. */
function lines(node: unknown): string[] {
  if (!node || typeof node !== 'object') return [];
  const element = node as Node;
  const own = element.children.filter((child) => typeof child === 'string' || typeof child === 'number').join('');
  return [...(own ? [own] : []), ...element.children.flatMap(lines)];
}

function anchors(node: unknown): Node[] {
  if (!node || typeof node !== 'object') return [];
  const element = node as Node;
  return [...(element.type === 'a' ? [element] : []), ...element.children.flatMap(anchors)];
}

function rows(entries: unknown[]): unknown {
  assert.equal(typeof client.QuotaRows, 'function', 'the client exports QuotaRows for its tests');
  return expand(client.QuotaRows!({ entries }));
}

const READ_AT = new Date(2026, 10, 27, 9, 5).toISOString();
const STALE_AT = new Date(2026, 10, 27, 18, 40).getTime();
const usage = { windows: { five_hour: { utilization: 42, resets_at: '2026-11-27T20:00:00.000Z' } }, extra: null };

function planEntry(extra: Record<string, unknown> = {}) {
  return {
    backend: 'chatgpt-plan', label: 'ChatGPT Plan', vendor: 'OpenAI', brand: 'openai',
    available: true, connected: true, usage, risk: 42, state: 'available', stale: false,
    sharedWith: 'codex', readAt: READ_AT, ...extra,
  };
}

test('a shared entry says whose figures they are and when they were read (wrong: two unrelated gauges)', () => {
  locale = 'en';
  const tree = rows([planEntry()]);
  assert.ok(lines(tree).includes('Shared with Codex · last read 09:05'), lines(tree).join(' | '));
  locale = 'de';
  const de = rows([planEntry()]);
  assert.ok(lines(de).includes('Gemeinsam mit Codex · zuletzt gelesen 09:05'), lines(de).join(' | '));
  locale = 'en';
});

test('the shared entry links to the usage page only, in a new tab without opener (wrong: a buy/reset link or a leaking opener)', () => {
  locale = 'en';
  const links = anchors(rows([planEntry()]));
  assert.equal(links.length, 1);
  const [link] = links;
  assert.equal(link!.props['href'], 'https://chatgpt.com/settings/usage');
  assert.equal(link!.props['target'], '_blank');
  assert.equal(link!.props['rel'], 'noopener noreferrer');
  assert.deepEqual(texts(link), ['Manage usage']);
  locale = 'de';
  assert.deepEqual(texts(anchors(rows([planEntry()]))[0]), ['Verbrauch verwalten']);
  locale = 'en';
  for (const word of ['buy', 'credit', 'reset', 'upgrade']) {
    assert.ok(!texts(links[0]).join(' ').toLowerCase().includes(word), word);
  }
});

test('an entry of its own shows no shared line and no link (wrong: every gauge says "shared")', () => {
  locale = 'en';
  const tree = rows([{ ...planEntry(), backend: 'codex', label: 'Codex (GPT)', sharedWith: undefined, readAt: undefined }]);
  assert.ok(!texts(tree).some((text) => text.includes('Shared with')));
  assert.equal(anchors(tree).length, 0);
});

test('a stale entry shows the time of the reading it keeps (wrong: "stale" with no time, or the time of the failed probe)', () => {
  locale = 'en';
  const stale = { ...planEntry(), sharedWith: undefined, readAt: undefined, state: 'stale', stale: true, staleAt: STALE_AT, error: 'wham/usage 502' };
  assert.ok(lines(rows([stale])).includes('Last known usage from 18:40 — refresh unavailable'), lines(rows([stale])).join(' | '));
  // Shared and stale: "last read" is the reading kept, not the readAt of a probe that failed.
  const sharedStale = { ...stale, sharedWith: 'codex' };
  assert.ok(lines(rows([sharedStale])).includes('Shared with Codex · last read 18:40'), lines(rows([sharedStale])).join(' | '));
});

test('a shared entry whose source is gone says so instead of asking for a sign-in (wrong: "run codex login" for a missing backend)', () => {
  locale = 'en';
  const gone = { ...planEntry(), available: false, usage: null, risk: null, connected: undefined, reason: 'usage_source_unavailable', state: 'source_unavailable', readAt: undefined };
  const all = lines(rows([gone]));
  assert.ok(all.includes('Usage is read through Codex, which is not available here.'), all.join(' | '));
  assert.ok(!all.some((line) => line.includes('codex login')));
  // Not signed in to Codex: the Codex sign-in is what to ask for.
  const signedOut = { ...gone, connected: false, reason: 'not_signed_in', state: 'disconnected' };
  assert.ok(lines(rows([signedOut])).includes('Sign in to Codex from the CLI: run codex login.'));
});

test('one ring per quota pool: an entry sharing a listed pool draws no second ring (wrong: ChatGPT and Codex twice)', () => {
  assert.equal(typeof client.ringEntries, 'function', 'the client exports ringEntries for its tests');
  const codex = { backend: 'codex' };
  assert.deepEqual(client.ringEntries!([codex, planEntry()]).map((e) => e.backend), ['codex']);
  // The source hidden or absent: the shared entry keeps its own ring, or nothing would show the pool.
  assert.deepEqual(client.ringEntries!([planEntry()]).map((e) => e.backend), ['chatgpt-plan']);
  assert.deepEqual(client.ringEntries!([{ backend: 'claude' }, codex]).map((e) => e.backend), ['claude', 'codex']);
});

test('one entry per quota pool in the detail: a shared listed source is not listed twice (wrong: Codex and ChatGPT Plan with the same numbers)', () => {
  locale = 'en';
  const codex = {
    backend: 'codex', label: 'Codex (GPT)', vendor: 'OpenAI', brand: 'openai',
    available: true, connected: true, usage, risk: 42, state: 'available', stale: false,
  };
  const labels = lines(rows([codex, planEntry()]));
  assert.ok(labels.some((line) => line.includes('Codex (GPT)')), labels.join(' | '));
  assert.ok(!labels.some((line) => line.includes('ChatGPT Plan')), labels.join(' | '));
  // Source absent: the shared entry stays, so the pool still has a line.
  assert.ok(lines(rows([planEntry()])).some((line) => line.includes('ChatGPT Plan')));
});
