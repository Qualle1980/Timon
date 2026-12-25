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

test('a long project name gives way on a phone instead of pushing the cockpit controls off', () => {
  const picker = source('components', 'cockpit', 'board-project-picker.tsx');
  const root = /className="([^"]+)" data-board-project/.exec(picker)?.[1]?.split(' ') ?? [];
  assert.ok(root.includes('max-md:min-w-0') && root.includes('max-md:shrink'), root.join(' '));
});
