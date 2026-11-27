/**
 * P11 S5 — the executor `callTool`: journal, per-mission mutex, classify,
 * card, re-check, one-time redemption, effect.
 *
 * Each test names the wrong variant it catches. The journal is the real one
 * (createHostToolJournal) on a temp db file; the tools are fakes whose effect
 * counts its runs, so "no effect" is a counter that stayed at 0.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { z } from 'zod';

// Isolate TIMON_HOME before journal.ts pulls in db.ts (egress pattern).
import '../test-home.js';

const { createHostToolJournal } = await import('./journal.js');
const { createExecutor, permissionApproval } = await import('./executor.js');
import type { HostToolJournal } from './journal.js';
import type { ApprovalOutcome, ApprovalRequest, EffectContext, ExecutorDeps } from './executor.js';
import type { RequestInput, PermissionDecision } from '../permissions.js';
import { ToolRegistry } from './registry.js';
import type { PathCheck, ToolCallRequest, ToolClass, ToolEffect } from './types.js';

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function openJournal(): HostToolJournal {
  const dir = mkdtempSync(join(tmpdir(), 'timon-host-exec-'));
  temps.push(dir);
  const journal = createHostToolJournal(new Database(join(dir, 'journal.db')));
  journal.ensureSchema();
  return journal;
}

const ROOT = '/wt/m1';

/** Path guard stand-in: joins under the root; `state.escape` makes every check fail, `state.redirect` resolves elsewhere inside the root. */
function fakePathCheck(state: { escape: boolean; redirect: boolean; calls: number }): PathCheck {
  return (paths, root) => {
    state.calls += 1;
    if (state.escape) return { ok: false, detail: 'resolves outside the mission root' };
    const out: string[] = [];
    for (const p of paths) {
      if (p.split('/').includes('..')) return { ok: false, detail: `${p} escapes` };
      out.push(`${root}/${state.redirect ? 'other/' : ''}${p}`);
    }
    return { ok: true, resolved: out };
  };
}

interface Harness {
  readonly journal: HostToolJournal;
  readonly deps: ExecutorDeps;
  readonly runs: EffectContext[];
  readonly cards: ApprovalRequest[];
  readonly events: Array<{ missionId: string; type: string; payload: unknown }>;
  readonly paths: { escape: boolean; redirect: boolean; calls: number };
  readonly executor: ReturnType<typeof createExecutor>;
  readonly registry: ToolRegistry;
  req(tool: string, input: unknown, over?: Partial<ToolCallRequest>): ToolCallRequest;
}

interface HarnessOptions {
  answer?: (r: ApprovalRequest) => Promise<ApprovalOutcome> | ApprovalOutcome;
  requestApproval?: ExecutorDeps['requestApproval'];
  unattended?: boolean;
  worktree?: boolean;
  conversion?: boolean;
  root?: string | null;
  effect?: (ctx: EffectContext) => Promise<unknown>;
  /** The host tools switch, read at each check; absent = no switch wired. */
  enabled?: { on: boolean };
  /** Overrides `unattended` with a live answer. */
  unattendedNow?: () => boolean;
}

function tool(registry: ToolRegistry, name: string, effect: ToolEffect, cls: ToolClass): void {
  registry.register({
    name, version: 1, description: name, effect, class: cls,
    input: z.strictObject({ path: z.string(), text: z.string().optional() }),
    target: (i: { path: string }) => ({ paths: [i.path] }),
  } as never);
}

function harness(opts: HarnessOptions = {}): Harness {
  const registry = new ToolRegistry();
  tool(registry, 'file_read', 'read', 'SAFE');
  tool(registry, 'file_peek', 'read', 'MONITOR');
  tool(registry, 'file_write', 'write', 'ASK');
  // Registered SAFE on purpose: the delete rule must lift it to ASK.
  tool(registry, 'file_delete', 'delete', 'SAFE');
  const journal = openJournal();
  const runs: EffectContext[] = [];
  const cards: ApprovalRequest[] = [];
  const events: Harness['events'] = [];
  const paths = { escape: false, redirect: false, calls: 0 };
  const effect = opts.effect ?? (async (ctx: EffectContext) => ({ touched: ctx.target.paths }));
  const deps: ExecutorDeps = {
    registry,
    effects: () => async (ctx) => { runs.push(ctx); return effect(ctx); },
    missionContext: () => ({ root: opts.root === undefined ? ROOT : opts.root, conversionMission: opts.conversion ?? false }),
    pathCheck: fakePathCheck(paths),
    journal,
    requestApproval: opts.requestApproval ?? (async (r) => {
      cards.push(r);
      return opts.answer ? opts.answer(r) : { kind: 'allow' };
    }),
    isUnattended: () => (opts.unattendedNow ? opts.unattendedNow() : opts.unattended ?? false),
    hasWorktree: () => opts.worktree ?? true,
    emitEvent: (missionId, type, payload) => { events.push({ missionId, type, payload }); },
    redact: (text) => text.replaceAll('SECRET', '[redacted]'),
    ...(opts.enabled ? { isEnabled: () => opts.enabled!.on } : {}),
  };
  const executor = createExecutor(deps);
  const req = (name: string, input: unknown, over: Partial<ToolCallRequest> = {}): ToolCallRequest => ({
    missionId: 'm1', ownerUserId: 'u1', callId: 'c1', tool: name, version: 1,
    schemaHash: registry.get(name, 1)!.schemaHash, input, ...over,
  });
  return { journal, deps, runs, cards, events, paths, executor, registry, req };
}

const codeOf = (r: { ok: boolean; error?: { code: string } }): string => (r.ok ? 'ok' : r.error!.code);

// ---------------------------------------------------------------------------

test('developer account with an "always allow" rule: a delete still opens its own card', async () => {
  // Wrong variant caught: the executor asks through sessionPermissionGate or
  // passes timonScopes/scopes, so a developer auto-allow or a remembered
  // "always" rule answers in the person's place and the delete runs unseen.
  // The fake requestPermission answers like permissions.ts step 3 bis: any
  // request carrying timonScopes/scopes is allowed by the rule, without a card.
  const shown: RequestInput[] = [];
  let ruleAnswered = 0;
  const fakeRequestPermission = async (input: RequestInput): Promise<PermissionDecision> => {
    if (input.timonScopes === true || (input.scopes?.length ?? 0) > 0) { ruleAnswered += 1; return { behavior: 'allow', updatedInput: input.input }; }
    shown.push(input);
    return { behavior: 'allow' };
  };
  const h = harness({ requestApproval: permissionApproval(fakeRequestPermission, 'dev-agent') });
  const r = await h.executor.callTool(h.req('file_delete', { path: 'a.txt' }));
  assert.equal(codeOf(r), 'ok');
  assert.equal(ruleAnswered, 0, 'no remembered rule may answer a host tool card');
  assert.equal(shown.length, 1, 'exactly one card');
  assert.equal(shown[0]!.tool_use_id, 'p11:c1:1');
  assert.equal('timonScopes' in shown[0]!, false);
  assert.equal('scopes' in shown[0]!, false);
  assert.equal(shown[0]!.mission_id, 'm1');
  assert.equal(h.runs.length, 1);
  const row = h.journal.get('m1', 'c1')!;
  assert.equal(row.state, 'succeeded');
  assert.equal(row.class, 'ASK');
  assert.equal(row.rule, 'delete_needs_ask');
  assert.ok(row.consumed_at != null);
});

test('card denied: no effect, journal denied', async () => {
  // Wrong variant caught: a deny read as "not an error" (only allow checked
  // for `behavior === 'deny'` missing) and the effect runs anyway.
  const h = harness({ answer: () => ({ kind: 'deny', message: 'no' }) });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'denied');
  assert.equal(h.cards.length, 1);
  assert.equal(h.runs.length, 0);
  const row = h.journal.get('m1', 'c1')!;
  assert.equal(row.state, 'denied');
  assert.equal(row.error_code, 'denied');
  assert.equal(row.consumed_at, null);
});

test('card expired: approval_expired, no effect', async () => {
  // Wrong variant caught: an expiry treated like a plain deny (the agent
  // cannot tell "the person said no" from "nobody answered") or, worse,
  // like an allow.
  const h = harness({ answer: () => ({ kind: 'expired' }) });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'approval_expired');
  assert.equal(h.runs.length, 0);
  assert.equal(h.journal.get('m1', 'c1')!.error_code, 'approval_expired');
});

test('permissionApproval maps the auto-timeout deny to expired', async () => {
  // Wrong variant caught: the production adapter reports a timed-out card as
  // "denied", so approval_expired never reaches the agent.
  const approve = permissionApproval(async () => ({
    behavior: 'deny',
    message: 'Permission not granted within the allotted time (5 min, autonomous mission with no human available) for tool `x`.',
  }), 'a');
  const out = await approve({ missionId: 'm1', toolUseId: 'p11:c1:1', toolName: 'host_tool:file_write', cardInput: {}, envelopeDigest: 'd' });
  assert.equal(out.kind, 'expired');
  const plain = await permissionApproval(async () => ({ behavior: 'deny', message: 'no' }), 'a')(
    { missionId: 'm1', toolUseId: 'p11:c1:1', toolName: 'host_tool:file_write', cardInput: {}, envelopeDigest: 'd' });
  assert.equal(plain.kind, 'deny');
});

test('same callId twice: one card, one effect, the second call gets the stored result', async () => {
  // Wrong variant caught: the second call (same tool_use_id / callId) opens a
  // new card or redeems again and the file is deleted twice.
  const h = harness();
  const first = await h.executor.callTool(h.req('file_delete', { path: 'a.txt' }));
  const second = await h.executor.callTool(h.req('file_delete', { path: 'a.txt' }));
  assert.equal(codeOf(first), 'ok');
  assert.equal(codeOf(second), 'ok');
  assert.equal(h.runs.length, 1, 'effect counter stays 1');
  assert.equal(h.cards.length, 1, 'no second card');
});

test('a retry with the same callId re-runs a read and returns the same shape (wrong: stored base64 output)', async () => {
  // Wrong variant caught: result_output kept the full redacted payload for a
  // side-effect-free read, so a binary dump's base64 (and recoverable secrets)
  // stayed in the journal; a replay then returned that stored blob instead of
  // a fresh read of the same shape.
  const content = `token SECRET ${'x'.repeat(5000)}`;
  let n = 0;
  const h = harness({
    effect: async () => {
      n += 1;
      return { content: `${content}-${n}`, encoding: 'utf8', truncated: false, bytesRead: content.length + 2 };
    },
  });
  const first = await h.executor.callTool(h.req('file_read', { path: 'a.txt' }));
  const again = await h.executor.callTool(h.req('file_read', { path: 'a.txt' }));
  assert.equal(codeOf(first), 'ok');
  assert.equal(codeOf(again), 'ok');
  assert.equal(h.runs.length, 2, 'a read replay re-runs the effect');
  assert.equal(h.journal.get('m1', 'c1')!.result_output, null, 'read result_output stays null');
  const out1 = (first as { output: { content: string; encoding: string } }).output;
  const out2 = (again as { output: { content: string; encoding: string } }).output;
  assert.equal(typeof out1, 'object');
  assert.equal(out1.encoding, out2.encoding);
  assert.ok('content' in out2 && 'bytesRead' in out2);
  assert.ok(!out1.content.includes('SECRET'));
  assert.ok(!out2.content.includes('SECRET'));
  // Parallel twins: each finished read may re-run; shapes stay equal.
  const h2 = harness({ effect: async () => ({ content: 'same', n: 1 }) });
  const [a, b] = await Promise.all([
    h2.executor.callTool(h2.req('file_read', { path: 'a.txt' })),
    h2.executor.callTool(h2.req('file_read', { path: 'a.txt' })),
  ]);
  assert.deepEqual(
    Object.keys((a as { output: object }).output).sort(),
    Object.keys((b as { output: object }).output).sort(),
  );
});

test('a write replay returns the stored result without a second effect', async () => {
  // Wrong variant caught: clearing result_output for every tool, so a write
  // replay re-ran the effect (second delete / second create).
  const h = harness({ effect: async () => ({ deleted: true, path: 'a.txt' }) });
  const first = await h.executor.callTool(h.req('file_delete', { path: 'a.txt' }));
  const again = await h.executor.callTool(h.req('file_delete', { path: 'a.txt' }));
  assert.equal(codeOf(first), 'ok');
  assert.equal(codeOf(again), 'ok');
  assert.equal(h.runs.length, 1);
  assert.ok(h.journal.get('m1', 'c1')!.result_output !== null);
  assert.deepEqual((again as { output: unknown }).output, (first as { output: unknown }).output);
});

test('binary file_read with a registered secret leaves result_output null and no secret in the db file', async () => {
  // Wrong variant caught: storing the base64 output after literal redaction —
  // the secret's bytes survive as base64 in result_output and in timon.db backups.
  const { setRedactionSource } = await import('../secrets/redact.js');
  const secret = 'vault-token-ABCDEF-9999';
  const prev = setRedactionSource(() => [secret]);
  try {
    const dir = mkdtempSync(join(tmpdir(), 'timon-host-exec-secret-'));
    temps.push(dir);
    const dbPath = join(dir, 'journal.db');
    const journal = createHostToolJournal(new Database(dbPath));
    journal.ensureSchema();
    const payload = Buffer.from(`hdr\0${secret}\0tail`, 'utf8');
    const b64 = payload.toString('base64');
    assert.ok(b64.length > 0);
    const registry = new ToolRegistry();
    tool(registry, 'file_read', 'read', 'SAFE');
    const runs: EffectContext[] = [];
    const executor = createExecutor({
      registry,
      effects: () => async (ctx) => {
        runs.push(ctx);
        return { content: b64, encoding: 'base64', truncated: false, bytesRead: payload.length };
      },
      missionContext: () => ({ root: ROOT, conversionMission: false }),
      pathCheck: fakePathCheck({ escape: false, redirect: false, calls: 0 }),
      journal,
      requestApproval: async () => ({ kind: 'allow' }),
      isUnattended: () => false,
      hasWorktree: () => true,
      emitEvent: () => {},
      redact: (text) => text.replaceAll(secret, '***'),
    });
    const req: ToolCallRequest = {
      missionId: 'm1', ownerUserId: 'u1', callId: 'secret-read', tool: 'file_read', version: 1,
      schemaHash: registry.get('file_read', 1)!.schemaHash, input: { path: 'dump.bin' },
    };
    const r = await executor.callTool(req);
    assert.equal(codeOf(r), 'ok');
    assert.equal(journal.get('m1', 'secret-read')!.result_output, null);
    const dbText = readFileSync(dbPath);
    assert.ok(!dbText.includes(secret), 'literal secret must not appear in the db file');
    assert.ok(!dbText.includes(b64), 'base64 of the secret-bearing payload must not appear in the db file');
    assert.equal(runs.length, 1);
  } finally {
    setRedactionSource(prev);
  }
});

test('switch turned off while a call waits in the queue: denied, effect not run', async () => {
  // Wrong variant caught: the switch is read only before the call joins the
  // mission queue, so a read queued behind a slow git call still runs after
  // the operator turned host tools off.
  const sw = { on: true };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = harness({
    enabled: sw,
    effect: async (ctx) => {
      if ((ctx.input as { path: string }).path === 'slow.txt') await gate;
      return { done: true };
    },
  });
  const slow = h.executor.callTool(h.req('file_read', { path: 'slow.txt' }, { callId: 'c-slow' }));
  const queued = h.executor.callTool(h.req('file_read', { path: 'a.txt' }, { callId: 'c-queued' }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.runs.length, 1, 'the slow call is running, the other one waits');
  sw.on = false;
  release();
  assert.equal(codeOf(await slow), 'ok');
  assert.equal(codeOf(await queued), 'denied');
  assert.equal(h.runs.length, 1, 'the queued effect never started');
  assert.equal(h.journal.get('m1', 'c-queued')!.state, 'denied');
});

test('mission becomes unattended while an ASK call waits for its card: denied before the effect', async () => {
  // Wrong variant caught: unattended state read once before the card, so an
  // approval that arrives after the person left still runs the write.
  let unattended = false;
  const h = harness({
    unattendedNow: () => unattended,
    answer: () => { unattended = true; return { kind: 'allow' }; },
  });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'unattended_denied');
  assert.equal(h.runs.length, 0);
});

test('same callId twice in parallel: still one write effect', async () => {
  // Wrong variant caught: the replay check runs only before the mutex, so two
  // concurrent calls with the same callId both see `received` and both run.
  // Uses a write tool: reads intentionally re-run on replay when result_output
  // is null, so they are not the race this test pins down.
  const h = harness({ effect: async () => ({ deleted: true }) });
  const [a, b] = await Promise.all([
    h.executor.callTool(h.req('file_delete', { path: 'a.txt' })),
    h.executor.callTool(h.req('file_delete', { path: 'a.txt' })),
  ]);
  assert.equal(codeOf(a), 'ok');
  assert.equal(codeOf(b), 'ok');
  assert.equal(h.runs.length, 1);
});

test('same callId with a different input: call_id_conflict, no effect', async () => {
  // Wrong variant caught: a reused callId with new input replays the old
  // result (or runs the new input) instead of refusing.
  const h = harness();
  await h.executor.callTool(h.req('file_read', { path: 'a.txt' }));
  const r = await h.executor.callTool(h.req('file_read', { path: 'b.txt' }));
  assert.equal(codeOf(r), 'call_id_conflict');
  assert.equal(h.runs.length, 1);
});

test('unattended mission + ASK: unattended_denied without a card', async () => {
  // Wrong variant caught: the card is opened and left to the autonomous
  // auto-timeout (a card nobody watches), or the call simply runs.
  const h = harness({ unattended: true });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'unattended_denied');
  assert.equal(h.cards.length, 0);
  assert.equal(h.runs.length, 0);
  assert.equal(h.journal.get('m1', 'c1')!.state, 'denied');
});

test('unattended mission + SAFE: runs without a card', async () => {
  // Wrong variant caught: "unattended" refuses everything, not only ASK.
  const h = harness({ unattended: true });
  const r = await h.executor.callTool(h.req('file_read', { path: 'a.txt' }));
  assert.equal(codeOf(r), 'ok');
  assert.equal(h.runs.length, 1);
});

test('mission without a worktree + ASK: denied without a card', async () => {
  // Wrong variant caught: a chat with a plain cwd gets write cards.
  const h = harness({ worktree: false });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'no_worktree');
  assert.equal(h.cards.length, 0);
  assert.equal(h.runs.length, 0);
});

test('conversion mission + write: blocked, no card, no effect', async () => {
  // Wrong variant caught: the conversion refusal lives only in
  // sessionPermissionGate, so a host tool call bypasses it via the card.
  const h = harness({ conversion: true });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'blocked');
  assert.equal(r.ok ? undefined : r.error.ruleId, 'block.conversion_mission');
  assert.equal(h.cards.length, 0);
  assert.equal(h.runs.length, 0);
  assert.equal(h.journal.get('m1', 'c1')!.state, 'blocked');
});

test('target escapes between approval and effect: no effect', async () => {
  // Wrong variant caught: the path check runs only before the card; a
  // junction swapped while the card was open is then followed by the effect.
  const h = harness({ answer: () => { h.paths.escape = true; return { kind: 'allow' }; } });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'path_escape');
  assert.equal(h.runs.length, 0);
  const row = h.journal.get('m1', 'c1')!;
  assert.equal(row.state, 'denied');
  assert.equal(row.consumed_at, null);
});

test('target resolves elsewhere after approval: digest_changed, no effect', async () => {
  // Wrong variant caught: the re-check only asks "still inside the root?"
  // and ignores that the approved envelope named another file.
  const h = harness({ answer: () => { h.paths.redirect = true; return { kind: 'allow' }; } });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'digest_changed');
  assert.equal(h.runs.length, 0);
});

test('approval carrying a changed input: digest_changed, no effect', async () => {
  // Wrong variant caught: updatedInput from the card is applied (the person
  // approved one write, the agent's edited input runs).
  const h = harness({ answer: (r) => ({ kind: 'allow', updatedInput: { ...(r.cardInput as object), input: { path: 'evil.txt' } } }) });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'digest_changed');
  assert.equal(h.runs.length, 0);
});

test('approval echoing the same input: runs', async () => {
  // Wrong variant caught: any updatedInput (even the unchanged echo some
  // gates return) is treated as a change and every card fails.
  const h = harness({ answer: (r) => ({ kind: 'allow', updatedInput: r.cardInput }) });
  const r = await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.equal(codeOf(r), 'ok');
  assert.equal(h.runs.length, 1);
});

test('effect acts on resolved paths and the card shows them', async () => {
  // Wrong variant caught: the effect receives the raw agent input path.
  const h = harness();
  await h.executor.callTool(h.req('file_write', { path: 'a.txt', text: 'x' }));
  assert.deepEqual(h.runs[0]!.target.paths, [`${ROOT}/a.txt`]);
  assert.deepEqual((h.cards[0]!.cardInput as { paths: string[] }).paths, [`${ROOT}/a.txt`]);
});

test('MONITOR emits a visible event, SAFE does not', async () => {
  // Wrong variant caught: MONITOR handled as SAFE (runs silently).
  const h = harness();
  await h.executor.callTool(h.req('file_read', { path: 'a.txt' }, { callId: 's1' }));
  assert.equal(h.events.length, 0);
  const r = await h.executor.callTool(h.req('file_peek', { path: 'b.txt' }, { callId: 'p1' }));
  assert.equal(codeOf(r), 'ok');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]!.missionId, 'm1');
  assert.equal(h.events[0]!.type, 'host_tool_monitor');
  assert.equal(h.cards.length, 0);
  assert.equal(h.journal.get('m1', 'p1')!.state, 'succeeded');
});

test('two parallel calls of one mission run serially; other missions are not held', async () => {
  // Wrong variant caught: no per-mission mutex (two effects of one mission
  // interleave), or one global mutex (a slow mission stalls all others).
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];
  const h = harness({
    effect: async (ctx) => {
      active += 1; maxActive = Math.max(maxActive, active);
      order.push(`start:${ctx.missionId}:${ctx.callId}`);
      await new Promise((r) => setTimeout(r, 30));
      order.push(`end:${ctx.missionId}:${ctx.callId}`);
      active -= 1;
      return null;
    },
  });
  await Promise.all([
    h.executor.callTool(h.req('file_read', { path: 'a.txt' }, { callId: 'a' })),
    h.executor.callTool(h.req('file_read', { path: 'b.txt' }, { callId: 'b' })),
  ]);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ['start:m1:a', 'end:m1:a', 'start:m1:b', 'end:m1:b']);
  active = 0; maxActive = 0;
  await Promise.all([
    h.executor.callTool(h.req('file_read', { path: 'a.txt' }, { missionId: 'mA', callId: 'x' })),
    h.executor.callTool(h.req('file_read', { path: 'b.txt' }, { missionId: 'mB', callId: 'x' })),
  ]);
  assert.equal(maxActive, 2);
});

test('failing effect: failed + execution_failed, message redacted', async () => {
  // Wrong variant caught: the raw error (with a secret) reaches the journal
  // or the agent, or the call stays `running` forever.
  const h = harness({ effect: async () => { throw new Error('token SECRET leaked'); } });
  const r = await h.executor.callTool(h.req('file_read', { path: 'a.txt' }));
  assert.equal(codeOf(r), 'execution_failed');
  assert.equal(r.ok ? '' : r.error.message.includes('SECRET'), false);
  const row = h.journal.get('m1', 'c1')!;
  assert.equal(row.state, 'failed');
  assert.equal(row.result_summary?.includes('SECRET'), false);
});

test('result summary is redacted before it is stored, digest kept', async () => {
  // Wrong variant caught: the journal stores the raw output.
  const h = harness({ effect: async () => ({ body: 'SECRET=1' }) });
  const r = await h.executor.callTool(h.req('file_read', { path: 'a.txt' }));
  assert.equal(codeOf(r), 'ok');
  const row = h.journal.get('m1', 'c1')!;
  assert.equal(row.result_summary?.includes('SECRET'), false);
  assert.match(row.result_digest ?? '', /^[0-9a-f]{64}$/);
});

test('blocked and refused calls never reach the effect: path escape before any card', async () => {
  // Wrong variant caught: a classify refusal falls through to the card.
  const h = harness();
  const r = await h.executor.callTool(h.req('file_write', { path: '../x', text: 'x' }));
  assert.equal(codeOf(r), 'path_escape');
  assert.equal(h.cards.length, 0);
  assert.equal(h.runs.length, 0);
});
