import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { BlockerRow } from './blockers';
import {
  NEEDS_YOU_WIDGET_ID,
  WAITING_ON_YOU_WIDGET_ID,
  needsYouView,
  waitingCoveredByNeedsYou,
  type NeedsYouRule,
} from './needs-you';
import type { PendingApprovalRow } from './pending-approvals';

const permission = (missionId: string, since: number): PendingApprovalRow => ({
  missionId, agent: 'dev', tool: 'Bash', since, count: 1, title: null,
});
const rule = (id: number, since: number): NeedsYouRule & { text: string } => ({ id, since, text: `rule ${id}` });
const blocked = (taskId: string, since: number, reason: string): BlockerRow => ({
  taskId, title: `task ${taskId}`, agent: 'dev', reason, since,
});

test('permissions first, then rules, then blocked tasks, the oldest first in each group', () => {
  const view = needsYouView({
    permissions: [permission('m2', 300), permission('m1', 100)],
    rules: [rule(2, 50), rule(1, 20)],
    blocked: [blocked('t2', 10, 'tests fail'), blocked('t1', 5, 'needs a key')],
    sources: ['ready', 'ready', 'ready'],
  });
  assert.deepEqual(view.items.map((i) => i.key), [
    'permission:m1', 'permission:m2', 'rule:1', 'rule:2', 'blocked:t1', 'blocked:t2',
  ]);
  assert.equal(view.status, 'items');
});

test('one count for every item, and one per group', () => {
  const view = needsYouView({
    permissions: [permission('m1', 1)],
    rules: [rule(1, 1), rule(2, 2)],
    blocked: [blocked('t1', 1, 'x'), blocked('t2', 2, 'y'), blocked('t3', 3, 'z')],
    leftovers: {
      listedAt: new Date(1).toISOString(),
      workDir: null,
      count: 3,
      bytes: 177_000_000,
      detail: '3 leftovers, 177 MB',
      entries: [],
    },
    sources: ['ready', 'ready', 'ready', 'ready'],
  });
  assert.equal(view.total, 7);
  assert.deepEqual(view.counts, { permissions: 1, rules: 2, blocked: 3, leftovers: 1 });
});

test('no leftover line when the notice is empty or missing', () => {
  const empty = needsYouView({
    permissions: [], rules: [], blocked: [], leftovers: null, sources: ['ready'],
  });
  assert.equal(empty.counts.leftovers, 0);
  const zero = needsYouView({
    permissions: [], rules: [], blocked: [],
    leftovers: { listedAt: new Date().toISOString(), workDir: null, count: 0, bytes: 0, detail: '', entries: [] },
    sources: ['ready'],
  });
  assert.equal(zero.counts.leftovers, 0);
});

test('a blocked task keeps its reason and its blocked time', () => {
  const view = needsYouView({ permissions: [], rules: [], blocked: [blocked('t1', 1234, 'needs a key')], sources: ['ready'] });
  const item = view.items[0];
  assert.equal(item?.kind, 'blocked');
  assert.equal(item?.kind === 'blocked' ? item.row.reason : null, 'needs a key');
  assert.equal(item?.since, 1234);
});

test('nothing waits once every source has answered: empty, with a count of zero', () => {
  const view = needsYouView({ permissions: [], rules: [], blocked: [], sources: ['ready', 'ready', 'ready'] });
  assert.equal(view.status, 'empty');
  assert.equal(view.total, 0);
  assert.deepEqual(view.items, []);
});

test('never a false "nothing" while a source has not answered', () => {
  const view = needsYouView({ permissions: [], rules: [], blocked: [], sources: ['ready', 'loading', 'ready'] });
  assert.equal(view.status, 'loading');
});

test('a failed source with nothing else waiting says the list is unreadable', () => {
  const view = needsYouView({ permissions: [], rules: [], blocked: [], sources: ['failed', 'loading', 'ready'] });
  assert.equal(view.status, 'unreadable');
});

test('what is known shows even while another source still loads', () => {
  const view = needsYouView({ permissions: [], rules: [], blocked: [blocked('t1', 1, 'x')], sources: ['loading', 'failed', 'ready'] });
  assert.equal(view.status, 'items');
  assert.equal(view.total, 1);
});

test('when Needs you and Waiting on you are both placed, Waiting must not repeat the same rows', () => {
  assert.equal(waitingCoveredByNeedsYou(new Set([NEEDS_YOU_WIDGET_ID, WAITING_ON_YOU_WIDGET_ID])), true);
  assert.equal(waitingCoveredByNeedsYou(new Set([NEEDS_YOU_WIDGET_ID])), false);
  assert.equal(waitingCoveredByNeedsYou(new Set([WAITING_ON_YOU_WIDGET_ID])), false);
  assert.equal(waitingCoveredByNeedsYou(new Set()), false);
  const widget = readFileSync(join(process.cwd(), 'src', 'plugins-client', 'missions', 'pending-approvals-widget.tsx'), 'utf8');
  assert.match(widget, /waitingCoveredByNeedsYou\(usePlacedWidgetIds\(\)\)/);
  assert.match(widget, /coveredByNeedsYou/);
});
