/**
 * The briefing tile says "off" only when the daemon said so: until the first answer is in it
 * shows a neutral loading line. On "New project" it shows one sentence instead of the others'
 * briefing. The Learning tile folds on "New project" and opens on a click.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '@/lib/i18n';
import { briefingNotice, type Reply } from './briefing-widget';
import { FreshFold } from './lessons-widget';

setLocale('en');

const briefing = { day: '2026-12-16', createdAt: 1, since: 0, sections: [] };

test('no answer yet is loading, not "off": off needs enabled === false', () => {
  assert.equal(briefingNotice(null, false, false), 'loading');
  assert.equal(briefingNotice({ enabled: false, briefing: null }, false, false), 'off');
  assert.equal(briefingNotice({ enabled: true, briefing: null }, false, false), 'none');
});

test('a failed read is unreadable only while nothing was read; a briefing shows its sections', () => {
  assert.equal(briefingNotice(null, true, false), 'unreadable');
  const reply: Reply = { enabled: true, briefing };
  assert.equal(briefingNotice(reply, true, false), null);
  assert.equal(briefingNotice(reply, false, false), null);
});

test('"New project" shows one sentence, whatever the briefing holds', () => {
  assert.equal(briefingNotice({ enabled: true, briefing }, false, true), 'newProject');
  assert.equal(briefingNotice(null, false, true), 'newProject');
});

test('the Learning tile is folded while a new project starts, and shows its content otherwise', () => {
  const folded = renderToStaticMarkup(React.createElement(FreshFold, { fresh: true, children: React.createElement('p', null, 'LEARNED-RULES') }));
  assert.doesNotMatch(folded, /LEARNED-RULES/);
  assert.match(folded, /folded away/);
  assert.match(folded, /<button type="button"/);
  assert.match(folded, /Show learning/);
  const open = renderToStaticMarkup(React.createElement(FreshFold, { fresh: false, children: React.createElement('p', null, 'LEARNED-RULES') }));
  assert.match(open, /LEARNED-RULES/);
});

test('the new sections read their structured items; a project with no stored next step says so', async () => {
  const { sectionLines, safeReleaseUrl, newsHandOverText } = await import('./briefing-widget');
  const lines = sectionLines({
    key: 'continue', ok: true, count: 2, items: [],
    structuredItems: [
      { type: 'continue_project', slug: 'a', finished: 2, open: 3, next: 'Write the test' },
      { type: 'continue_project', slug: 'b', finished: 0, open: 0 },
    ],
  });
  assert.deepEqual(lines, ['a: 2 finished, 3 open. Next: Write the test', 'b: 0 finished, 0 open. No next step stored.']);
  const unsaved = sectionLines({
    key: 'unsaved', ok: true, count: 3, items: [],
    structuredItems: [
      { type: 'unsaved_project', slug: 'p', uncommitted: 1, unpushed: 2, noRemote: false },
      { type: 'unsaved_project', slug: 'q', uncommitted: 0, noRemote: true },
      { type: 'unsaved_project', slug: 'r', uncommitted: 0, noRemote: false, unreadable: true },
    ],
  });
  assert.deepEqual(unsaved, [
    'p: 1 file not committed, 2 commits not on the remote', 'q: 0 files not committed, no remote', 'r: could not be read',
  ]);
  const news = { type: 'news_proposal' as const, repo: 'o/r', tag: 'v3', title: 'Use the flag', why: 'It helps.', effort: 'small' as const, url: 'https://github.com/o/r/releases/tag/v3' };
  assert.equal(sectionLines({ key: 'news', ok: true, count: 1, items: [], structuredItems: [news] })[0], 'Use the flag (o/r v3, effort small): It helps.');
  assert.match(newsHandOverText(news), /^Please look at this proposal from the release notes of o\/r v3: Use the flag\. It helps\. Source: https:\/\/github\.com/);
  // Only a release page on GitHub is linked.
  assert.equal(safeReleaseUrl('https://github.com/o/r/releases/tag/v3'), 'https://github.com/o/r/releases/tag/v3');
  for (const bad of ['https://evil.example/o/r/releases/tag/v3', 'javascript:alert(1)', 'https://github.com/o/r', 'http://github.com/o/r/releases/x']) {
    assert.equal(safeReleaseUrl(bad), null, bad);
  }
});
