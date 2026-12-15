/**
 * The project picker's "New project" entry opens a blank General chat: it is an action,
 * never a slug, and a chat card answers it in place.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { boardPickerChoice, dispatchFreshGeneralChat, NEW_PROJECT_CHOICE, onFreshGeneralChat } from './fresh-general-chat';

const SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;

test('the action entry can never be a project slug', () => {
  assert.equal(SLUG_RE.test(NEW_PROJECT_CHOICE), false);
  assert.deepEqual(boardPickerChoice(NEW_PROJECT_CHOICE), { kind: 'new-project' });
});

test('every other value stays a focus, "" meaning all projects', () => {
  assert.deepEqual(boardPickerChoice(''), { kind: 'focus', slug: null });
  assert.deepEqual(boardPickerChoice('alpha'), { kind: 'focus', slug: 'alpha' });
});

test('a card that listens takes the request; without one it reports nothing took it', () => {
  const target = new EventTarget();
  assert.equal(dispatchFreshGeneralChat(target), false);
  let opened = 0;
  const off = onFreshGeneralChat(target, () => { opened += 1; });
  assert.equal(dispatchFreshGeneralChat(target), true);
  assert.equal(opened, 1);
  off();
  assert.equal(dispatchFreshGeneralChat(target), false);
  assert.equal(opened, 1);
});

test('the picker forgets the focus before it asks, and only the General card answers', () => {
  const picker = readFileSync(join(process.cwd(), 'src', 'components', 'cockpit', 'board-project-picker.tsx'), 'utf8');
  const at = picker.indexOf("choice.kind === 'new-project'");
  assert.ok(at > 0);
  const block = picker.slice(at, picker.indexOf('return;', at));
  assert.ok(block.indexOf('writeBoardFocus(boardStorage(), null)') < block.indexOf('openFreshGeneralChat()'));
  assert.match(picker, /<option value=\{NEW_PROJECT_CHOICE\}>/);
  const card = readFileSync(join(process.cwd(), 'src', 'plugins-client', 'agent-chat', 'agent-chat-card.tsx'), 'utf8');
  // By agent, not by the seeded card id: a card the user added carries a UUID.
  assert.match(card, /findMainAgent\(agents\)\?\.toLowerCase\(\) === instance\.agent\.toLowerCase\(\)/);
  assert.doesNotMatch(card, /MAIN_AGENT_CARD_ID/);
  // Switching to another agent of the card ends the blank view.
  assert.match(card, /initialFresh=\{blank\.active\}/);
  assert.match(card, /setBlank\(\(b\) => \(\{ \.\.\.b, active: false \}\)\)/);
});
