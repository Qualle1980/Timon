/**
 * P15: a review runs on another provider family than the code it judges, or it does not run.
 * The route is decided at spawn, on the final backend (after a quota redirect).
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-review-independence-'));
const { familyOfBrand, familyOfModel, independentReviewRoute } = await import('./review-independence.js');

type Deps = Parameters<typeof independentReviewRoute>[2];

const FAMILY: Record<string, string | null> = {
  claude: 'anthropic', grok: 'xai', codex: 'openai', 'chatgpt-plan': 'openai', copilot: null, kimi: 'moonshot',
};

function deps(over: Partial<Deps> = {}): Deps {
  return {
    enabled: () => true,
    builders: () => [{ backend: 'claude', model: null }],
    family: (backend) => FAMILY[backend.split(':')[0]!] ?? null,
    candidates: () => ['claude', 'codex', 'grok', 'copilot'],
    candidateModel: (backend) => `${backend}-default`,
    usable: () => true,
    ...over,
  };
}

test('a preferred review provider comes first (the maintainer: the review always goes through Codex; Kreislauf 3b ran it on Grok)', () => {
  const route = independentReviewRoute('claude', 'sonnet', deps({ preferred: () => 'codex' }));
  assert.deepEqual(route, { ok: true, backend: 'codex', model: 'codex-default', switched: true });
  // Also over a planned reviewer that would itself be independent.
  assert.equal((independentReviewRoute('grok', null, deps({ preferred: () => 'codex' })) as { backend: string }).backend, 'codex');
  // Independence off: still the preferred one.
  assert.equal((independentReviewRoute('claude', null, deps({ enabled: () => false, preferred: () => 'codex' })) as { backend: string }).backend, 'codex');
});

test('the preferred provider is skipped when it wrote the code or cannot run', () => {
  const wroteIt = independentReviewRoute('codex', null, deps({ builders: () => [{ backend: 'codex', model: null }], preferred: () => 'codex' }));
  assert.ok(wroteIt.ok && wroteIt.backend !== 'codex', 'Codex never reviews its own code');
  const down = independentReviewRoute('claude', null, deps({ preferred: () => 'codex', usable: (b) => b !== 'codex' }));
  assert.ok(down.ok && down.backend !== 'codex', 'an unavailable Codex takes the usual route');
});

test('claude builds, grok reviews: the route stays as planned', () => {
  assert.deepEqual(independentReviewRoute('grok', null, deps()), { ok: true, backend: 'grok', model: null, switched: false });
});

test('grok builds, claude reviews: the other direction stays as planned', () => {
  const route = independentReviewRoute('claude', 'opus', deps({ builders: () => [{ backend: 'grok', model: null }] }));
  assert.deepEqual(route, { ok: true, backend: 'claude', model: 'opus', switched: false });
});

test('same family: the review moves to another family, Claude and Grok first (wrong: review its own work)', () => {
  const route = independentReviewRoute('claude', 'sonnet', deps());
  assert.deepEqual(route, { ok: true, backend: 'grok', model: 'grok-default', switched: true });
  const back = independentReviewRoute('grok', null, deps({ builders: () => [{ backend: 'grok', model: null }] }));
  assert.deepEqual(back, { ok: true, backend: 'claude', model: 'claude-default', switched: true });
});

test('an account instance of the builder is the same family (wrong: another account counts as another reviewer)', () => {
  const route = independentReviewRoute('claude:work', null, deps());
  assert.equal(route.ok && route.backend, 'grok');
});

test('every builder of the chain counts: a family that wrote any iteration may not review', () => {
  const route = independentReviewRoute('grok', null, deps({
    builders: () => [{ backend: 'claude', model: null }, { backend: 'grok', model: null }],
  }));
  assert.equal(route.ok && route.backend, 'codex');
});

test('no other family usable: BLOCKED with the reason (wrong: fall back to the builder)', () => {
  const route = independentReviewRoute('claude', null, deps({ usable: (b) => b === 'claude' }));
  assert.equal(route.ok, false);
  assert.ok(!route.ok && /anthropic/.test(route.reason), 'the reason names the builder family');
});

test('a router whose real vendor is unknown is no independent reviewer', () => {
  const route = independentReviewRoute('copilot', null, deps({ candidates: () => ['claude', 'copilot'] }));
  assert.equal(route.ok, false);
});

test('a builder whose vendor is unknown cannot be proven independent: BLOCKED', () => {
  const route = independentReviewRoute('grok', null, deps({ builders: () => [{ backend: 'copilot', model: null }] }));
  assert.equal(route.ok, false);
  assert.ok(!route.ok && /copilot/.test(route.reason));
});

test('no builder mission (the code was set DONE by hand): any family may review', () => {
  assert.deepEqual(independentReviewRoute('claude', null, deps({ builders: () => [] })), { ok: true, backend: 'claude', model: null, switched: false });
});

test('switch off: the route stays as planned, same family included', () => {
  assert.deepEqual(independentReviewRoute('claude', null, deps({ enabled: () => false })), { ok: true, backend: 'claude', model: null, switched: false });
});

test('brands and model names map onto vendor families', () => {
  assert.equal(familyOfBrand('claude'), 'anthropic');
  assert.equal(familyOfBrand('anthropic'), 'anthropic');
  assert.equal(familyOfBrand('chatgpt'), 'openai');
  assert.equal(familyOfBrand('openai'), 'openai');
  assert.equal(familyOfBrand('xai'), 'xai');
  assert.equal(familyOfBrand('github'), null);
  assert.equal(familyOfBrand(undefined), null);
  assert.equal(familyOfModel('claude-sonnet-4-5'), 'anthropic');
  assert.equal(familyOfModel('grok-4'), 'xai');
  assert.equal(familyOfModel('something-else'), null);
});

test('a replacement is judged on the model it would run: a gateway serving the builder vendor is skipped', () => {
  // codex here serves a claude model by default: it may not review claude's code.
  const route = independentReviewRoute('claude', null, deps({
    // Same rank for both (neither is a preferred family), codex first: only its model rules it out.
    candidates: () => ['codex', 'kimi'],
    candidateModel: (backend) => (backend === 'codex' ? 'claude-sonnet' : 'kimi-k2'),
    family: (backend, model) => (model?.startsWith('claude') ? 'anthropic' : FAMILY[backend.split(':')[0]!] ?? null),
  }));
  assert.deepEqual(route, { ok: true, backend: 'kimi', model: 'kimi-k2', switched: true });
});

test('a replacement with no default model is skipped (wrong: the agent model follows it to another provider)', () => {
  const route = independentReviewRoute('claude', null, deps({ candidateModel: () => null }));
  assert.equal(route.ok, false);
});
