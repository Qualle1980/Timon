/**
 * A card signed as the assistant: the same right as writing in that name,
 * the flag stored by the service, an old database gaining the column, and
 * the phone naming the assistant.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-assistant-notify-'));
await import('../../../tests/helpers/paid-license.js');

const { registerRoutes } = await import('./routes.js');
const { dbApi, ensureNotificationAssistantColumn } = await import('../../db.js');
const { pushNotificationContent } = await import('../web-push/push.js');

type Fake = { kind: 'session' | 'daemon-token' | 'api-token'; missionId?: string | null; actorId?: string };

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const raw = req.header('x-test-auth');
  if (raw) {
    const fake = JSON.parse(raw) as Fake;
    req.auth = {
      kind: fake.kind,
      user: null,
      isSuperadmin: fake.kind !== 'api-token',
      missionId: fake.missionId ?? null,
      ...(fake.actorId ? { actorId: fake.actorId } : {}),
      ...(fake.kind === 'api-token' ? { permissions: [] } : {}),
    };
  }
  next();
});
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

const person: Fake = { kind: 'session' };
const mission: Fake = { kind: 'api-token', missionId: 'm-agent' };
const plugin: Fake = { kind: 'api-token', actorId: 'plugin:demo' };

async function post(body: unknown, who: Fake | null): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}/api/notifications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(who ? { 'x-test-auth': JSON.stringify(who) } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

test('as_assistant is stored when the caller may write as the assistant', async () => {
  const r = await post({ type: 'action_required', title: 'Look', as_assistant: true, sender: 'Claudi' }, person);
  assert.equal(r.status, 201);
  const id = (r.json.notification as { id: string }).id;
  const row = dbApi.getNotification(id)!;
  assert.equal(row.as_assistant, 1);
  assert.equal(row.title, 'Look');
});

test('a mission and a plugin are refused and no card is stored', async () => {
  const before = dbApi.listActiveNotifications().length;
  for (const who of [mission, plugin]) {
    const r = await post({ type: 'action_required', title: 'Look', urgent: true, as_assistant: true }, who);
    assert.equal(r.status, 403, JSON.stringify(r.json));
  }
  assert.equal(dbApi.listActiveNotifications().length, before);
});

test('without as_assistant the card stays as before, even when the title says Claudi', async () => {
  const r = await post({ type: 'report', title: 'Claudi says hello' }, { kind: 'daemon-token' });
  assert.equal(r.status, 201);
  const row = dbApi.getNotification((r.json.notification as { id: string }).id)!;
  assert.equal(row.as_assistant, 0);
});

test('a sender that is not the boolean is refused and stores nothing', async () => {
  const before = dbApi.listActiveNotifications().length;
  const r = await post({ type: 'alert', title: 'x', as_assistant: 'Claudi' }, person);
  assert.equal(r.status, 400);
  assert.equal(dbApi.listActiveNotifications().length, before);
});

test('opening the card stamps read_at once, and a mission cannot', async () => {
  const created = await post({ type: 'action_required', title: 'Open me', urgent: true, as_assistant: true }, person);
  const id = (created.json.notification as { id: string }).id;
  const denied = await fetch(`${base}/api/notifications/${id}/read`, {
    method: 'POST',
    headers: { 'x-test-auth': JSON.stringify(mission) },
  });
  assert.equal(denied.status, 403);
  assert.equal(dbApi.getNotification(id)!.read_at, null);
  const first = await fetch(`${base}/api/notifications/${id}/read`, {
    method: 'POST',
    headers: { 'x-test-auth': JSON.stringify(person) },
  });
  assert.equal(first.status, 200);
  const stamp = dbApi.getNotification(id)!.read_at;
  assert.equal(typeof stamp, 'number');
  const again = await fetch(`${base}/api/notifications/${id}/read`, {
    method: 'POST',
    headers: { 'x-test-auth': JSON.stringify(person) },
  });
  assert.equal((await again.json() as { read_at: number }).read_at, stamp);
  assert.equal(dbApi.getNotification(id)!.read_at, stamp);
});

test('an old notifications table gains the assistant column and keeps its rows', () => {
  const old = new Database(':memory:');
  old.exec(`
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      urgent INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      body TEXT,
      created_at INTEGER NOT NULL,
      read_at INTEGER,
      dismissed_at INTEGER
    );
  `);
  old.prepare(`INSERT INTO notifications (id, type, urgent, title, body, created_at) VALUES ('old', 'report', 0, 'Keep me', 'still here', 10)`).run();
  ensureNotificationAssistantColumn(old);
  ensureNotificationAssistantColumn(old);
  const row = old.prepare(`SELECT title, body, as_assistant FROM notifications WHERE id = 'old'`).get() as { title: string; body: string; as_assistant: number };
  assert.equal(row.title, 'Keep me');
  assert.equal(row.body, 'still here');
  assert.equal(row.as_assistant, 0);
  old.close();
});

test('the phone names the assistant and leaves every other card as it was', () => {
  const signed = pushNotificationContent({ title: 'Look', body: 'now', as_assistant: 1 });
  assert.equal(signed.title, 'Claudi');
  assert.equal(signed.body, 'Look\nnow');
  const plain = pushNotificationContent({ title: 'Look', body: 'now', as_assistant: 0 });
  assert.equal(plain.title, 'Look');
  assert.equal(plain.body, 'now');
});

test('a waiting as_assistant card is always served, behind any number of newer urgent cards', async () => {
  dbApi.dismissAllNotifications();
  const add = (title: string, asAssistant: boolean, ownerUserId: string | null = null) =>
    dbApi.createNotification({ id: `w-${title}`, type: asAssistant ? 'action_required' : 'alert', urgent: true, title, asAssistant, ownerUserId });
  const waiting = [1, 2, 3, 4, 5, 6].map((i) => add(`Claudi ${i}`, true, 'owner-1').id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let i = 0; i < 20; i += 1) add(`Alert ${i}`, false, 'owner-1');
  const served = (rows: { id: string }[]) => waiting.filter((id) => rows.some((row) => row.id === id)).length;

  assert.equal(served(dbApi.listNotifications({ limit: 15 })), 6);
  assert.equal(dbApi.listNotifications({ limit: 15 }).length, 15, 'the others fill what is left');
  assert.equal(served(dbApi.listNotifications({ limit: 5 })), 6, 'more waiting cards than the limit');
  const viewer = { id: 'owner-1', isSuperadmin: false };
  assert.equal(served(dbApi.listNotifications({ limit: 5, viewer })), 6, 'owner-filtered list');
  assert.equal(served(dbApi.listNotifications({ limit: 5, viewer: { id: 'owner-2', isSuperadmin: false } })), 0, 'never another account');
});
