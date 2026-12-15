/**
 * CI readings kept by the evaluator: first and last settled result per pull
 * request head, red heads counted, a repeat writes nothing. Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-evalci-home-'));
await import('../tests/helpers/paid-license.js');

const { db, dbApi } = await import('./db.js');
const { ciResultOfChecks, recordIntegrationCi, ciOfChain, chainRootsOfIntegration } = await import('./evaluation-ci.js');

function checks(...statuses: string[]): string {
  return JSON.stringify({ read_at: 1, items: statuses.map((status, i) => ({ name: `c${i}`, status })) });
}

function addIntegration(seriesId: string, headSha: string, body: string | null): string {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO integrations (id, repo, branch, remote, target, mode, series_id, head_sha, checks, created_at, updated_at)
     VALUES (?, 'repo', ?, 'origin', 'main', 'pr', ?, ?, ?, 1, 1)`,
  ).run(id, `b-${id.slice(0, 8)}`, seriesId, headSha, body);
  return id;
}

function setReading(id: string, headSha: string, body: string | null): void {
  db.prepare(`UPDATE integrations SET head_sha = ?, checks = ? WHERE id = ?`).run(headSha, body, id);
}

function addRoot(seriesId: string): string {
  const id = randomUUID();
  dbApi.createTask(id, 'job', 'coder', { type: 'code' });
  db.prepare(`UPDATE tasks SET series_id = ? WHERE id = ?`).run(seriesId, id);
  return id;
}

test('a reading settles on fail, stays pending while a check runs, is null without checks', () => {
  assert.equal(ciResultOfChecks(checks('pass', 'skipped')), 'success');
  assert.equal(ciResultOfChecks(checks('pass', 'fail', 'pending')), 'failure');
  assert.equal(ciResultOfChecks(checks('pass', 'pending')), 'pending');
  assert.equal(ciResultOfChecks(checks()), null);
  assert.equal(ciResultOfChecks(null), null);
  assert.equal(ciResultOfChecks('{not json'), null);
});

test('red then green on one head: first failure, last success, one red round; a repeat writes nothing', () => {
  const series = randomUUID();
  const root = addRoot(series);
  const id = addIntegration(series, 'sha1', checks('pending'));
  assert.equal(recordIntegrationCi(id, 10), false, 'a pending reading is not kept');
  assert.equal(ciOfChain(root), null);

  setReading(id, 'sha1', checks('fail'));
  assert.equal(recordIntegrationCi(id, 20), true);
  setReading(id, 'sha1', checks('pass'));
  assert.equal(recordIntegrationCi(id, 30), true);
  assert.equal(recordIntegrationCi(id, 40), false, 'same reading again');

  assert.deepEqual(ciOfChain(root), { first: 'failure', last: 'success', redRounds: 1 });
  assert.deepEqual(chainRootsOfIntegration(id), [root]);
});

test('a new head after a red one: first from the first head, last from the new one', () => {
  const series = randomUUID();
  const root = addRoot(series);
  const id = addIntegration(series, 'a1', checks('fail'));
  recordIntegrationCi(id, 100);
  setReading(id, 'a2', checks('pass'));
  recordIntegrationCi(id, 200);
  assert.deepEqual(ciOfChain(root), { first: 'failure', last: 'success', redRounds: 1 });
});

test('green at once is no red round; a chain without a series has no CI figure', () => {
  const series = randomUUID();
  const root = addRoot(series);
  const id = addIntegration(series, 'g1', checks('pass'));
  recordIntegrationCi(id, 1);
  assert.deepEqual(ciOfChain(root), { first: 'success', last: 'success', redRounds: 0 });

  const loose = randomUUID();
  dbApi.createTask(loose, 'job', 'coder', { type: 'code' });
  assert.equal(ciOfChain(loose), null);
  assert.equal(recordIntegrationCi('missing'), false);
});
