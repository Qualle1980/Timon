/**
 * On a phone, nothing of a fixed width takes the room of the chat. jsdom lays
 * nothing out, so this holds the classes that decide it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { moreIsOpen, publishNeedsYou, readNeedsYou } from './phone-cockpit';
import { cn } from './utils';

const source = (...path: string[]) => readFileSync(join(import.meta.dirname, '..', ...path), 'utf8');

test('the right widget rail takes no room below md', () => {
  const frame = source('lib', 'plugin-host', 'ui-layout.tsx');
  const rail = /slot="sidebar\.right\.widget"[\s\S]*?className="([^"]+)"/.exec(frame)?.[1];
  assert.ok(rail, 'the right rail zone');
  // As `WidgetZone` merges them: its own classes must not bring the column back.
  const classes = cn(rail, 'widget-zone gap-0').split(' ');
  assert.ok(classes.includes('hidden') && classes.includes('md:flex'), classes.join(' '));
  assert.ok(!classes.includes('flex'), classes.join(' '));
});

test('the pills under the composer scroll on a phone instead of sliding under its buttons', () => {
  const pills = /data-composer-pills="" className="([^"]+)"/.exec(source('components', 'chat', 'composer.tsx'))?.[1]?.split(' ') ?? [];
  assert.ok(pills.includes('min-w-0') && pills.includes('max-md:overflow-x-auto'), pills.join(' '));
});

test('the worker count leaves the phone line to the project and the end-of-day button', () => {
  const line = source('components', 'cockpit', 'board-activity-line.tsx');
  assert.match(/className="([^"]+)" data-board-activity-workers/.exec(line)?.[1] ?? '', /max-md:hidden/);
});

test('an open phone keyboard leaves its height to the conversation', () => {
  const card = source('plugins-client', 'agent-chat', 'agent-chat-card.tsx');
  const faces = card.slice(card.indexOf('data-agent-faces=""'), card.indexOf('<AgentShortcuts'));
  assert.match(faces, /max-height:600px\)\]:hidden/);
  assert.match(faces, /modes\.length < 2 \? 'max-md:hidden'/);
  assert.match(card, /className=\{cn\('flex-1', className\)\}/, 'the composer sits at the bottom, however short the conversation');
});

test('on a phone the head keeps the project, the end of day and the way to the rest', () => {
  const header = source('components', 'cockpit', 'cockpit-header.tsx');
  const phone = header.slice(header.indexOf('if (phone)'), header.indexOf('  return (\n    <>'));
  for (const part of ['<BoardProjectPicker', '<WorkdayEndControls phone />', '<CockpitMoreButton />']) assert.ok(phone.includes(part), part);
  for (const part of ['BoardActivityLine', 'BoardHealth', 'MorningBriefingCard']) assert.ok(!phone.includes(part), part);
  // What left the head is on the second pane, not gone.
  const more = source('components', 'cockpit', 'cockpit-more.tsx');
  for (const part of ['<BoardActivityLine />', '<BoardHealth />', '<BoardPictureOrders />', '<MorningBriefingCard />']) assert.ok(more.includes(part), part);
  const board = source('components', 'cockpit', 'cockpit-board.tsx');
  assert.match(board, /data-cockpit-more="">\s*<CockpitMoreHead \/>/);
});

test('the head follows the number of things that wait, and knows which pane is on screen', () => {
  publishNeedsYou(3);
  assert.equal(readNeedsYou(), 3);
  publishNeedsYou(0);
  assert.equal(readNeedsYou(), 0);
  assert.equal(moreIsOpen({ offsetWidth: 390, parentElement: { scrollLeft: 0 } }), false);
  assert.equal(moreIsOpen({ offsetWidth: 390, parentElement: { scrollLeft: 390 } }), true);
});

test('a running end of day folds on a phone, the countdown never does', () => {
  const panel = source('components', 'cockpit', 'workday-end-panel.tsx');
  assert.match(panel, /const folded = phone && !unfolded && !inCountdown;/);
});

test('a long project name gives way on a phone instead of pushing the cockpit controls off', () => {
  const picker = source('components', 'cockpit', 'board-project-picker.tsx');
  const root = /className="([^"]+)" data-board-project/.exec(picker)?.[1]?.split(' ') ?? [];
  assert.ok(root.includes('max-md:min-w-0') && root.includes('max-md:shrink'), root.join(' '));
});
