import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { acceptedLine, adviserReasonOf, decisionUrl, proposalAudience, proposalChange, targetLine, type MemoryProposal } from './proposal-view';

const base: MemoryProposal = {
  id: 7, text: 'new', rationale: null, scope: 'global', slug: null, agent: null, role: null,
  tier: null, action: 'new', targetText: null, target: null, change: null, stale: false,
};

test('a proposal without a project is decided by its id', () => {
  assert.equal(decisionUrl(base), '/api/ui/memory/proposals/7');
});

test('the audience names its target', () => {
  assert.equal(proposalAudience(base), 'Everyone');
  assert.equal(proposalAudience({ scope: 'project', slug: 'a' }), 'Project a');
  assert.equal(proposalAudience({ scope: 'role', role: 'merger' }), 'Role merger');
  assert.equal(proposalAudience({ scope: 'agent', agent: 'x' }), 'Agent x');
});

test('the changed rule is shown with its audience, even with the same wording', () => {
  assert.equal(targetLine(base), null);
  const target = { scope: 'project', project: 'a', agent: null, role: null, tier: 'normal' };
  assert.equal(targetLine({ target, targetText: base.text }), 'Today, Project a: new');
  assert.equal(targetLine({ target: { ...target, tier: 'core' }, targetText: 'x' }), 'Today, Project a · core: x');
});

test('each proposal says what accepting it does', () => {
  const texts = [
    proposalChange(base),
    proposalChange({ ...base, action: 'merge', targetText: 'old' }),
    proposalChange({ ...base, action: 'merge', targetText: 'new' }),
    proposalChange({ ...base, action: 'supersede', targetText: 'old' }),
    proposalChange({ ...base, action: 'update', change: { status: 'archived' } }),
    proposalChange({ ...base, action: 'update', change: { status: 'archived', intoText: 'kept' } }),
    proposalChange({ ...base, action: 'update', change: { scope: 'global', tier: 'core' } }),
  ];
  assert.equal(new Set(texts).size, texts.length);
  assert.ok(texts.every((x) => x && !x.includes('memoryPage.')), texts.join('\n'));
  assert.equal(texts[6], 'Changes whom it reaches: Everyone · Changes the level: core');
});

test('a card says why the adviser asks: its German wording, else the English one, else nothing', () => {
  assert.equal(adviserReasonOf({ adviserReason: 'concerns money', adviserReasonDe: 'betrifft Geld' }), 'betrifft Geld');
  assert.equal(adviserReasonOf({ adviserReason: 'concerns money', adviserReasonDe: null }), 'concerns money');
  assert.equal(adviserReasonOf({}), null);
});

test('an accepted card is said to be promoted only when it is a new rule', () => {
  assert.equal(acceptedLine(base), 'Promoted → Everyone');
  for (const change of [{ status: 'archived' }, { status: 'archived', intoText: 'kept' }, { scope: 'global' }, { tier: 'core' }]) {
    const p: MemoryProposal = { ...base, action: 'update', change };
    assert.equal(acceptedLine(p), proposalChange(p));
  }
  for (const action of ['merge', 'supersede'] as const) {
    const p: MemoryProposal = { ...base, action, targetText: base.text };
    assert.equal(acceptedLine(p), proposalChange(p));
  }
});
