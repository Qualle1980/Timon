// parseProposals reads proposals.md blocks already on disk. The file promoter
// is gone; these fixtures pin the target line the reader must recover,
// including the French label from before #628.
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProposals } from './memory-view.js';

test('a proposals.md block is read back with its target', () => {
  const block =
    '<!-- proposal hash:abc123 kind:pitfall count:4 agent:timon.coder ts:2026-10-31T00:00:00.000Z -->\n' +
    '- [pitfall ×4] Never kill 0 in a trap\n' +
    '  → suggested target: `instructions.md`\n' +
    '<!-- /proposal hash:abc123 -->';
  const [p] = parseProposals('\n' + block + '\n');
  assert.ok(p, 'the block must be parsed');
  assert.equal(p.text, 'Never kill 0 in a trap');
  assert.equal(p.target, 'instructions.md');
});

test('a block written before #628, with the French label, keeps its target', () => {
  const legacy =
    '<!-- proposal hash:def456 kind:decision count:3 agent:timon.coder ts:2026-09-01T00:00:00.000Z -->\n' +
    '- [decision ×3] Use node:path everywhere\n' +
    '  → cible suggérée : `decisions.md`\n' + // french-ok: the French line of the legacy proposal format
    '<!-- /proposal hash:def456 -->';
  const [p] = parseProposals(legacy);
  assert.equal(p?.target, 'decisions.md');
});
