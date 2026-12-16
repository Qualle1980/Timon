import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { honestCount } from './honest-count.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('before the daemon answers, a count is the loading mark, never 0', () => {
  assert.equal(honestCount(false, 0, String, '…'), '…');
  assert.equal(honestCount(false, 12, String, '…'), '…');
});

test('after the daemon answers, 0 and every other count are shown as they are', () => {
  assert.equal(honestCount(true, 0, String, '…'), '0');
  assert.equal(honestCount(true, 7, (n) => `n=${n}`, '…'), 'n=7');
});

test('the missions page, the inbox and Waiting-on-you refuse a fake 0 while loading', () => {
  const missions = readFileSync(join(root, 'app/(main)/missions/missions-client.tsx'), 'utf8');
  const inbox = readFileSync(join(root, 'app/(main)/messages/messages-client.tsx'), 'utf8');
  const pending = readFileSync(join(root, 'plugins-client/missions/pending-approvals-widget.tsx'), 'utf8');
  assert.match(missions, /missionCountLabel\(missionsLoaded/);
  assert.match(missions, /missionsLoaded \? \(/);
  assert.equal((missions.match(/formats\.number\.format\(stats\.count\)/g) ?? []).length, 0,
    'the Missionen Stat must not format stats.count before the list is loaded');
  assert.match(inbox, /messagesLoaded/);
  assert.match(inbox, /inboxPage\.countLoading/);
  assert.match(inbox, /useState\(true\)/);
  assert.match(pending, /pendingApprovals\.loading/);
  assert.match(pending, /data-waiting-on-you=\{loading/);
});
