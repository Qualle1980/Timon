import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { finishedMissionIds } from './mission-archive';

test('only ended missions are candidates for archive-all; a running one never is', () => {
  const ids = finishedMissionIds([
    { id: 'done-1', running: false, status: 'done' },
    { id: 'term-1', running: false, status: 'terminated' },
    { id: 'fail-1', running: false, status: 'failed' },
    { id: 'run-1', running: true, status: 'running' },
    { id: 'run-done-flag', running: true, status: 'done' },
    { id: 'queued-1', running: false, status: 'queued' },
    { id: 'backlog-1', running: false, status: 'backlog' },
  ]);
  assert.deepEqual(ids, ['done-1', 'term-1', 'fail-1']);
});

test('the Missions page wires archive-all finished through the per-account archive', () => {
  const page = readFileSync(join(process.cwd(), 'src', 'app', '(main)', 'missions', 'missions-client.tsx'), 'utf8');
  assert.match(page, /finishedMissionIds/);
  assert.match(page, /archiveMissions/);
  assert.match(page, /restoreMissions/);
  assert.match(page, /missionsPage\.archiveFinished/);
  assert.doesNotMatch(page, /method:\s*['"]DELETE['"].*archive|archive.*method:\s*['"]DELETE['"]/);
});
