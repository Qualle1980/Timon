/**
 * The weekly duplicate pass: off by default, once per ISO week (a missed week runs once at the next
 * look), at most the cap of proposals, a refused pair not proposed again, and no note written.
 * A throw-away vault and a throw-away home: nothing here reads a real vault.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';

import '../tests/helpers/all-backends.js';
const HOME = mkdtempSync(join(tmpdir(), 'timon-dupe-week-home-'));
process.env.TIMON_HOME = HOME;
removeHomeOnExit(HOME);
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { listVaultProposals, rejectVaultProposal } = await import('./vault.js');
const { VAULT_DUPE_PROPOSER, isoWeekKey, runVaultDupeWeek } = await import('./vault-dupe-week.js');

const VAULT = realpathSync(mkdtempSync(join(tmpdir(), 'timon-dupe-week-vault-')));
const configure = (values: Record<string, string>): void => {
  for (const [key, value] of Object.entries(values)) setSetting(key, value);
  invalidateSettingsCache();
};
configure({ TIMON_VAULT_PATH: VAULT });

function writeNote(rel: string, text: string): void {
  const abs = join(VAULT, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}
/** A long enough body that two copies are an exact pair, distinct per `i`. */
const body = (i: number) => `# Note ${i}\n\n${Array.from({ length: 30 }, (_, k) => `topic${i} word${k}`).join(' ')}\n`;
function vaultHashes(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out[abs] = createHash('sha256').update(readFileSync(abs)).digest('hex');
    }
  };
  walk(VAULT);
  return out;
}

// Twelve exact pairs: more than one pass may propose.
for (let i = 0; i < 12; i += 1) {
  writeNote(`A/n${String(i).padStart(2, '0')}.md`, body(i));
  writeNote(`B/n${String(i).padStart(2, '0')}.md`, body(i));
}

const MON = new Date(2026, 11, 7, 10, 0, 0).getTime(); // Monday of 2026-W50
const SUN = new Date(2026, 11, 13, 22, 0, 0).getTime(); // same week, Sunday
const NEXT = new Date(2026, 11, 14, 9, 0, 0).getTime(); // 2026-W51

test('the ISO week: Monday to Sunday is one week, and the year turns with its Thursday', () => {
  assert.equal(isoWeekKey(MON), '2026-W50');
  assert.equal(isoWeekKey(SUN), '2026-W50');
  assert.equal(isoWeekKey(NEXT), '2026-W51');
  assert.equal(isoWeekKey(new Date(2027, 0, 1, 12).getTime()), '2026-W53');
  assert.equal(isoWeekKey(new Date(2026, 0, 1, 12).getTime()), '2026-W01');
});

test('off by default: nothing runs and nothing is recorded', () => {
  assert.deepEqual(runVaultDupeWeek(MON), { ran: false, reason: 'off' });
  assert.deepEqual(listVaultProposals(), []);
});

test('on: one pass opens at most the cap of proposals and writes no note', () => {
  configure({ TIMON_VAULT_DUPES_WEEKLY: 'true' });
  const before = vaultHashes();
  const r = runVaultDupeWeek(MON);
  assert.equal(r.ran, true);
  assert.ok(r.ran && r.candidates >= 12);
  assert.ok(r.ran && r.proposed === 10, 'the cap of ten');
  const open = listVaultProposals('pending');
  assert.equal(open.length, 10);
  assert.ok(open.every((p) => p.proposer === VAULT_DUPE_PROPOSER && p.kind === 'DUPLICATE'));
  assert.deepEqual(vaultHashes(), before, 'a proposal writes nothing to the vault');
});

test('the same week never runs twice, a later week runs once and adds no second proposal of a pair', () => {
  assert.deepEqual(runVaultDupeWeek(SUN), { ran: false, reason: 'done_this_week' });
  const r = runVaultDupeWeek(NEXT);
  assert.ok(r.ran);
  assert.equal(listVaultProposals('pending').length, 12, 'only the two pairs left over are added');
  assert.deepEqual(runVaultDupeWeek(NEXT + 3_600_000), { ran: false, reason: 'done_this_week' });
});

test('a refused pair is not proposed again while both notes stay the same', () => {
  const refused = listVaultProposals('pending')[0]!;
  rejectVaultProposal(refused.id, 'person');
  const r = runVaultDupeWeek(new Date(2026, 11, 21, 9).getTime());
  assert.ok(r.ran && r.proposed === 0);
  assert.equal(listVaultProposals().filter((p) => p.pairKey === refused.pairKey).length, 1);
});

test('without a vault the pass does not run and claims no week', () => {
  configure({ TIMON_VAULT_PATH: join(VAULT, 'missing') });
  assert.deepEqual(runVaultDupeWeek(new Date(2026, 11, 28, 9).getTime()), { ran: false, reason: 'no_vault' });
  configure({ TIMON_VAULT_PATH: VAULT });
  assert.ok(runVaultDupeWeek(new Date(2026, 11, 28, 9).getTime()).ran, 'the week is still open afterwards');
});

test('a skipped folder and checkpoint notes are not proposed, and a note is in at most one proposal of a pass', () => {
  const vault = realpathSync(mkdtempSync(join(tmpdir(), 'timon-dupe-week-noise-')));
  const put = (rel: string, text: string): void => {
    const abs = join(vault, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  };
  // Three copies of one note: three exact pairs, but each note may appear in one proposal only.
  put('C/one.md', body(40));
  put('C/two.md', body(40));
  put('C/three.md', body(40));
  // A pair inside a folder named in the setting, given with a backslash and a trailing slash.
  put('Gen/sync/log/a.md', body(41));
  put('Gen/sync/log/b.md', body(41));
  // A pair of checkpoint snapshots.
  const checkpoint = (i: number) => `---\nstatus: "checkpoint"\n---\n${body(i)}`;
  put('S/c1.md', checkpoint(42));
  put('S/c2.md', checkpoint(42));
  // One ordinary pair that must still be proposed.
  put('D/x.md', body(43));
  put('E/x.md', body(43));
  configure({ TIMON_VAULT_PATH: vault, TIMON_VAULT_DUPES_SKIP: ' Gen\\sync/ , ,other' });
  const before = new Set(listVaultProposals().map((p) => p.id));
  const r = runVaultDupeWeek(new Date(2027, 0, 11, 9).getTime());
  assert.ok(r.ran);
  const added = listVaultProposals().filter((p) => !before.has(p.id));
  const paths = added.flatMap((p) => p.sources.map((s) => s.path));
  assert.equal(added.length, 2, `one proposal of the three copies and the ordinary pair: ${paths.join(', ')}`);
  assert.equal(new Set(paths).size, paths.length, 'no note in two proposals');
  assert.ok(paths.every((p) => !p.startsWith('Gen/') && !p.startsWith('S/')));
  assert.ok(r.ran && r.proposed === 2);
  configure({ TIMON_VAULT_PATH: VAULT, TIMON_VAULT_DUPES_SKIP: '' });
});
