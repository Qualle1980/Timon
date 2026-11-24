/** An answer to a permission card serves the tool and input it was given for, and no other. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-permission-binding-'));

const { dbApi } = await import('./db.js');
const { expirePendingForMission, listPending, requestPermission, resolvePermission } = await import('./permissions.js');

type Ask = { tool?: string; input?: unknown; id?: string };

function mission(): string {
  const id = randomUUID();
  dbApi.createMission(id, 'p.agent', 'asks');
  return id;
}

const ask = (missionId: string, { tool = 'Write', input = { path: 'a', content: 'x' }, id = 'use-1' }: Ask = {}) =>
  requestPermission({ mission_id: missionId, agent: 'p.agent', tool_name: tool, input, tool_use_id: id });

const cards = (missionId: string) => listPending(missionId);

async function allowed(missionId: string): Promise<void> {
  const answer = ask(missionId);
  assert.equal(resolvePermission(cards(missionId)[0]!.id, { behavior: 'allow' }), true);
  assert.equal((await answer).behavior, 'allow');
}

test('the same request again gets the same answer without a card', async () => {
  const m = mission();
  await allowed(m);
  assert.equal((await ask(m, { input: { content: 'x', path: 'a' } })).behavior, 'allow', 'key order is not content');
  assert.equal(cards(m).length, 0);
});

test('another input or tool under the same id opens its own card', async () => {
  for (const other of [{ input: { path: 'b', content: 'x' } }, { tool: 'Edit' }, { input: {} }] satisfies Ask[]) {
    const m = mission();
    await allowed(m);
    const second = ask(m, other);
    assert.equal(cards(m).length, 1, JSON.stringify(other));
    resolvePermission(cards(m)[0]!.id, { behavior: 'deny', message: 'no' });
    assert.equal((await second).behavior, 'deny');
    assert.equal((await ask(m)).behavior, 'allow', 'the first answer still serves its own request');
  }
});

test('a pending card is not taken over by another input under the same id', async () => {
  const m = mission();
  const first = ask(m);
  const second = ask(m, { input: { path: 'other' } });
  assert.equal(cards(m).length, 2);
  const card = cards(m).find((c) => (c.input as { path: string }).path === 'a')!;
  resolvePermission(card.id, { behavior: 'allow' });
  assert.deepEqual(await first, { behavior: 'allow', updatedInput: { path: 'a', content: 'x' } });
  expirePendingForMission(m);
  assert.equal((await second).behavior, 'deny');
});

test('after a restart the stored answer serves its own request only', async () => {
  const m = mission();
  await allowed(m);
  expirePendingForMission(m); // drops the memory copy, as a restart does
  assert.equal((await ask(m)).behavior, 'allow');
  const other = ask(m, { input: { path: 'b' } });
  assert.equal(cards(m).length, 1);
  expirePendingForMission(m);
  await other;
});

test('an answer stored without the digest of its request answers nothing', async () => {
  const m = mission();
  dbApi.insertEvent(m, 'permission_resolved', { id: 'old', behavior: 'allow', tool_use_id: 'use-1', decision: { behavior: 'allow' } });
  const again = ask(m);
  assert.equal(cards(m).length, 1);
  expirePendingForMission(m);
  await again;
});

test('the digest stays out of the card', async () => {
  const m = mission();
  const answer = ask(m);
  assert.equal('digest' in cards(m)[0]!, false);
  expirePendingForMission(m);
  await answer;
});
