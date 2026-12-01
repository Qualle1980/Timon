/**
 * The broker's wire (P16b slice 5): the frames the hull (`timon-winfence
 * client`) and the broker exchange, and the request-id ledger that makes
 * `launch` idempotent. Pure logic, so it runs on Linux CI; the Rust side
 * (native/timon-winfence/src/frame.rs, ledger.rs) reads the same golden file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  decodeWinfenceFrameBody, encodeWinfenceFrame, LaunchOutcomeUnknownError, readWinfenceLaunchAnswer, splitAllWinfenceFrames,
  splitWinfenceFrames, WinfenceBrokerLedger, WinfenceContractError, WINFENCE_BROKER_ERROR_CODES, WINFENCE_BROKER_HEADER,
  WINFENCE_LEDGER_CAPACITY, WINFENCE_MAX_CHUNK_BYTES, WINFENCE_MAX_FRAME_BYTES, type WinfenceContractCode, type WinfenceFrame,
} from './windows-fence-contract.js';

const GOLDEN = fileURLToPath(new URL('./__fixtures__/winfence-broker-frames-v1.bin', import.meta.url));
const RUN_GOLDEN = fileURLToPath(new URL('./__fixtures__/winfence-run-v1.bin', import.meta.url));
const RUST_FRAME = fileURLToPath(new URL('../../../native/timon-winfence/src/frame.rs', import.meta.url));

function refusal(fn: () => unknown, code: WinfenceContractCode): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof WinfenceContractError, `expected WinfenceContractError, got ${String(err)}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.detail}`);
    return true;
  });
}

const f = (kind: WinfenceFrame['kind'], fields: Array<[string, string]> = [], data: Buffer | null = null): WinfenceFrame => ({ kind, fields, data });

/** The golden frames, written out by hand: the file must hold exactly these. */
function goldenFrames(): WinfenceFrame[] {
  return [
    f('launch', [['request', 'm-42:nonce_1']], readFileSync(RUN_GOLDEN)),
    f('job', [['request', 'm-42:nonce_1'], ['state', 'running'], ['code', ''], ['fresh', 'yes']]),
    f('stdout', [], Buffer.from('hello\n')),
    f('exit', [['code', '0']]),
    f('error', [['code', 'too_large'], ['detail', '70000 bytes announced, limit 65536']]),
    f('jobs', [['job', 'm-42:nonce_1 exited 0'], ['job', 'm-43:x killed 143']]),
    f('status', [['state', 'out_of_job'], ['running', '0'], ['known', '2'], ['write-guard', 'off']]),
    f('probe'),
  ];
}

/** A body spelled out field by field. */
function body(fields: readonly string[], data: Buffer | null = null): Buffer {
  const head = Buffer.from(fields.map((x) => `${x}\0`).join(''), 'utf8');
  return data === null ? head : Buffer.concat([head, Buffer.from('data\0'), data]);
}

test('golden: the file holds exactly the hand-written frames, and encode writes it byte for byte (wrong: Rust and TypeScript drift apart)', () => {
  const golden = readFileSync(GOLDEN);
  assert.deepEqual(splitAllWinfenceFrames(golden), goldenFrames());
  assert.deepEqual(Buffer.concat(goldenFrames().map(encodeWinfenceFrame)), golden);
  // The prefix is little-endian and counts the body only.
  const first = encodeWinfenceFrame(goldenFrames()[3]!);
  assert.equal(first.readUInt32LE(0), first.length - 4);
  assert.equal(first.subarray(4).toString('utf8'), [WINFENCE_BROKER_HEADER, 'exit', 'code', '0', ''].join('\0'));
});

test('a status may name who was outside its job, and reads the same without (wrong: the new field breaks every ready broker\'s status, or a second line rides in a value)', () => {
  const plain = f('status', [['state', 'ready'], ['running', '0'], ['known', '0'], ['write-guard', 'off']]);
  assert.deepEqual(splitAllWinfenceFrames(encodeWinfenceFrame(plain)), [plain]);
  const line = 'at=2026-11-30T12:00:00Z pid=4242 created=2026-11-30T11:59:58Z parent=7 session=0 image=C:\\Windows\\System32\\conhost.exe';
  const named = f('status', [['state', 'out_of_job'], ['running', '0'], ['known', '0'], ['write-guard', 'off'], ['outside', line]]);
  assert.deepEqual(splitAllWinfenceFrames(encodeWinfenceFrame(named)), [named]);
  refusal(() => encodeWinfenceFrame(f('status', [...named.fields, ['outside', line]])), 'wire_malformed');
  refusal(() => encodeWinfenceFrame(f('status', [...plain.fields, ['outside', 'a\nb']])), 'wire_malformed');
  refusal(() => encodeWinfenceFrame(f('status', [...plain.fields, ['outside', 'x'.repeat(513)]])), 'wire_malformed');
});

test('a status may carry low after write-guard (wrong: older brokers without low stop decoding, or low after outside is accepted)', () => {
  const withLow = f('status', [['state', 'ready'], ['running', '0'], ['known', '0'], ['write-guard', 'off'], ['low', 'on']]);
  assert.deepEqual(splitAllWinfenceFrames(encodeWinfenceFrame(withLow)), [withLow]);
  const both = f('status', [['state', 'out_of_job'], ['running', '0'], ['known', '0'], ['write-guard', 'off'], ['low', 'off'],
    ['outside', 'at=2026-11-30T12:00:00Z pid=1 created=unknown parent=unknown session=0 image=C:\\x.exe']]);
  assert.deepEqual(splitAllWinfenceFrames(encodeWinfenceFrame(both)), [both]);
});

test('size: a frame past 64 KiB is refused when written and when announced (wrong: a 4 GiB prefix makes the reader allocate it)', () => {
  const tooMany = f('jobs', Array.from({ length: 3000 }, (_, i): [string, string] => ['job', `${'x'.repeat(20)}-${i} exited 0`]));
  refusal(() => encodeWinfenceFrame(tooMany), 'too_large');
  refusal(() => encodeWinfenceFrame(f('stdout', [], Buffer.alloc(WINFENCE_MAX_FRAME_BYTES, 0x61))), 'too_large');
  assert.ok(encodeWinfenceFrame(f('stdout', [], Buffer.alloc(WINFENCE_MAX_CHUNK_BYTES, 0x61))).length <= WINFENCE_MAX_FRAME_BYTES + 4);
  const announced = Buffer.alloc(4);
  announced.writeUInt32LE(WINFENCE_MAX_FRAME_BYTES + 1);
  refusal(() => splitWinfenceFrames(announced), 'too_large'); // refused on the prefix alone, nothing else read
  announced.writeUInt32LE(0xffffffff);
  refusal(() => splitWinfenceFrames(announced), 'too_large');
  refusal(() => splitWinfenceFrames(Buffer.alloc(4)), 'wire_malformed'); // an empty frame
});

test('truncated: a cut stream waits for more, and at its end is frame_truncated, never a shorter frame (wrong: a cut launch runs a shorter command)', () => {
  const whole = encodeWinfenceFrame(goldenFrames()[0]!);
  for (const cut of [1, 3, 4, 5, Math.floor(whole.length / 2), whole.length - 1]) {
    assert.deepEqual(splitWinfenceFrames(whole.subarray(0, cut)), { frames: [], used: 0 }, `cut ${cut}`);
    refusal(() => splitAllWinfenceFrames(whole.subarray(0, cut)), 'frame_truncated');
  }
  const lying = Buffer.from(whole);
  lying.writeUInt32LE(whole.length - 4 - 10);
  assert.throws(() => splitAllWinfenceFrames(lying), WinfenceContractError);
  // Two frames and a cut third: the two come out, the cut one stays for later.
  const two = Buffer.concat([encodeWinfenceFrame(f('probe')), encodeWinfenceFrame(f('query')), whole.subarray(0, 9)]);
  const { frames, used } = splitWinfenceFrames(two);
  assert.deepEqual(frames.map((x) => x.kind), ['probe', 'query']);
  assert.equal(two.length - used, 9);
});

test('repeated: a second field of one key, a reordered or missing key is refused (wrong: the second request id wins, unchecked)', () => {
  const run = readFileSync(RUN_GOLDEN);
  refusal(() => decodeWinfenceFrameBody(body([WINFENCE_BROKER_HEADER, 'launch', 'request', 'a', 'request', 'b'], run)), 'wire_malformed');
  refusal(() => decodeWinfenceFrameBody(body([WINFENCE_BROKER_HEADER, 'job', 'state', 'running', 'request', 'a', 'code', '', 'fresh', 'yes'])), 'wire_malformed');
  refusal(() => decodeWinfenceFrameBody(body([WINFENCE_BROKER_HEADER, 'kill'])), 'wire_malformed');
  refusal(() => decodeWinfenceFrameBody(body([WINFENCE_BROKER_HEADER, 'probe', 'x', 'y'])), 'wire_malformed');
});

test('foreign: another header, an unknown kind, a bad value or misplaced data is refused (wrong: any frame that parses is obeyed)', () => {
  const cases: Array<[string[], Buffer | null]> = [
    [['timon-winfence-broker/2', 'probe'], null],
    [[WINFENCE_BROKER_HEADER, 'shutdown'], null],
    [[WINFENCE_BROKER_HEADER, 'kill', 'request', 'a b'], null],
    [[WINFENCE_BROKER_HEADER, 'exit', 'code', '007'], null],
    [[WINFENCE_BROKER_HEADER, 'exit', 'code', '4294967296'], null],
    [[WINFENCE_BROKER_HEADER, 'error', 'code', 'anything', 'detail', ''], null],
    [[WINFENCE_BROKER_HEADER, 'stdin'], Buffer.alloc(0)],
    [[WINFENCE_BROKER_HEADER, 'probe'], Buffer.from('x')],
  ];
  for (const [fields, data] of cases) refusal(() => decodeWinfenceFrameBody(body(fields, data)), 'wire_malformed');
  const noNul = body([WINFENCE_BROKER_HEADER, 'probe']).subarray(0, -1);
  refusal(() => decodeWinfenceFrameBody(noNul), 'wire_malformed');
  refusal(() => decodeWinfenceFrameBody(Buffer.from([0xff, 0])), 'wire_malformed');
});

test('data: stdio bytes with NULs and the word data come back whole (wrong: a NUL in the output ends the frame)', () => {
  const bytes = Buffer.from([...Array.from({ length: 256 }, (_, i) => i), 0, 0, ...Buffer.from('data\0')]);
  const [back] = splitAllWinfenceFrames(encodeWinfenceFrame(f('stdout', [], bytes)));
  assert.deepEqual(back!.data, bytes);
});

test('error codes: the TypeScript list is the Rust broker\'s list (wrong: the hull meets a code it maps to the child\'s exit)', () => {
  const src = readFileSync(RUST_FRAME, 'utf8');
  const block = src.slice(src.indexOf('pub const ERROR_CODES'), src.indexOf('];', src.indexOf('pub const ERROR_CODES')));
  const rust = [...block.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...rust].sort(), [...WINFENCE_BROKER_ERROR_CODES].sort());
});

// The ledger -----------------------------------------------------------------

test('ledger: a lost launch answer resolves to the same job and a second launch starts nothing (wrong: the retry runs the mission twice)', () => {
  const ledger = new WinfenceBrokerLedger();
  let starts = 0;
  const launch = (id: string): ReturnType<WinfenceBrokerLedger['begin']> => {
    const r = ledger.begin(id);
    if (r.kind === 'fresh') starts++;
    return r;
  };
  assert.equal(launch('m-1:a').kind, 'fresh');
  // The answer is lost: the hull exits 74 and Timon reads it as an unknown outcome.
  assert.throws(() => readWinfenceLaunchAnswer(undefined, 'm-1:a'), (e: unknown) => e instanceof LaunchOutcomeUnknownError && e.requestId === 'm-1:a');
  assert.deepEqual(ledger.resolve('m-1:a'), { state: 'running', code: null });
  assert.deepEqual(launch('m-1:a'), { kind: 'known', entry: { state: 'running', code: null } });
  ledger.exited('m-1:a', 3);
  assert.deepEqual(launch('m-1:a'), { kind: 'known', entry: { state: 'exited', code: 3 } });
  assert.equal(starts, 1);
  // Wrong: an id the broker never saw reads as a job, and Timon waits forever.
  assert.equal(ledger.resolve('m-1:b'), null);
});

test('ledger: a finished state never changes (wrong: the exit a kill causes overwrites killed)', () => {
  const ledger = new WinfenceBrokerLedger();
  ledger.begin('k');
  ledger.killed('k', 143);
  ledger.exited('k', 0);
  assert.deepEqual(ledger.resolve('k'), { state: 'killed', code: 143 });
  ledger.begin('f');
  ledger.failed('f', 127);
  ledger.exited('f', 0);
  assert.equal(ledger.resolve('f')!.state, 'failed');
});

test('ledger: when full the oldest finished entry goes, a running one never (wrong: eviction lets a running job start twice)', () => {
  const ledger = new WinfenceBrokerLedger();
  for (let i = 0; i < WINFENCE_LEDGER_CAPACITY; i++) assert.equal(ledger.begin(`r${i}`).kind, 'fresh');
  assert.equal(ledger.begin('one-more').kind, 'busy');
  ledger.exited('r7', 0);
  assert.equal(ledger.begin('one-more').kind, 'fresh');
  assert.equal(ledger.resolve('r7'), null);
  assert.equal(ledger.begin('r0').kind, 'known');
  assert.equal(ledger.running, WINFENCE_LEDGER_CAPACITY);
});

test('launch answer: attached, already launched, refused and foreign answers read apart (wrong: a known job reads as a fresh start)', () => {
  const job = (fresh: 'yes' | 'no', id = 'm-1:a'): WinfenceFrame => f('job', [['request', id], ['state', 'running'], ['code', ''], ['fresh', fresh]]);
  assert.deepEqual(readWinfenceLaunchAnswer(job('yes'), 'm-1:a'), { kind: 'attached' });
  assert.deepEqual(readWinfenceLaunchAnswer(job('no'), 'm-1:a'), { kind: 'known', entry: { state: 'running', code: null } });
  assert.deepEqual(readWinfenceLaunchAnswer(f('error', [['code', 'out_of_job'], ['detail', 'x']]), 'm-1:a'), { kind: 'refused', code: 'out_of_job', detail: 'x' });
  // Wrong: an answer for another request id is taken as this launch's.
  assert.throws(() => readWinfenceLaunchAnswer(job('yes', 'm-2:b'), 'm-1:a'), LaunchOutcomeUnknownError);
  assert.throws(() => readWinfenceLaunchAnswer(f('status', [['state', 'ready'], ['running', '0'], ['known', '0'], ['write-guard', 'off']]), 'm-1:a'),
    LaunchOutcomeUnknownError);
});
