import assert from 'node:assert/strict';
import test from 'node:test';
import { backupStamp, takeOverGeneralLayout, type TakeoverIo } from './general-layout-takeover';
import { MAX_PRESETS, readPresets, writePresets, type LayoutPreset } from './layout-presets';

const HOME = 'v2.home';
const GENERAL = 'v2.general';

/** The daemon's rows, in memory, and the same io the presets menu builds over them. */
function rig(rows: Map<string, unknown>, failing: { backup?: boolean; home?: boolean } = {}) {
  const writes: string[] = [];
  const io: TakeoverIo = {
    readGeneral: async () => ({ ok: true, raw: rows.get(`${GENERAL}.widgets`) ?? null }),
    captureHome: async () => {
      const out: Record<string, unknown> = {};
      for (const [scope, layout] of rows) if (scope.startsWith(`${HOME}.`) && scope !== `${HOME}.shared-presets`) out[scope.slice(HOME.length + 1)] = layout;
      return out;
    },
    commitBackup: async (change) => {
      writes.push('presets');
      if (failing.backup) return { ok: false, error: 'write-failed' };
      rows.set(`${HOME}.shared-presets`, writePresets(change(readPresets(rows.get(`${HOME}.shared-presets`)))));
      return { ok: true };
    },
    writeHome: async (raw) => {
      writes.push('home');
      if (failing.home) return false;
      rows.set(`${HOME}.widgets`, raw);
      return true;
    },
  };
  return { io, writes };
}

const mine = [{ id: 'plugin:@timon/agents:tasks', rail: 'centre', rang: 0, hauteur: 400 }];
const generals = [
  { id: 'plugin:@timon/agent-chat:main', rail: 'centre', rang: 0, hauteur: 520, heightMode: 'fill' },
  { id: 'plugin:@timon/kanban:landings', rail: 'droite', rang: 0, hauteur: 320, group: 'stack:general-review' },
];

test('without the click nothing moves: the stored cockpit and the /general row stay as they are', () => {
  const rows = new Map<string, unknown>([[`${HOME}.widgets`, mine], [`${GENERAL}.widgets`, generals]]);
  rig(rows);
  assert.deepEqual(rows.get(`${HOME}.widgets`), mine);
  assert.deepEqual(rows.get(`${GENERAL}.widgets`), generals);
  assert.equal(rows.has(`${HOME}.shared-presets`), false);
});

test('the click saves the cockpit as a layout first, then copies the /general cards, and keeps the source', async () => {
  const rows = new Map<string, unknown>([
    [`${HOME}.widgets`, mine], [`${HOME}.columns`, { left: 300 }], [`${GENERAL}.widgets`, generals],
  ]);
  const { io, writes } = rig(rows);
  const out = await takeOverGeneralLayout(io, [], 'Cockpit vor Übernahme 2026-12-14 09:30', 1);
  assert.ok(out.ok);
  assert.deepEqual(writes, ['presets', 'home'], 'the backup before the copy');
  assert.deepEqual(rows.get(`${HOME}.widgets`), generals, 'the cockpit holds the /general cards');
  assert.deepEqual(rows.get(`${GENERAL}.widgets`), generals, 'the source is not erased');
  const [backup] = readPresets(rows.get(`${HOME}.shared-presets`));
  assert.equal(backup?.name, 'Cockpit vor Übernahme 2026-12-14 09:30');
  assert.deepEqual(backup?.scopes, { widgets: mine, columns: { left: 300 } }, 'the backup holds the cockpit as it was');
  assert.equal(out.ok && out.backup.id, backup?.id);
});

test('no backup, no copy: a refused save or a full list leaves the cockpit untouched', async () => {
  const start = () => new Map<string, unknown>([[`${HOME}.widgets`, mine], [`${GENERAL}.widgets`, generals]]);

  const refused = start();
  const a = rig(refused, { backup: true });
  assert.deepEqual(await takeOverGeneralLayout(a.io, [], 'Backup'), { ok: false, error: 'write-failed' });
  assert.deepEqual(a.writes, ['presets']);
  assert.deepEqual(refused.get(`${HOME}.widgets`), mine);

  const full = start();
  const b = rig(full);
  const twelve: LayoutPreset[] = Array.from({ length: MAX_PRESETS }, (_, i) => ({ id: `p${i}`, name: `L${i}`, createdAt: 0, scopes: {} }));
  assert.deepEqual(await takeOverGeneralLayout(b.io, twelve, 'Backup'), { ok: false, error: 'too-many' });
  assert.deepEqual(b.writes, [], 'nothing written');

  const taken = start();
  const c = rig(taken);
  const named: LayoutPreset[] = [{ id: 'x', name: 'backup', createdAt: 0, scopes: {} }];
  assert.deepEqual(await takeOverGeneralLayout(c.io, named, 'Backup'), { ok: false, error: 'duplicate-name' });
  assert.deepEqual(c.writes, []);
  assert.deepEqual(taken.get(`${HOME}.widgets`), mine);
});

test('nothing stored on /general, or a read that failed: nothing is written', async () => {
  const empty = new Map<string, unknown>([[`${HOME}.widgets`, mine]]);
  const a = rig(empty);
  assert.deepEqual(await takeOverGeneralLayout(a.io, [], 'Backup'), { ok: false, error: 'nothing' });
  assert.deepEqual(a.writes, []);

  const b = rig(new Map([[`${GENERAL}.widgets`, generals]]));
  b.io.readGeneral = async () => ({ ok: false, raw: null });
  assert.deepEqual(await takeOverGeneralLayout(b.io, [], 'Backup'), { ok: false, error: 'take-over' });
  const c = rig(new Map([[`${GENERAL}.widgets`, generals]]));
  c.io.captureHome = async () => null;
  assert.deepEqual(await takeOverGeneralLayout(c.io, [], 'Backup'), { ok: false, error: 'capture' });
  assert.deepEqual([...b.writes, ...c.writes], []);
});

test('the backup name carries a short local date that fits a layout name', () => {
  assert.equal(backupStamp(new Date(2026, 11, 4, 9, 5)), '2026-12-04 09:05');
});

test('the presets menu offers the entry on the cockpit only, while /general holds cards, and on click only', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const menu = readFileSync(join(process.cwd(), 'src', 'components', 'layout-presets-menu.tsx'), 'utf8');
  assert.match(menu, /view === '\/' && formerKey \? `\$\{formerKey\}\.\$\{WIDGETS_SUFFIX\}` : null/);
  assert.match(menu, /\{generalStored && editing !== '' && \(/, 'hidden while nothing is stored on /general');
  assert.match(menu, /onSelect=\{\(e\) => \{ e\.preventDefault\(\); setManaging\(false\); void onTakeOverGeneral\(\); \}\}/);
  // Called from that one handler, nowhere else: no effect copies anything.
  assert.equal(menu.split('takeOverGeneralLayout(').length - 1, 1);
  assert.equal(menu.split('onTakeOverGeneral()').length - 1, 1);
});
