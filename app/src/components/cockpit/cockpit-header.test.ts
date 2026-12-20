/**
 * The head of the former `/general` board sits on top of the cockpit now
 * (the maintainer, 13/12/2026): the project picker and the activity line,
 * outside the board so the phone shows them above both swipe panes.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const header = readFileSync(join(__dirname, 'cockpit-header.tsx'), 'utf8');
const page = readFileSync(join(__dirname, '..', '..', 'app', '(main)', 'page.tsx'), 'utf8');

test('the cockpit page puts its header above the board', () => {
  const at = page.indexOf('<CockpitHeader />');
  assert.ok(at > 0 && at < page.indexOf('<CockpitBoard />'), 'the header comes before the board');
  assert.match(page, /<Suspense fallback=\{null\}>\s*<CockpitHeader \/>\s*<\/Suspense>/, 'it reads the address: its own Suspense boundary');
});

test('the header shows the picker, then the activity line, and returns to the last pick', () => {
  const picker = header.indexOf('<BoardProjectPicker focus={focus} fresh={fresh} />');
  assert.ok(picker > 0 && picker < header.indexOf('<BoardActivityLine />'));
  assert.match(header, /boardFocus\(BOARD_VIEW, params\)/);
  // "New project" in the address is not "no pick": it must not be sent back to the last project.
  assert.match(header, /const fresh = boardIsNew\(params\)/);
  assert.match(header, /useRestoreBoardFocus\(focus, true, fresh\)/);
  assert.ok(header.indexOf('<BoardHealth />') > header.indexOf('<BoardActivityLine />'), 'the state of Timon follows what runs');
  assert.match(header, /<WorkdayEndControls \/>/);
  assert.match(header, /<MorningBriefingCard \/>/);
});
