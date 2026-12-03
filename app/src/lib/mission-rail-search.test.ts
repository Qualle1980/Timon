/**
 * french-ok-file: the guillemets are the daemon's search match markers (`snippet()` in db.ts), not French.
 * The mission list's search reads `GET /api/ui/missions/search`: a blank
 * field is not a query, and the daemon's `{ hits, progress }` becomes one
 * row per mission with the snippet's guillemet marks split out.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  excerptFromSnippet,
  fetchMissionSearch,
  missionSearchQuery,
  missionSearchUrl,
  readMissionSearchAnswer,
} from './mission-rail-search';

test('a blank field is not a search, and the query is capped', () => {
  assert.equal(missionSearchQuery(''), null);
  assert.equal(missionSearchQuery('   '), null);
  assert.equal(missionSearchQuery('\n\t'), null);
  assert.equal(missionSearchQuery(' 51e1 '), '51e1');
  assert.equal(missionSearchQuery(`  ${'a'.repeat(600)}`), 'a'.repeat(500));
});

test('the request is the UI proxy, with the daemon query left intact', () => {
  assert.equal(
    missionSearchUrl('"rate limit" bill*'),
    '/api/ui/missions/search?q=%22rate+limit%22+bill*&limit=30',
  );
});

test('hits become one row per mission, marks split, a half row dropped', () => {
  const answer = readMissionSearchAnswer({
    hits: [
      {
        mission_id: 'm-1', agent_name: 'acme.main', status: 'completed', started_at: 1, ts: 10,
        mission: 'plan the mobile apps', task_id: 'abcdef1234567890', task_title: 'Ship mobile',
        role: 'assistant', snippet: 'the «mobile» apps ship',
      },
      {
        mission_id: 'm-1', agent_name: 'acme.main', ts: 11, role: 'user', snippet: '«mobile» again',
      },
      { mission_id: 'm-2', agent_name: 'acme.coder', ts: 12, role: 'nope', snippet: 'plain' },
      { nope: true },
      { mission_id: '', agent_name: 'a', ts: 1 },
    ],
    progress: { cursor: 1, maxEventId: 4, fragments: 2, done: false },
  });
  assert.equal(answer.indexing, true);
  assert.equal(answer.results.length, 2);
  assert.equal(answer.results[0]?.fragments, 2, 'two hits of one mission stay one row');
  assert.deepEqual(answer.results[0]?.excerpt, [
    { text: 'the ', match: false },
    { text: 'mobile', match: true },
    { text: ' apps ship', match: false },
  ]);
  assert.equal(answer.results[0]?.task_id, 'abcdef1234567890');
  assert.equal(answer.results[1]?.role, null, 'a role the list does not know is dropped');
  assert.deepEqual(answer.results[1]?.excerpt, [{ text: 'plain', match: false }]);
  assert.deepEqual(excerptFromSnippet('no «close'), [{ text: 'no «close', match: false }]);
  assert.deepEqual(readMissionSearchAnswer(null), { results: [], indexing: false });
  assert.deepEqual(readMissionSearchAnswer({ hits: [], progress: { done: true } }), { results: [], indexing: false });
});

test('fetchMissionSearch forwards the abort signal and refuses a failed response', async () => {
  const calls: { url: string; signal: AbortSignal | undefined }[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, signal: init?.signal ?? undefined });
    if (url.includes('fail')) return new Response('no', { status: 500 });
    return Response.json({
      hits: [{ mission_id: 'm', agent_name: 'a', ts: 1, snippet: '«word»' }],
      progress: { done: true },
    });
  }) as typeof fetch;
  try {
    const controller = new AbortController();
    const answer = await fetchMissionSearch('hello', controller.signal);
    assert.equal(calls[0]?.url, missionSearchUrl('hello'));
    assert.equal(calls[0]?.signal, controller.signal);
    assert.equal(answer.indexing, false);
    assert.deepEqual(answer.results[0]?.excerpt, [{ text: 'word', match: true }]);
    await assert.rejects(() => fetchMissionSearch('fail'), /mission search: 500/);
  } finally {
    globalThis.fetch = previous;
  }
});
