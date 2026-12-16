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
