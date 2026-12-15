/**
 * The Learning tile shows the daemon's counts, one sentence when learning is
 * off, and one sentence when nothing has been stored.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '@/lib/i18n';
import { LessonsPanel, type LessonSummary } from './lessons-widget';

setLocale('en');

function summary(over: Partial<LessonSummary> = {}): LessonSummary {
  return {
    enabled: true,
    lessons: 0,
    observed: 0,
    verified: 0,
    rules: 0,
    modelCallsToday: 0,
    modelCallCap: 10,
    failed: 0,
    queued: 0,
    recentRules: [],
    ...over,
  };
}

function html(summaryValue: LessonSummary): string {
  return renderToStaticMarkup(React.createElement(LessonsPanel, { summary: summaryValue, failed: false }));
}

test('learning off is one sentence, even when rows exist', () => {
  const text = html(summary({ enabled: false, lessons: 4, observed: 3, verified: 1 }));
  assert.match(text, /Learning is off/);
  assert.doesNotMatch(text, /4 lessons/);
  assert.doesNotMatch(text, /Nothing learned yet/);
});

test('empty data says nothing learned yet, with no zero table', () => {
  const text = html(summary());
  assert.match(text, /Nothing learned yet/);
  assert.doesNotMatch(text, /0 lessons/);
  assert.doesNotMatch(text, /Model calls today/);
});

test('the stored counts and the latest rules are shown', () => {
  const text = html(summary({
    lessons: 4,
    observed: 3,
    verified: 1,
    rules: 6,
    modelCallsToday: 4,
    modelCallCap: 7,
    failed: 1,
    queued: 2,
    recentRules: [{ advice: 'Take the lock first', count: 3, lastSeen: Date.UTC(2026, 11, 3) }],
  }));
  assert.match(text, /4 lessons, 3 observed, 1 verified/);
  assert.match(text, /6 rules/);
  assert.match(text, /Model calls today: 4 of 7/);
  assert.match(text, /Failed runs: 1/);
  assert.match(text, /Waiting: 2/);
  assert.match(text, /Take the lock first/);
  assert.match(text, /Seen 3 times, last on 2026-12-03/);
});

test('a waiting wording shows both texts and a take-over button only when the panel can take it over', () => {
  const waiting = summary({
    rules: 1,
    awaitingWording: [{ id: 'p1', current: 'Recorded wording', proposed: 'Model wording', count: 2, rule: true }],
  });
  const text = renderToStaticMarkup(React.createElement(LessonsPanel, { summary: waiting, failed: false, onTakeOver: () => {} }));
  assert.match(text, /Proposed wording, shown to no task yet: Model wording/);
  assert.match(text, /Tasks are shown today: Recorded wording/);
  assert.match(text, />Take over</);
  assert.doesNotMatch(html(waiting), />Take over</, 'no handler, no button');
  assert.doesNotMatch(html(summary({ awaitingWording: [{ id: 'p1', current: 'a', proposed: 'b', count: 1, rule: false }] })), /Nothing learned yet/);
});

test('a quiet rule says why it is no longer shown, with a keep button only when the panel can keep it', () => {
  const quiet = summary({ rules: 1, dormantRules: [{ id: 'q1', advice: 'Build in CI', misses: 2, since: 1 }] });
  const text = renderToStaticMarkup(React.createElement(LessonsPanel, { summary: quiet, failed: false, onKeep: () => {} }));
  assert.match(text, /Did not prevent its error 2 times, no longer shown: Build in CI/);
  assert.match(text, />Keep showing</);
  assert.doesNotMatch(html(quiet), />Keep showing</, 'no handler, no button');
});

test('a rule shows its figures and its buttons; an older daemon gives neither', () => {
  const rule = { id: 'r1', advice: 'Take the lock first', count: 3, lastSeen: 1, helpful: 3, harmful: 0, shown: 12, misses: 1, pinned: true };
  const text = renderToStaticMarkup(React.createElement(LessonsPanel, {
    summary: summary({ rules: 1, recentRules: [rule] }), failed: false, onRule: () => {},
  }));
  assert.match(text, /Helpful 3 · harmful 0 · shown 12 · not prevented 1/);
  assert.match(text, />Helps</);
  assert.match(text, />Does harm</);
  assert.match(text, />Unpin</);
  const old = renderToStaticMarkup(React.createElement(LessonsPanel, {
    summary: summary({ rules: 1, recentRules: [{ advice: 'Old', count: 2, lastSeen: 1 }] }), failed: false, onRule: () => {},
  }));
  assert.doesNotMatch(old, />Helps<|Helpful 0/);
});

test('a quiet rule says why it is quiet', () => {
  const quiet = (reason: 'person' | 'harmful' | 'unhelped') =>
    html(summary({ rules: 1, dormantRules: [{ id: 'q1', advice: 'Build in CI', misses: 2, since: 1, reason }] }));
  assert.match(quiet('person'), /Switched off by you: Build in CI/);
  assert.match(quiet('harmful'), /Marked harmful several times/);
  assert.match(quiet('unhelped'), /Did not prevent its error 2 times/);
});

test('the rule book says how many of its places are taken, when the daemon bounds it', () => {
  assert.match(html(summary({ rules: 25, bookUsed: 23, bookMax: 40 })), /Rule book: 23 of 40 places/);
  assert.doesNotMatch(html(summary({ rules: 25 })), /Rule book/);
});

test('a wording the evaluator took over says so, with the earlier one and a button to take it back', () => {
  const rule = { id: 'r1', advice: 'Test each guard alone.', count: 3, lastSeen: 1 };
  const show = (adopted: { at: number; before: string | null } | null): string => renderToStaticMarkup(
    React.createElement(LessonsPanel, { summary: summary({ rules: 1, recentRules: [{ ...rule, adopted }] }), failed: false, onRule: () => {} }),
  );
  const text = show({ at: Date.UTC(2026, 11, 15), before: 'Old words' });
  assert.match(text, /Taken over by the evaluator on 2026-12-15\. Before: Old words/);
  assert.match(text, /Take back/);
  assert.match(text, /Test each guard alone\. Seen 3 times/, 'one full stop');
  assert.match(show({ at: 1, before: null }), /as a new rule/);
  assert.doesNotMatch(show(null), /Take back/);
});
