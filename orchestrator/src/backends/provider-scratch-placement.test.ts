/**
 * P16d-10: a mission's folder outside the Timon home (`MissionScratchPlacement`,
 * `provider-scratch.ts`). A mission that runs as a Windows worker account keeps
 * the folder of its CLI inside its worker slot; this is the daemon's half, on a
 * real file system: a temporary folder stands for the slot (which slot, and what
 * its account reads, is `host/windows-slot-home.test.ts`, on Windows paths).
 *
 * Each test names the wrong variant it catches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TIMON = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-scratch-placement-')));
process.env.TIMON_HOME = TIMON;

const {
  disposeProviderScratch, existingMissionScratchPath, missionScratchIsExternal, missionScratchPath, openMissionScratch, parkProviderScratch,
  purgeProviderScratch, setMissionScratchPlacement,
} = await import('./provider-scratch.js');
type Placement = NonNullable<Parameters<typeof setMissionScratchPlacement>[0]>;
const { adoptGeneratedMedia, allowShowFrom, providerMediaRoots } = await import('./provider-media.js');
const { linkDirectory } = await import('../host/directory-link.js');

const seal = { backend: 'acme', swap: (text: string) => text.replaceAll('{{token}}', 'SWAPPED') } as unknown as Parameters<typeof openMissionScratch>[0]['seal'];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
/** The provider whose missions share their download caches (`SHARED_CACHE_DIRS`). */
const PLUGIN = 'provider-codex';

const listDir = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

/** A worker slot as the daemon sees it: `<slot>/missions/<mission>/home/<plugin>`, and what the placement was asked. */
function slotPlacement(inSlot: () => boolean = () => true) {
  const slot = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-slot-w1-')));
  const links: Array<{ source: string; name: string }> = [];
  const homeOf = (mission: string): string => join(slot, 'missions', mission, 'home');
  const dirOf = (plugin: string, mission: string): string => join(homeOf(mission), plugin);
  const placement: Placement = {
    existing: (plugin, mission) => (existsSync(dirOf(plugin, mission)) ? dirOf(plugin, mission) : null),
    open: ({ pluginId, missionId }) => (inSlot() ? {
      path: dirOf(pluginId, missionId),
      cacheDir: join(slot, 'cache', 'provider-cache'),
      rewrite: (text) => text.replaceAll('OPERATOR_HOME', 'SLOT_HOME'),
      link: (source, name) => { links.push({ source, name }); return 'symlink'; },
    } : null),
    foldersOf: (mission) => listDir(homeOf(mission)).map((pluginId) => ({ dir: dirOf(pluginId, mission), pluginId })),
    all: () => listDir(join(slot, 'missions')).flatMap((missionId) => listDir(homeOf(missionId)).map((pluginId) => ({ dir: dirOf(pluginId, missionId), pluginId, missionId }))),
    tidy(mission) {
      for (const dir of [homeOf(mission), join(slot, 'missions', mission)]) {
        if (existsSync(dir) && listDir(dir).length === 0) rmdirSync(dir);
      }
    },
  };
  return { slot, placement, links, dirOf };
}

function operatorHome(): string {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-scratch-operator-')));
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), 'OPERATOR-SIGN-IN');
  return home;
}

test('a mission that runs in a worker slot gets its folder there, and every reader finds it there (wrong: the folder stays under the Timon home, which the slot account cannot open; or the pictures of a turn are looked for where the CLI never wrote)', () => {
  const { slot, placement, links, dirOf } = slotPlacement();
  setMissionScratchPlacement(placement);
  const home = operatorHome();
  const mission = 'mission-in-slot';
  const scratch = openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: ['.codex'], home });

  assert.equal(scratch.path, dirOf(PLUGIN, mission));
  assert.equal(existsSync(join(TIMON, 'provider-runs', PLUGIN, mission)), false, 'nothing is made under the Timon home');
  assert.equal(missionScratchPath(PLUGIN, mission), scratch.path);
  assert.equal(existingMissionScratchPath(PLUGIN, mission), scratch.path);
  assert.equal(missionScratchIsExternal(PLUGIN, mission), true);

  // The operator's sign-in is never linked or copied into the folder: the placement takes the request over.
  assert.equal(scratch.link(join(home, '.codex', 'auth.json'), 'auth.json'), 'symlink');
  assert.deepEqual(links, [{ source: join(home, '.codex', 'auth.json'), name: 'auth.json' }]);
  assert.equal(scratch.has('auth.json'), false);
  assert.throws(() => scratch.link(join(home, '.codex', 'auth.json'), '../auth.json'), /goes up/, 'a name that leaves the folder is still refused');

  // A configuration is rewritten for the account that runs the mission, after the launch's references are put back; a person's words are not.
  scratch.writeFile('config.toml', 'home = "OPERATOR_HOME"\ntoken = "{{token}}"\n');
  scratch.writeFile('prompt.txt', 'read OPERATOR_HOME for me');
  assert.equal(readFileSync(join(scratch.path, 'config.toml'), 'utf8'), 'home = "SLOT_HOME"\ntoken = "SWAPPED"\n');
  assert.equal(readFileSync(join(scratch.path, 'prompt.txt'), 'utf8'), 'read OPERATOR_HOME for me');

  // The download caches the missions of a slot share lie inside the slot, never in the Timon home.
  assert.equal(realpathSync.native(join(scratch.path, 'cache')), join(slot, 'cache', 'provider-cache', PLUGIN, 'cache'));
  assert.equal(realpathSync.native(join(scratch.path, 'plugins', 'cache')), join(slot, 'cache', 'provider-cache', PLUGIN, 'plugins-cache'));
  assert.equal(existsSync(join(TIMON, 'provider-cache', PLUGIN)), false);

  // What Timon reads after the turn (the pictures the CLI made, what the agent may show) comes from the folder in the slot.
  const generated = join(scratch.path, 'generated_images');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'cat.png'), PNG);
  const media = adoptGeneratedMedia({ missionId: mission, directory: generated, sinceMs: 0, roots: [missionScratchPath(PLUGIN, mission)] });
  assert.equal(media.length, 1);
  assert.equal(media[0]!.kind, 'image');
  allowShowFrom(mission, generated, [missionScratchPath(PLUGIN, mission)]);
  assert.deepEqual(providerMediaRoots(mission), [realpathSync(generated)]);
  // A folder under the Timon home is no longer this mission's: a picture is not adopted from there.
  const stale = join(TIMON, 'provider-runs', PLUGIN, mission, 'generated_images');
  mkdirSync(stale, { recursive: true });
  assert.throws(() => adoptGeneratedMedia({ missionId: mission, directory: stale, sinceMs: 0, roots: [missionScratchPath(PLUGIN, mission)] }), /neither in this mission's scratch folder/);
  setMissionScratchPlacement(null);
});

test('a launch outside the worker fence keeps its folder under the Timon home, with the operator\'s sign-in, whatever a slot still holds (wrong: the operator\'s auth.json is linked into the slot; or the folder of an earlier launch under the Timon home is moved into the slot)', () => {
  let inSlot = true;
  const { placement, links, dirOf } = slotPlacement(() => inSlot);
  setMissionScratchPlacement(placement);
  const home = operatorHome();
  const mission = 'mission-both-ways';
  // A folder the product's provider kept before it became a plugin, with the operator's session store: it stays where it is.
  const legacy = join(TIMON, 'codex-runs', mission);
  mkdirSync(join(legacy, 'sessions'), { recursive: true });
  writeFileSync(join(legacy, 'sessions', 'rollout.jsonl'), '{}');

  const fenced = openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: ['.codex'], home });
  assert.equal(fenced.path, dirOf(PLUGIN, mission));
  assert.equal(existsSync(join(fenced.path, 'sessions')), false, 'the operator\'s old sessions are not moved into the slot');
  assert.equal(existsSync(join(legacy, 'sessions', 'rollout.jsonl')), true);
  writeFileSync(join(fenced.path, 'rollout-in-slot.jsonl'), '{}');

  // The fence is off at the next launch: the folder is under the Timon home, and only there is the operator's sign-in exposed.
  inSlot = false;
  const unfenced = openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: ['.codex'], home });
  assert.equal(unfenced.path, join(TIMON, 'provider-runs', PLUGIN, mission));
  assert.equal(missionScratchPath(PLUGIN, mission), unfenced.path, 'every reader follows the launch');
  assert.equal(missionScratchIsExternal(PLUGIN, mission), false);
  assert.ok(['symlink', 'hardlink', 'copy'].includes(unfenced.link(join(home, '.codex', 'auth.json'), 'auth.json')));
  assert.equal(readFileSync(join(unfenced.path, 'auth.json'), 'utf8'), 'OPERATOR-SIGN-IN');
  assert.deepEqual(links, [], 'the placement was not asked');
  assert.deepEqual(readdirSync(dirOf(PLUGIN, mission)).filter((name) => name.includes('auth')), [], 'nothing of the operator\'s reached the slot');
  // Back in the slot: the folder of the first launch is found again, with what the CLI wrote.
  inSlot = true;
  const again = openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: ['.codex'], home });
  assert.equal(again.path, fenced.path);
  assert.equal(existsSync(join(again.path, 'rollout-in-slot.jsonl')), true);
  setMissionScratchPlacement(null);
});

test('the end of the mission removes its folder from the slot, and a link planted in it is removed, never entered (wrong: the folder stays and binds the slot for good; or the removal follows a junction into a folder of the operator)', () => {
  const { slot, placement, dirOf } = slotPlacement();
  setMissionScratchPlacement(placement);
  const mission = 'mission-ends';
  const scratch = openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: [], home: operatorHome() });
  scratch.writeFile('sessions/2026/rollout.jsonl', '{}');
  // What the slot account could plant: a link out of its folder, to a folder of the operator.
  const operators = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-operator-project-')));
  writeFileSync(join(operators, 'keep.txt'), 'the operator\'s work');
  linkDirectory(operators, join(scratch.path, 'sessions', 'evil'));

  disposeProviderScratch(mission);
  assert.equal(existsSync(dirOf(PLUGIN, mission)), false);
  assert.equal(existsSync(join(slot, 'missions', mission)), false, 'what held the folder goes too');
  assert.equal(readFileSync(join(operators, 'keep.txt'), 'utf8'), 'the operator\'s work', 'the link was removed, not what it points to');
  assert.equal(existsSync(join(slot, 'cache', 'provider-cache', PLUGIN, 'cache')), true, 'the caches the slot\'s missions share stay');
  assert.equal(missionScratchIsExternal(PLUGIN, mission), false);
  assert.equal(missionScratchPath(PLUGIN, mission), join(TIMON, 'provider-runs', PLUGIN, mission));
  setMissionScratchPlacement(null);
});

test('a backend switch parks the folder in the slot and puts it back when the new launch fails (wrong: the new CLI inherits the old sessions, or a failed switch loses the conversation)', () => {
  const { placement, dirOf } = slotPlacement();
  setMissionScratchPlacement(placement);
  const mission = 'mission-switches';
  const scratch = openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: [], home: operatorHome() });
  scratch.writeFile('sessions/rollout.jsonl', 'old thread');

  const parked = parkProviderScratch(mission);
  assert.equal(existsSync(dirOf(PLUGIN, mission)), false, 'the new launch finds no folder');
  assert.equal(existsSync(`${dirOf(PLUGIN, mission)}.handover`), true);
  // The new launch wrote into a fresh folder, then failed.
  const fresh = openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: [], home: operatorHome() });
  fresh.writeFile('sessions/rollout.jsonl', 'new thread');
  parked.restore();
  assert.equal(readFileSync(join(dirOf(PLUGIN, mission), 'sessions', 'rollout.jsonl'), 'utf8'), 'old thread');
  assert.equal(existsSync(`${dirOf(PLUGIN, mission)}.handover`), false);

  // The switch that succeeds drops the parked folder.
  const second = parkProviderScratch(mission);
  second.drop();
  assert.equal(existsSync(`${dirOf(PLUGIN, mission)}.handover`), false);
  assert.equal(existsSync(dirOf(PLUGIN, mission)), false);
  setMissionScratchPlacement(null);
});

test('the retention purge takes the folders slots hold of missions long over, never a live one (wrong: a slot fills up with the folders of finished missions; or a running mission loses its sessions)', () => {
  const { slot, placement, dirOf } = slotPlacement();
  setMissionScratchPlacement(placement);
  // Only the slot's folders are judged here: what the tests above left under the Timon home goes first.
  for (const name of ['provider-runs', 'codex-runs']) rmSync(join(TIMON, name), { recursive: true, force: true });
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  for (const mission of ['slot-live', 'slot-recent', 'slot-old', 'slot-unknown-old']) {
    openMissionScratch({ pluginId: PLUGIN, missionId: mission, seal, credentialDirs: [], home: operatorHome() }).writeFile('sessions/rollout.jsonl', '{}');
  }
  const longAgo = new Date(now - 40 * day);
  utimesSync(dirOf(PLUGIN, 'slot-unknown-old'), longAgo, longAgo);
  const lifetimes: Record<string, { live: boolean; endedAt: number | null }> = {
    'slot-live': { live: true, endedAt: null },
    'slot-recent': { live: false, endedAt: now - day },
    'slot-old': { live: false, endedAt: now - 40 * day },
  };
  const outcome = purgeProviderScratch((mission) => lifetimes[mission] ?? null, 30 * day, now);
  assert.deepEqual([...outcome.removed].sort(), ['slot-old', 'slot-unknown-old']);
  assert.equal(outcome.keptLive, 1);
  assert.equal(outcome.keptRecent, 1);
  assert.deepEqual(listDir(join(slot, 'missions')).sort(), ['slot-live', 'slot-recent']);
  assert.equal(existsSync(join(dirOf(PLUGIN, 'slot-live'), 'sessions', 'rollout.jsonl')), true);
  setMissionScratchPlacement(null);
});
