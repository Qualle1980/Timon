/**
 * The project picker's "New project" entry opens a blank General chat,
 * and a chat card answers it in place.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { dispatchFreshGeneralChat, onFreshGeneralChat } from './fresh-general-chat';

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
  const at = picker.indexOf('const newProject = ');
  assert.ok(at > 0);
  const block = picker.slice(at, picker.indexOf('};', at));
  assert.ok(block.indexOf('writeBoardFocus(boardStorage(), null)') > 0);
  assert.ok(block.indexOf('writeBoardFocus(boardStorage(), null)') < block.indexOf('openFreshGeneralChat()'));
  const card = readFileSync(join(process.cwd(), 'src', 'plugins-client', 'agent-chat', 'agent-chat-card.tsx'), 'utf8');
  // By agent, not by the seeded card id: a card the user added carries a UUID.
  assert.match(card, /findMainAgent\(agents\)\?\.toLowerCase\(\) === instance\.agent\.toLowerCase\(\)/);
  assert.doesNotMatch(card, /MAIN_AGENT_CARD_ID/);
  // Switching to another agent of the card ends the blank view.
  assert.match(card, /initialFresh=\{blank\.active\}/);
  assert.match(card, /setBlank\(\(b\) => \(\{ \.\.\.b, active: false \}\)\)/);
});

test('"New project" sits above the scrolling list, so it never scrolls away', () => {
  const picker = readFileSync(join(process.cwd(), 'src', 'components', 'cockpit', 'board-project-picker.tsx'), 'utf8');
  const entry = picker.indexOf('data-board-new-project');
  const entryEnd = picker.indexOf('</DropdownMenuItem>', entry);
  const list = picker.indexOf('data-board-project-list');
  assert.ok(entry > 0 && entryEnd > entry && list > entryEnd);
  assert.match(picker.slice(list - 120, list), /overflow-y-auto/);
});
