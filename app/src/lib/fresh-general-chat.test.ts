/**
 * The project picker's "New project" entry opens a blank General chat,
 * and a chat card answers it in place.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { dispatchFreshGeneralChat, onFreshGeneralChat, queueFreshGeneralChat, takeQueuedFreshGeneralChat } from './fresh-general-chat';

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

test('the picker makes "New project" the board\'s state before it asks, and only the General card answers', () => {
  const picker = readFileSync(join(process.cwd(), 'src', 'components', 'cockpit', 'board-project-picker.tsx'), 'utf8');
  const at = picker.indexOf('const newProject = ');
  assert.ok(at > 0);
  const block = picker.slice(at, picker.indexOf('};', at));
  // Not "All projects" (focus null): that would show every project's widgets.
  assert.ok(block.indexOf('writeBoardNewProject(boardStorage())') > 0);
  assert.ok(block.indexOf('router.replace(newProjectHref()') > block.indexOf('writeBoardNewProject('));
  assert.ok(block.indexOf('router.replace(newProjectHref()') < block.indexOf('openFreshGeneralChat()'));
  assert.doesNotMatch(block, /focusHref\(null\)/);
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

test('the project a blank chat is for travels with the request; a New project chat has none', () => {
  const target = new EventTarget();
  const seen: (string | null)[] = [];
  onFreshGeneralChat(target, (project) => { seen.push(project); });
  assert.equal(dispatchFreshGeneralChat(target), true);
  assert.equal(dispatchFreshGeneralChat(target, 'calc'), true);
  assert.deepEqual(seen, [null, 'calc']);
});

test('a request made on a page without the General card waits for it once, and not for long', () => {
  queueFreshGeneralChat('calc', 1_000);
  assert.deepEqual(takeQueuedFreshGeneralChat(2_000), { project: 'calc' });
  assert.equal(takeQueuedFreshGeneralChat(2_000), null, 'only once');
  queueFreshGeneralChat('calc', 1_000);
  assert.equal(takeQueuedFreshGeneralChat(1_000 + 60_000), null, 'a stale request is not replayed on a later visit');
});

test('a project created by hand is picked, then the cockpit opens on it and the card opens blank for it', () => {
  const dialog = readFileSync(join(process.cwd(), 'src', 'components', 'project-edit-dialog.tsx'), 'utf8');
  assert.match(dialog, /if \(!isEdit\) openFreshGeneralChatForProject\(slug\)/);
  assert.match(dialog, /openProjectWithFreshGeneralChat\(slug, storage\)/);
  const lib = readFileSync(join(process.cwd(), 'src', 'lib', 'fresh-general-chat.ts'), 'utf8');
  const at = lib.indexOf('export function openProjectWithFreshGeneralChat');
  const block = lib.slice(at, lib.indexOf('\n}\n', at));
  assert.ok(block.indexOf('writeBoardFocus(storage, slug)') > 0);
  assert.ok(block.indexOf('writeBoardFocus(') < block.indexOf('dispatchFreshGeneralChat(window, slug)'));
  assert.ok(block.indexOf('dispatchFreshGeneralChat(window, slug)') < block.indexOf('requestNavigation(focusHref(slug))'));
  const card = readFileSync(join(process.cwd(), 'src', 'plugins-client', 'agent-chat', 'agent-chat-card.tsx'), 'utf8');
  assert.match(card, /takeQueuedFreshGeneralChat\(\)/);
  assert.match(card, /startProject=\{blank\.active \? blank\.project : null\}/);
  // The chat sends it with the first turn only.
  const chat = readFileSync(join(process.cwd(), 'src', 'app', 'chat', 'chat-client.tsx'), 'utf8');
  assert.match(chat, /if \(startProject && !contextSent\.current\) body\.project = startProject/);
});
