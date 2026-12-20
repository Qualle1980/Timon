/** The pure helpers of the job search page, and its lines in the briefing. */
import '@/lib/i18n-test-locales';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTerms, safeJobUrl, noPointsReason, bestNotice, NEXT_STATUSES, JOB_STATUSES, type JobsReply } from './jobs.js';
import { structuredLine } from './briefing-lines.js';

function reply(over: Partial<JobsReply> = {}): JobsReply {
  return {
    profile: { enabled: true, searchTerms: [], excludeTerms: [], remoteOnly: false, workTime: 'any', languages: ['en'], countries: [], about: 'a short text' },
    running: false, lastRun: null, scoringAllowed: true, goodScore: 70, best: [], jobs: [], ...over,
  };
}

test('terms are split on lines, commas and semicolons, and blanks go', () => {
  assert.deepEqual(parseTerms('a, b;\n c ,, '), ['a', 'b', 'c']);
});

test('only an https address becomes a link', () => {
  assert.equal(safeJobUrl('https://example.org/x'), 'https://example.org/x');
  assert.equal(safeJobUrl('javascript:alert(1)'), null);
  assert.equal(safeJobUrl('http://example.org'), null);
  assert.equal(safeJobUrl('not a url'), null);
});

test('every status offers steps that are statuses, and none offers itself', () => {
  for (const status of JOB_STATUSES) {
    for (const next of NEXT_STATUSES[status]) assert.ok(JOB_STATUSES.includes(next) && next !== status);
  }
});

test('the page says why there are no best entries', () => {
  assert.equal(bestNotice(reply({ profile: { ...reply().profile, enabled: false } })), 'off');
  assert.equal(bestNotice(reply()), 'notYet');
  assert.equal(bestNotice(reply({ running: true })), 'searching');
  assert.equal(noPointsReason(reply({ scoringAllowed: false })), 'notAllowed');
  assert.equal(noPointsReason(reply({ profile: { ...reply().profile, about: ' ' } })), 'noProfile');
});

test('the briefing shows a fitting job and the reason when there is none', () => {
  const match = structuredLine({ type: 'job_match', title: 'Developer', company: '', remote: 'full', score: 82, fit: 'matches' });
  assert.match(match.text, /Developer/);
  assert.match(match.text, /82/);
  const none = structuredLine({ type: 'job_none', reason: 'pending' });
  assert.ok(none.text.length > 0 && !none.text.includes('cockpit.'));
});
