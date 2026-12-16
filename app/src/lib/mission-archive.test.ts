import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { finishedMissionIds } from './mission-archive';

const MAIN = 'Nova';

test('only ended worker missions are candidates; running and main-agent chats stay', () => {
  const ids = finishedMissionIds(
    [
      { id: 'gen-done', running: false, status: 'done', agent: MAIN },
      { id: 'worker-done', running: false, status: 'done', agent: 'coder' },
      { id: 'worker-run', running: true, status: 'running', agent: 'coder' },
      { id: 'term-1', running: false, status: 'terminated', agent: 'reviewer' },
      { id: 'fail-1', running: false, status: 'failed', agent: 'coder' },
      { id: 'run-done-flag', running: true, status: 'done', agent: 'coder' },
      { id: 'queued-1', running: false, status: 'queued', agent: 'coder' },
      { id: 'backlog-1', running: false, status: 'backlog', agent: 'coder' },
    ],
    MAIN,
  );
  assert.deepEqual(ids, ['worker-done', 'term-1', 'fail-1']);
});

test('a finished General, a finished worker and a running worker archives only the finished worker', () => {
  const ids = finishedMissionIds(
    [
      { id: 'general-done', running: false, status: 'done', agent: MAIN },
      { id: 'worker-done', running: false, status: 'done', agent: 'worker' },
      { id: 'worker-run', running: true, status: 'running', agent: 'worker' },
    ],
    MAIN,
  );
  assert.deepEqual(ids, ['worker-done']);
});

test('while the main agent is unknown, nothing is a candidate so the action stays off', () => {
  assert.deepEqual(
    finishedMissionIds([{ id: 'done-1', running: false, status: 'done', agent: 'coder' }], null),
    [],
  );
});

test('the Missions page wires archive-all finished through the per-account archive and mainAgentOf', () => {
  const page = readFileSync(join(process.cwd(), 'src', 'app', '(main)', 'missions', 'missions-client.tsx'), 'utf8');
  assert.match(page, /finishedMissionIds/);
  assert.match(page, /archiveMissions/);
  assert.match(page, /restoreMissions/);
  assert.match(page, /missionsPage\.archiveFinished/);
  assert.match(page, /mainAgentOf/);
  assert.doesNotMatch(page, /method:\s*['"]DELETE['"].*archive|archive.*method:\s*['"]DELETE['"]/);
});
