/**
 * The `/general` board follows a project the main agent creates (the maintainer, 05/12/2026, app test 5):
 * only the main agent's mission moves it, only for that mission's owner, and nothing else does.
 *
 * `npm test -- src/board-focus.test.ts`
 */
import { createTestAccount } from '../tests/helpers/accounts.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-board-focus-'));
await import('../tests/helpers/all-backends.js');
await import('../tests/helpers/claude-provider.js');
const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { upsertAgent } = await import('./agent.js');
const { mainAgentName } = await import('./main-agent.js');
const { boardOwnerOfMainAgentRequest, focusBoardAfterCreate } = await import('./board-focus.js');

upsertAgent({ name: 'boss', system_prompt: '# b\n', config: { role: 'orchestrator' } });
upsertAgent({ name: 'calc.coder', system_prompt: '# c\n', config: { role: 'coder' } });
const owner = createTestAccount(dbApi, { email: 'owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });

function missionRequest(agent: string): Request {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'board focus test', undefined, owner.id);
  return { auth: { kind: 'api-token', missionId: id } } as unknown as Request;
}

function focusEvents(run: () => void): Array<{ ownerUserId: string; project: string }> {
  const seen: Array<{ ownerUserId: string; project: string }> = [];
  const listener = (ev: { kind: string; ownerUserId?: string; project?: string }) => {
    if (ev.kind === 'board_focus') seen.push({ ownerUserId: ev.ownerUserId!, project: ev.project! });
  };
  bus.on('event', listener);
  try { run(); } finally { bus.off('event', listener); }
  return seen;
}

test('the main agent creating a project points its owner\'s board at it', () => {
  assert.equal(mainAgentName(), 'boss');
  const req = missionRequest('boss');
  assert.equal(boardOwnerOfMainAgentRequest(req), owner.id);
  assert.deepEqual(focusEvents(() => focusBoardAfterCreate(req, 'calc')), [{ ownerUserId: owner.id, project: 'calc' }]);
});

test('another agent, a browser or an unknown mission moves no board (wrong: every creation pulls the screen)', () => {
  const coder = missionRequest('calc.coder');
  const browser = { auth: { kind: 'session', user: { id: owner.id } } } as unknown as Request;
  const unknown = { auth: { kind: 'api-token', missionId: randomUUID() } } as unknown as Request;
  for (const req of [coder, browser, unknown]) {
    assert.equal(boardOwnerOfMainAgentRequest(req), null);
    assert.deepEqual(focusEvents(() => focusBoardAfterCreate(req, 'calc')), []);
  }
});
