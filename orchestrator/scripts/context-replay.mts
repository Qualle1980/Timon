/**
 * P14 S0 offline replay (no provider call, no quota).
 *
 *   node --import tsx scripts/context-replay.mts --fixture <file.json>
 *   node --import tsx scripts/context-replay.mts --events <events.json> \
 *        --instructions-bytes <n> --tools-bytes <n> --tool-count <n> [--write-fixture <out.json>]
 *
 * `--events` takes a JSON array of `{ type, payload }` (a mission's events) and
 * sanitizes it first: only sizes reach the fixture. Prints the per-request
 * measurements and the summary as JSON.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fixtureFromEvents, replayFixture, type ReplayFixture } from '../src/context/replay.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function num(name: string): number {
  const v = Number(arg(name));
  if (!Number.isSafeInteger(v) || v < 0) throw new Error(`--${name} needs a non-negative integer`);
  return v;
}

let fixture: ReplayFixture;
const fixtureFile = arg('fixture');
const eventsFile = arg('events');
if (fixtureFile) {
  fixture = JSON.parse(readFileSync(fixtureFile, 'utf8')) as ReplayFixture;
} else if (eventsFile) {
  const events = JSON.parse(readFileSync(eventsFile, 'utf8')) as Array<{ type: string; payload: unknown }>;
  fixture = fixtureFromEvents(events, {
    instructionsBytes: num('instructions-bytes'), toolsBytes: num('tools-bytes'), toolCount: num('tool-count'),
  });
  const out = arg('write-fixture');
  if (out) writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`);
} else {
  console.error('usage: context-replay.mts --fixture <file> | --events <file> --instructions-bytes n --tools-bytes n --tool-count n');
  process.exit(2);
}

const result = await replayFixture(fixture);
console.log(JSON.stringify(result, null, 2));
if (!result.wireEqual) process.exitCode = 1;
