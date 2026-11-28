/**
 * P13 S2-2b — the person's General stream (design 2.3): only this person's events, persisted ids,
 * resume after a cursor (query or Last-Event-ID), reset when the cursor is behind what is kept,
 * nothing from a rolled-back write. Receipts are written straight into the store: no agent runs.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { db, generalStore } = await import('./db.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');
const { registerGeneralRoutes } = await import('./plugins-bundled/general/routes.js');
const { generalStreamClients } = await import('./plugins-bundled/general/stream.js');
const { GENERAL_EVENTS_KEEP } = await import('./general/store.js');

function mode(v: string): void { setSetting('TIMON_GENERAL', v); invalidateSettingsCache(); }

type Who = { kind: 'session' | 'device' | 'api-token' | 'daemon-token'; userId: string };

const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });

async function serve(who: Who): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { auth: unknown }).auth = { kind: who.kind, user: { id: who.userId, email: `${who.userId}@x`, role: 'admin' }, isSuperadmin: false };
    next();
  });
  registerGeneralRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Frame = { id: number | null; event: string; data: Record<string, unknown> };

/** An open stream: frames arrive in order; `next` waits for the next one (or times out). */
async function openStream(base: string, query = '', headers: Record<string, string> = {}) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/general/stream${query}`, { headers, signal: ctrl.signal });
  const frames: Frame[] = [];
  const waiters: (() => void)[] = [];
  let buf = '';
  if (res.ok && res.body) {
    void (async () => {
      const dec = new TextDecoder();
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let id: number | null = null, event = 'message', data = '';
            for (const line of raw.split('\n')) {
              if (line.startsWith('id: ')) id = Number(line.slice(4));
              else if (line.startsWith('event: ')) event = line.slice(7);
              else if (line.startsWith('data: ')) data += line.slice(6);
            }
            if (!data) continue; // comments, retry
            frames.push({ id, event, data: JSON.parse(data) as Record<string, unknown> });
            waiters.splice(0).forEach((w) => w());
          }
        }
      } catch { /* aborted */ }
    })();
  }
  let read = 0;
  return {
    status: res.status,
    async next(ms = 2000): Promise<Frame | null> {
      const deadline = Date.now() + ms;
      while (read >= frames.length) {
        const left = deadline - Date.now();
        if (left <= 0) return null;
        await new Promise<void>((r) => { waiters.push(r); setTimeout(r, left); });
      }
      return frames[read++]!;
    },
    close(): void { ctrl.abort(); },
  };
}

function person(): { userId: string; generalId: string } {
  const userId = `u-${randomUUID().slice(0, 8)}`;
  const generalId = `g-${randomUUID().slice(0, 8)}`;
  generalStore.ensureInstance({ id: generalId, ownerUserId: userId, agentName: 'witness', now: Date.now() });
  return { userId, generalId };
}

function reserve(p: { userId: string; generalId: string }, text = 'hello'): string {
  const id = randomUUID();
  const r = generalStore.reserveTurn({
    id, generalId: p.generalId, ownerUserId: p.userId, kind: 'person', idemKey: randomUUID(), fingerprint: 'f',
    surface: 'desktop', mode: null, inputText: text, now: Date.now(),
  });
  assert.equal(r.kind, 'reserved');
  return id;
}

async function stateOf(base: string): Promise<{ cursor: number }> {
  return (await (await fetch(`${base}/api/general/state`)).json()) as { cursor: number };
}

test('live: only my turn events, with persisted increasing ids above the state cursor (wrong: another person leaks in)', async () => {
  mode('on');
  const me = person();
  const other = person();
  const base = await serve({ kind: 'session', userId: me.userId });
  const s = await openStream(base);
  assert.equal(s.status, 200);
  const { cursor } = await stateOf(base);
  reserve(other, 'not for me');
  const mine = reserve(me, 'secret input text');
  const f1 = await s.next();
  assert.ok(f1, 'an event arrives');
  assert.equal(f1.event, 'general_turn');
  assert.ok(f1.id !== null && f1.id > cursor, 'id above the cursor');
  const view = f1.data.payload as Record<string, unknown>;
  assert.equal(view.id, mine);
  assert.equal(view.state, 'reserved');
  assert.ok(!('fingerprint' in view) && !('inputText' in view), 'public view only');
  assert.equal(generalStore.updateTurn(mine, 'reserved', { state: 'linked', missionId: 'm-x' }, Date.now()), 'ok');
  const f2 = await s.next();
  assert.ok(f2 && f2.id! > f1.id!, 'ids increase');
  assert.equal((f2.data.payload as { state: string }).state, 'linked');
  assert.equal(await s.next(300), null, 'nothing of the other person');
  s.close();
});

test('resume: ?after replays what was missed, in order; Last-Event-ID does the same; ?after wins', async () => {
  mode('on');
  const me = person();
  const base = await serve({ kind: 'device', userId: me.userId });
  const { cursor } = await stateOf(base);
  const a = reserve(me, 'a');
  const b = reserve(me, 'b');
  const s1 = await openStream(base, `?after=${cursor}`);
  const r1 = [await s1.next(), await s1.next()];
  assert.deepEqual(r1.map((f) => (f?.data.payload as { id: string }).id), [a, b]);
  s1.close();
  const s2 = await openStream(base, '', { 'last-event-id': String(r1[0]!.id) });
  assert.equal(((await s2.next())?.data.payload as { id: string }).id, b, 'only after the given id');
  assert.equal(await s2.next(200), null);
  s2.close();
  const s3 = await openStream(base, `?after=${r1[1]!.id}`, { 'last-event-id': String(cursor) });
  assert.equal(await s3.next(200), null, '?after wins over the header');
  s3.close();
});

test('a rolled-back write sends nothing (wrong: the stream reads the event inside the open transaction)', async () => {
  mode('on');
  const me = person();
  const base = await serve({ kind: 'session', userId: me.userId });
  const s = await openStream(base);
  await stateOf(base);
  const before = generalStore.eventCursor(me.userId);
  assert.throws(() => db.transaction(() => { reserve(me, 'rolled back'); throw new Error('rollback'); })());
  assert.equal(await s.next(300), null, 'no frame');
  assert.equal(generalStore.eventCursor(me.userId), before);
  const kept = reserve(me, 'kept');
  assert.equal(((await s.next())?.data.payload as { id: string }).id, kept);
  s.close();
});

test('reset: a cursor behind the pruned floor, or too many waiting, gets general_reset; live events still flow', async () => {
  mode('on');
  const me = person();
  const base = await serve({ kind: 'session', userId: me.userId });
  reserve(me);
  db.prepare(`INSERT INTO general_event_floor (owner_user_id, pruned_through) VALUES (?, ?)`).run(me.userId, generalStore.eventCursor(me.userId));
  const s1 = await openStream(base, '?after=0');
  assert.equal((await s1.next())?.event, 'general_reset');
  const live = reserve(me, 'after the reset');
  assert.equal(((await s1.next())?.data.payload as { id: string }).id, live);
  s1.close();

  const start = generalStore.eventCursor(me.userId);
  reserve(me); reserve(me); reserve(me);
  process.env.TIMON_GENERAL_STREAM_REPLAY_LIMIT = '2';
  try {
    const s2 = await openStream(base, `?after=${start}`);
    assert.equal((await s2.next())?.event, 'general_reset', 'three waiting, limit two');
    assert.equal(await s2.next(200), null, 'no partial replay');
    s2.close();
  } finally {
    delete process.env.TIMON_GENERAL_STREAM_REPLAY_LIMIT;
  }
});

test('the stream is the person only and off with the switch; a closed stream frees its slot', async () => {
  mode('on');
  const me = person();
  for (const kind of ['api-token', 'daemon-token'] as const) {
    const s = await openStream(await serve({ kind, userId: me.userId }));
    assert.equal(s.status, 403, kind);
  }
  mode('off');
  assert.equal((await openStream(await serve({ kind: 'session', userId: me.userId }))).status, 404);
  mode('on');
  const before = generalStreamClients();
  const s = await openStream(await serve({ kind: 'session', userId: me.userId }));
  assert.equal(generalStreamClients(), before + 1);
  s.close();
  for (let i = 0; i < 50 && generalStreamClients() !== before; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(generalStreamClients(), before);
});

test('pruning keeps the newest events and raises the floor', () => {
  const me = person();
  for (let i = 0; i < GENERAL_EVENTS_KEEP + 120; i++) reserve(me, `n${i}`);
  const kept = db.prepare(`SELECT COUNT(*) AS n FROM general_events WHERE owner_user_id = ?`).get(me.userId) as { n: number };
  assert.equal(kept.n, GENERAL_EVENTS_KEEP);
  const floor = db.prepare(`SELECT pruned_through AS t FROM general_event_floor WHERE owner_user_id = ?`).get(me.userId) as { t: number };
  assert.ok(floor.t > 0);
  assert.equal(generalStore.eventsAfter(me.userId, floor.t - 1, 10).gap, true);
});

test('fix1 Nr. 6: two people writing in turn are both pruned (wrong: pruning on every 100th global id skips the owner on odd ids)', () => {
  const a = person();
  const b = person();
  for (let i = 0; i < GENERAL_EVENTS_KEEP + 60; i++) { reserve(a, `a${i}`); reserve(b, `b${i}`); }
  for (const p of [a, b]) {
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM general_events WHERE owner_user_id = ?`).get(p.userId) as { n: number }).n;
    assert.equal(n, GENERAL_EVENTS_KEEP, p.userId);
  }
});

test('p13s7codex2 H3: creating and revising a plan sends general_brief with the spoken text of that version (wrong: only general_turn is ever emitted)', async () => {
  mode('on');
  const { deriveScope, scopeDigest } = await import('./general/scope.js');
  const { planBrief } = await import('./general/brief.js');
  const me = person();
  const base = await serve({ kind: 'session', userId: me.userId });
  const s = await openStream(base);
  const step = (id: string, title: string) => ({
    id, title, kind: 'research' as const, repo: null, repoPath: null, targetBranch: null, baseSha: null,
    paths: [], agentName: null, acceptance: 'the notes name three options. More detail follows.', dependsOn: [], userOverride: null, taskId: null,
  });
  const steps = [step('s1', 'Compare the options')];
  const scope = deriveScope({ goal: 'Pick a sync library', steps, dependencies: [] });
  const planId = `gp_${randomUUID()}`;
  const plan = {
    id: planId, generalId: me.generalId, goal: 'Pick a sync library', state: 'draft' as const, version: 1, evidenceSetId: null,
    scope, scopeDigest: scopeDigest(scope), steps, blockedReason: null, followsPlanId: null,
  };
  assert.equal(generalStore.insertPlan(plan, { kind: 'general', id: me.generalId }, Date.now()).kind, 'ok');
  const f1 = await s.next();
  assert.ok(f1, 'a brief arrives');
  assert.equal(f1.event, 'general_brief');
  const p1 = f1.data.payload as { planId: string; version: number; spoken: string };
  assert.deepEqual(p1, { planId, version: 1, spoken: planBrief(plan).spoken });
  assert.match(p1.spoken, /Compare the options/);
  assert.doesNotMatch(p1.spoken, /More detail/, 'one sentence of acceptance');

  const r = generalStore.revisePlan({
    planId, expectedVersion: 1, edit: { steps: [step('s1', 'Compare the options'), step('s2', 'Write the decision')] },
    actor: { kind: 'general', id: me.generalId }, now: Date.now(),
  });
  assert.equal(r.kind, 'ok');
  const f2 = await s.next();
  assert.ok(f2 && f2.id! > f1.id!);
  assert.equal(f2.event, 'general_brief');
  const p2 = f2.data.payload as { version: number; spoken: string };
  assert.equal(p2.version, 2);
  assert.match(p2.spoken, /2\) Write the decision/);
  s.close();
});

test('p13s7codex3 H2: a stream opened for another expected person is 409 general_person_changed', async () => {
  mode('on');
  const me = person();
  const base = await serve({ kind: 'session', userId: me.userId });
  const before = generalStreamClients();
  const res = await fetch(`${base}/api/general/stream?person=u-previous`);
  assert.equal(res.status, 409, 'wrong: the tab of the previous account keeps a stream under the new session');
  assert.equal(((await res.json()) as { code: string }).code, 'general_person_changed');
  assert.ok(generalStreamClients() <= before, 'no stream slot taken');
  const s = await openStream(base, `?person=${encodeURIComponent(me.userId)}`);
  assert.equal(s.status, 200, 'the own person opens the stream');
  s.close();
});
