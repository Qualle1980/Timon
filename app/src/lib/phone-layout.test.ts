/**
 * On a phone, nothing of a fixed width takes the room of the chat. jsdom lays
 * nothing out, so this holds the classes that decide it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
  assert.match(/data-agent-faces="" className="([^"]+)"/.exec(card)?.[1] ?? '', /max-height:600px\)\]:hidden/);
});

test('a long project name gives way on a phone instead of pushing the cockpit controls off', () => {
  const picker = source('components', 'cockpit', 'board-project-picker.tsx');
  const root = /className="([^"]+)" data-board-project/.exec(picker)?.[1]?.split(' ') ?? [];
  assert.ok(root.includes('max-md:min-w-0') && root.includes('max-md:shrink'), root.join(' '));
});
