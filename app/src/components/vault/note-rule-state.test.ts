import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { notePathOfId, ruleStateOf, showsRuleControl } from './note-rule-state';

test('a graph id becomes the vault path the confirm routes take, on every system', () => {
  assert.equal(notePathOfId('General/Regeln/small'), 'General/Regeln/small.md');
  assert.equal(notePathOfId('General\\Regeln\\small'), 'General/Regeln/small.md');
});

test('the state comes from the confirmed list and its changed notes', () => {
  const list = { notes: ['General/Regeln/a.md', 'General/Regeln/b.md'], changed: ['General/Regeln/b.md'] };
  assert.equal(ruleStateOf('General/Regeln/a.md', list), 'confirmed');
  assert.equal(ruleStateOf('General/Regeln/b.md', list), 'changed');
  assert.equal(ruleStateOf('General/Regeln/c.md', list), 'none');
  assert.equal(ruleStateOf('General/Regeln/a.md', null), 'none', 'not loaded (or not signed in) offers nothing');
  assert.equal(ruleStateOf('General/Regeln/a.md', { notes: ['General/Regeln/a.md'] }), 'confirmed', 'an older daemon without changed');
});

test('the button shows on a rule note and on any confirmed note, not on others', () => {
  const rule = [{ key: 'typ', values: ['regel'] }];
  const english = [{ key: 'type', values: ['Rule'] }];
  const other = [{ key: 'typ', values: ['notiz'] }];
  assert.equal(showsRuleControl(rule, 'none'), true);
  assert.equal(showsRuleControl(english, 'none'), true);
  assert.equal(showsRuleControl(other, 'none'), false);
  assert.equal(showsRuleControl([], 'none'), false);
  assert.equal(showsRuleControl(other, 'confirmed'), true, 'a confirmation can always be taken back');
  assert.equal(showsRuleControl([], 'changed'), true);
});
