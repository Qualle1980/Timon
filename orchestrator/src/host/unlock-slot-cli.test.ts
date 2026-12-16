/**
 * `timon doctor --unlock-slot` must accept every fence slot (`FENCE_SLOT_IDS`),
 * including the General's `wg`. The HTTP unlock route already does; the CLI used
 * to check `WORKER_SLOT_IDS` only and refuse `wg`.
 *
 * `npm test -- src/host/unlock-slot-cli.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FENCE_SLOT_IDS, GENERAL_SLOT_ID, WORKER_SLOT_IDS } from './windows-fence-manifest.js';
import { createOutsideJournal } from './windows-outside-journal.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = readFileSync(fileURLToPath(new URL('../../bin/timon', import.meta.url)), 'utf8');

test('FENCE_SLOT_IDS is the workers plus the General\'s wg', () => {
  assert.deepEqual([...FENCE_SLOT_IDS], [...WORKER_SLOT_IDS, GENERAL_SLOT_ID]);
  assert.equal(GENERAL_SLOT_ID, 'wg');
});

test('cmdUnlockSlot validates against FENCE_SLOT_IDS (wrong: WORKER_SLOT_IDS refused wg)', () => {
  const unlock = CLI.slice(CLI.indexOf('async function cmdUnlockSlot'));
  assert.match(unlock, /FENCE_SLOT_IDS/, 'the CLI must load every fence slot id');
  assert.doesNotMatch(
    unlock.slice(0, unlock.indexOf('createOutsideJournal')),
    /WORKER_SLOT_IDS/,
    'unlock-slot must not gate on worker slots alone',
  );
  assert.match(CLI, /unlock-slot ID[^\n]*\(w1, w2, w3, or wg\)/, 'help lists wg with the workers');
});

test('the outside journal unlocks wg the same way as a worker slot', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'timon-unlock-wg-')), 'winfence');
  const journal = createOutsideJournal({ dir, now: () => Date.parse('2026-12-16T10:00:00Z') });
  journal.note('wg', 'status state=out_of_job running=0 known=1 write-guard=off\r\noutside at=2026-12-16T10:00:00Z pid=1 image=C:\\x\\a.exe\r\n');
  assert.ok(journal.locked('wg'));
  assert.equal(journal.unlock('wg'), true);
  assert.equal(journal.locked('wg'), null);
});
