/** The films' part of the briefing: numbers from a file, left out without one, never old ones shown as new. */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { FILM_NUMBERS_FILE, FILM_NUMBERS_MAX_AGE_MS, filmsBriefing } = await import('./films-briefing.js');
const { collectBriefing, defaultBriefingSources } = await import('./daily-briefing.js');
const { TIMON_HOME } = await import('./paths.js');

const NOW = Date.parse('2026-12-28T08:00:00Z');
const home = (content?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'films-'));
  if (content !== undefined) writeFileSync(join(dir, FILM_NUMBERS_FILE), content);
  return dir;
};
const file = (updatedAt: string, lines: unknown = ['Film A: 300 views']) => JSON.stringify({ updatedAt, lines });

test('no file leaves the part out, a file gives its lines', () => {
  assert.equal(filmsBriefing(NOW, home()), null);
  assert.deepEqual(filmsBriefing(NOW, home(file('2026-12-27T19:12:00Z'))), ['Film A: 300 views']);
  assert.deepEqual(filmsBriefing(NOW, home(`\uFEFF${file('2026-12-27T19:12:00Z')}`)), ['Film A: 300 views']);
});

test('old or broken numbers are named, never shown', () => {
  assert.throws(() => filmsBriefing(NOW, home(file(new Date(NOW - FILM_NUMBERS_MAX_AGE_MS - 1).toISOString()))), /no new numbers since/);
  assert.throws(() => filmsBriefing(NOW, home('{')), /not valid JSON/);
  assert.throws(() => filmsBriefing(NOW, home(file('yesterday'))), /expected form/);
  assert.throws(() => filmsBriefing(NOW, home(file('2026-12-27T19:12:00Z', 'none'))), /expected form/);
});

test('the briefing carries the films as a section of its own', async () => {
  const none = async () => ({ count: 0, items: [] });
  const sources = { approvals: none, blocked: none, missions: none, projects: none, upstream: none, vault: none, films: defaultBriefingSources.films! };
  assert.equal((await collectBriefing(NOW - 1000, NOW, sources)).sections.some((s) => s.key === 'films'), false);
  writeFileSync(join(TIMON_HOME, FILM_NUMBERS_FILE), file('2026-12-27T19:12:00Z', ['A', 'B']));
  const films = (await collectBriefing(NOW - 1000, NOW, sources)).sections.find((s) => s.key === 'films');
  assert.equal(films?.ok, true);
  assert.deepEqual([films?.count, films?.items], [2, ['A', 'B']]);
});
