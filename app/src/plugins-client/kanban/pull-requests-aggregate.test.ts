import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregatePullAnswers, projectsForPullAggregation, PULL_REQUESTS_ALL_CAP, type AggregatedPull,
} from './pull-requests-aggregate';
import type { PullRequestItem } from './pull-requests-model';

function pull(extra: Partial<PullRequestItem> = {}): PullRequestItem {
  return {
    number: 1, title: 'A', author: 'a', url: 'https://example.com/1',
    isDraft: false, updatedAt: '2026-12-01T10:00:00Z', headOwner: 'a', external: true, review: null, ...extra,
  };
}

test('aggregation tags each row with its project and sorts by activity', () => {
  const rows = aggregatePullAnswers([
    { slug: 'alpha', list: { repo: 'acme/alpha', pulls: [pull({ number: 2, updatedAt: '2026-12-01T09:00:00Z' })] } },
    { slug: 'beta', list: { repo: 'acme/beta', pulls: [pull({ number: 5, title: 'B', updatedAt: '2026-12-02T10:00:00Z' })] } },
    { slug: 'gamma', list: null, error: 'down' },
  ]);
  assert.deepEqual(rows.map((r) => ({ project: r.project, number: r.number, repo: r.repo })), [
    { project: 'beta', number: 5, repo: 'acme/beta' },
    { project: 'alpha', number: 2, repo: 'acme/alpha' },
  ]);
});

test('the project list is capped and de-duplicated', () => {
  const many = Array.from({ length: PULL_REQUESTS_ALL_CAP + 4 }, (_, i) => `p${i}`);
  assert.equal(projectsForPullAggregation(['a', 'a', 'b', ...many]).length, PULL_REQUESTS_ALL_CAP);
  assert.deepEqual(projectsForPullAggregation(['', 'x', 'x', 'y']), ['x', 'y']);
});

test('an empty answer list yields no rows', () => {
  const empty: AggregatedPull[] = aggregatePullAnswers([]);
  assert.deepEqual(empty, []);
});
