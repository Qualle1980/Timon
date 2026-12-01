/**
 * P16d-10: which launches get their provider's folder inside a Windows worker
 * slot, and what the daemon hands the fence for them (`slot-mission-home.ts`).
 * The fence is made up and every path is spelled as a Windows path, so these
 * run the same on Linux CI; where the folder lies in a slot and what the slot
 * account reads is `host/windows-slot-home.test.ts`.
 *
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WinfenceMissionHome } from './host/windows-fence.js';
import { SlotLaunchRefusal, type SlotReach } from './host/windows-slot-files.js';
import { createSlotHomes } from './slot-mission-home.js';

const HOME = 'D:\\timon-live-home';
const BIN = 'D:\\wt\\timon-live5\\orchestrator\\bin';
const OPERATOR = 'C:\\Users\\ahmad';
const W1 = 'D:\\TimonWorkers\\w1';
const P1 = 'C:\\Users\\timon-w1';
const MISSION = 'aaaaaaaa-0000-4000-8000-00000000000a';
const SLOT = { id: 'w1' as const, account: 'timon-w1', sid: 'S-1-5-21-1-2-3-1001', root: W1, profile: P1, task: { name: 'TimonWinfence-w1', guid: '{1}' }, capabilitySid: 'S-1-5-21-10-20-30-41' };
// P16d-11: Timon's MCP scripts are named where the slots only read them, never by a copy inside the slot.
const SET = 'W:\\runtime\\0123456789abcdef';
const REACH: SlotReach = { slot: SLOT, systemDrive: 'C:', timonHome: HOME, binDir: BIN, runtimeRoot: 'W:\\runtime', runtime: () => SET, closed: [OPERATOR, HOME] };
const dirOf = (plugin: string, mission = MISSION): string => `${W1}\\missions\\${mission}\\home\\${plugin}`;

/** A worker fence that makes every folder it is asked for in w1, and says what it was asked. */
function host(over: { fenced?: boolean; perMission?: readonly string[]; claudeHome?: 'profile' | 'mission'; dirs?: readonly string[] } = {}) {
  const asked: Array<[string, string, string]> = [];
  const warnings: string[] = [];
  const dirs = new Set((over.dirs ?? []).map((dir) => dir.toUpperCase()));
  const tidied: string[] = [];
  let fenced = over.fenced ?? true;
  const fence = {
    missionHome(missionId: string, pluginId: string, mode: 'find' | 'open'): WinfenceMissionHome | null {
      asked.push([missionId, pluginId, mode]);
      const site = { slot: SLOT, dir: dirOf(pluginId, missionId), reach: REACH, cacheDir: `${W1}\\cache\\provider-cache` };
      return mode === 'open' || dirs.has(site.dir.toUpperCase()) ? site : null;
    },
    missionHomes: () => [{ slot: SLOT, missionId: MISSION, pluginId: 'provider-codex', dir: dirOf('provider-codex') }],
    tidyMissionHomes: (missionId: string) => { tidied.push(missionId); },
  };
  const homes = createSlotHomes({
    fence: () => fence,
    fenced: () => fenced,
    perMission: (backend) => (over.perMission ?? ['codex', 'grok', 'codex@work']).includes(backend),
    operatorProfile: () => OPERATOR,
    describe: (backend) => ({ provider: backend === 'grok' ? 'Grok (xAI)' : backend.startsWith('claude') ? 'Claude Code' : 'Codex (GPT)', signInCommand: `${backend} login` }),
    fetchesAccountConnectors: (backend) => backend === 'claude' || backend === 'kimi',
    claudeHome: () => over.claudeHome ?? 'profile',
    isDir: (path) => dirs.has(path.toUpperCase()),
    warn: (line) => { warnings.push(line); },
  });
  return { homes, asked, tidied, warnings, setFenced: (value: boolean) => { fenced = value; } };
}

const launchOf = (pluginId: string, backend: string, missionId = MISSION) => ({ pluginId, missionId, backend, credentialDirs: [`.${backend.split('@')[0]}`] });

test('only a mission launch on a backend that keeps its sessions per mission gets its folder in the slot (wrong: a one-shot summary or claude gets a folder nothing will settle; or grok keeps GROK_HOME in the Timon home and is refused)', () => {
  const { homes, asked } = host();
  // A launch that is no mission launch (a one-shot summary, doctor's coverage check): the Timon home, as before.
  assert.equal(homes.placement.open(launchOf('provider-codex', 'codex')), null);
  assert.deepEqual(asked, []);
  assert.equal(homes.launchHome(MISSION), undefined);

  homes.begin(MISSION);
  // claude keeps its sessions in the slot account's own profile: its few files are copied into `in\` at each launch (P16d-9).
  assert.equal(homes.placement.open(launchOf('provider-claude', 'claude')), null);
  const site = homes.placement.open(launchOf('provider-grok', 'grok'))!;
  assert.equal(site.path, dirOf('provider-grok'));
  assert.equal(site.path.toUpperCase().startsWith(HOME.toUpperCase()), false);
  assert.equal(site.cacheDir, `${W1}\\cache\\provider-cache`);
  assert.deepEqual(asked, [[MISSION, 'provider-grok', 'open']]);
  // Asked again in the same launch (the MCP plan, a second scratch call): the same folder, the fence is not asked twice.
  assert.equal(homes.placement.open(launchOf('provider-grok', 'grok'))!.path, site.path);
  assert.equal(asked.length, 1);
  assert.deepEqual(homes.launchHome(MISSION), { dir: dirOf('provider-grok'), signIns: [] });

  // A configuration the provider writes names the slot account's profile, not the operator's.
  assert.equal(site.rewrite!('HOME = "C:\\\\Users\\\\ahmad"'), 'HOME = "C:\\\\Users\\\\timon-w1"');
});

test('the sign-in a provider asks to link is recorded as the slot account\'s own, never linked from the operator (wrong: the operator\'s auth.json path is handed to the fence, or a sign-in Timon keeps in its home is taken for the slot\'s)', () => {
  const { homes } = host();
  homes.begin(MISSION);
  const site = homes.placement.open(launchOf('provider-codex', 'codex'))!;
  // The provider names the operator's file; what the fence gets is where the same file lies in a profile.
  assert.equal(site.link(`${OPERATOR}\\.codex\\auth.json`, 'auth.json'), 'symlink');
  assert.deepEqual(homes.launchHome(MISSION), {
    dir: dirOf('provider-codex'),
    signIns: [{ name: 'auth.json', profilePath: '.codex\\auth.json', provider: 'Codex (GPT)', signInCommand: 'codex login' }],
  });
  assert.equal(JSON.stringify(homes.launchHome(MISSION)).includes('ahmad'), false, 'no path of the operator is handed on');

  // The host's sign-in kept by Timon, or one an operator variable moved: the slot's own is still in the provider's folder.
  site.link(`${HOME}\\backend-accounts\\hostcodex\\auth.json`, 'auth.json');
  assert.deepEqual(homes.launchHome(MISSION)!.signIns, [{ name: 'auth.json', profilePath: '.codex\\auth.json', provider: 'Codex (GPT)', signInCommand: 'codex login' }]);

  // The next launch: a provider that links only once (grok) is still settled, the folder is the same.
  homes.begin(MISSION);
  assert.equal(homes.launchHome(MISSION), undefined, 'nothing counts for a launch before it opened its folder');
  homes.placement.open(launchOf('provider-codex', 'codex'));
  assert.equal(homes.launchHome(MISSION)!.signIns.length, 1);

  // A subscription account signs in in a folder of the Timon home: said, not run on the slot's own account without a word.
  const other = 'bbbbbbbb-0000-4000-8000-00000000000b';
  homes.begin(other);
  assert.throws(() => homes.placement.open(launchOf('provider-codex', 'codex@work', other)),
    (err: unknown) => err instanceof SlotLaunchRefusal && /subscription account of codex@work/.test(err.reason) && /without an account/.test(err.nextStep));
});

test('a launch outside the worker fence opens nothing in a slot, and the mission\'s end clears what the daemon remembers (wrong: with the fence off the folder is still made in the slot and the CLI runs there as the operator)', () => {
  const { homes, asked, tidied, setFenced } = host({ fenced: false });
  homes.begin(MISSION);
  assert.equal(homes.placement.open(launchOf('provider-codex', 'codex')), null);
  assert.equal(homes.launchHome(MISSION), undefined);
  assert.deepEqual(asked, []);
  // What exists in a slot is still found, for the readers and for the mission's end.
  assert.equal(homes.placement.existing('provider-codex', MISSION), null);
  assert.deepEqual(asked, [[MISSION, 'provider-codex', 'find']]);
  assert.deepEqual(homes.placement.foldersOf(MISSION), [{ dir: dirOf('provider-codex'), pluginId: 'provider-codex' }]);
  assert.deepEqual(homes.placement.all(), [{ dir: dirOf('provider-codex'), pluginId: 'provider-codex', missionId: MISSION }]);

  setFenced(true);
  homes.begin(MISSION);
  homes.placement.open(launchOf('provider-codex', 'codex'))!.link(`${OPERATOR}\\.codex\\auth.json`, 'auth.json');
  assert.equal(homes.launchHome(MISSION)!.signIns.length, 1);
  homes.placement.tidy(MISSION);
  assert.deepEqual(tidied, [MISSION]);
  assert.equal(homes.launchHome(MISSION), undefined);
  // A one-shot named after the same id later is no mission launch again.
  assert.equal(homes.placement.open(launchOf('provider-codex', 'codex')), null);
});

test('the MCP servers of a launch are composed for its slot whatever the provider asks first (wrong: the plugin that asks for the plan before its folder writes D:\\timon-live-home and the daemon\'s own scripts into config.toml)', () => {
  const { homes, asked } = host();
  const servers = [
    { role: 'timon', type: 'stdio', name: 'timon', command: 'node', args: [`${BIN}\\timon-mcp.mjs`], env: { TIMON_ORCH_URL: 'http://localhost:3000', TIMON_HOME: HOME, TIMON_API_TOKEN: 'reference' } },
    { role: 'user', type: 'http', name: 'relay', url: 'http://127.0.0.1:3000/mcp-relay/r/jarvis', headers: {} },
  ];
  // No mission launch: the plan is the daemon's own, untouched.
  assert.equal(homes.mcpServers(launchOf('provider-codex', 'codex'), servers), servers);
  assert.equal(homes.script(MISSION, `${BIN}\\timon-mcp.mjs`), `${BIN}\\timon-mcp.mjs`);

  homes.begin(MISSION);
  const forSlot = homes.mcpServers(launchOf('provider-codex', 'codex'), servers);
  assert.deepEqual(asked, [[MISSION, 'provider-codex', 'open']], 'the plan opens the folder when the provider did not yet');
  assert.deepEqual(forSlot, [
    { role: 'timon', type: 'stdio', name: 'timon', command: 'node', args: [`${SET}\\timon-mcp.mjs`], env: { TIMON_ORCH_URL: 'http://localhost:3000' } },
    servers[1],
  ]);
  assert.equal(homes.script(MISSION, `${BIN}\\permission-mcp.mjs`), `${SET}\\permission-mcp.mjs`);
  assert.equal(JSON.stringify(forSlot).toUpperCase().includes(HOME.toUpperCase()), false);
});

test('P16d-11: a launch as a worker account on a CLI that fetches its account\'s connectors gets Timon\'s servers only; outside the fence nothing changes (wrong: a slot signed in to the operator\'s claude.ai account drives the PC through its remote desktop connector; or the operator\'s own missions lose their connectors)', () => {
  const { homes, setFenced } = host();
  assert.equal(homes.cutsAccountConnectors('claude'), true);
  assert.equal(homes.cutsAccountConnectors('kimi'), true, 'another profile on the same CLI');
  // A CLI whose MCP servers are only the ones its mission's configuration names needs no such launch.
  assert.equal(homes.cutsAccountConnectors('codex'), false);
  assert.equal(homes.cutsAccountConnectors('grok'), false);
  // The fence is off or not ready: the launch runs as the operator, with the operator's own connectors, as before.
  setFenced(false);
  assert.equal(homes.cutsAccountConnectors('claude'), false);
});

/* ── C0: a claude mission's own config folder (`host.isolation.windows.claudeHome`) ── */

const CLAUDE_SIGN_IN = { name: '.credentials.json', profilePath: '.claude\\.credentials.json', provider: 'Claude Code', signInCommand: 'claude login' };
const OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';

test('C0: with claudeHome left at profile a claude launch opens nothing in the slot (wrong: the switch, off by default, still moves claude out of the slot profile)', () => {
  const { homes, asked } = host();
  homes.begin(MISSION, null);
  assert.equal(homes.placement.open(launchOf('provider-claude', 'claude')), null);
  assert.equal(homes.launchHome(MISSION), undefined);
  assert.deepEqual(asked, []);
});

test('C0: with claudeHome mission a new claude mission gets its own folder, the slot\'s .credentials.json and its config variable (wrong: every claude mission of a slot shares one transcript folder in the slot profile)', () => {
  const { homes } = host({ claudeHome: 'mission' });
  homes.begin(MISSION, null);
  const site = homes.placement.open(launchOf('provider-claude', 'claude'))!;
  assert.equal(site.path, dirOf('provider-claude'));
  const home = homes.launchHome(MISSION)!;
  assert.equal(home.dir, dirOf('provider-claude'));
  assert.deepEqual(home.signIns, [CLAUDE_SIGN_IN]);
  assert.equal(home.configDir?.env, 'CLAUDE_CONFIG_DIR');
  assert.deepEqual(home.configDir?.seed.map((file) => [file.name, JSON.parse(file.text)]), [['settings.json', { cleanupPeriodDays: 3650 }]]);
  assert.equal(JSON.stringify(home).includes('ahmad'), false, 'no path of the operator is handed on');

  // A second mission on the same slot: its own folder.
  homes.begin(OTHER, null);
  homes.placement.open(launchOf('provider-claude', 'claude', OTHER));
  assert.equal(homes.launchHome(OTHER)!.dir, dirOf('provider-claude', OTHER));
  assert.notEqual(homes.launchHome(OTHER)!.dir, homes.launchHome(MISSION)!.dir);

  // Codex is unchanged: no config variable, only what it asked to link.
  const third = 'cccccccc-0000-4000-8000-00000000000c';
  homes.begin(third, null);
  homes.placement.open(launchOf('provider-codex', 'codex', third));
  assert.deepEqual(homes.launchHome(third), { dir: dirOf('provider-codex', third), signIns: [] });
});

test('C0: a claude mission begun on the slot profile keeps it after the switch, said once; one whose folder holds its sessions resumes there (wrong: --resume looks in an empty mission folder and the conversation is lost)', () => {
  const { homes, warnings } = host({ claudeHome: 'mission', dirs: [dirOf('provider-claude', OTHER), `${dirOf('provider-claude', OTHER)}\\projects`] });
  homes.begin(MISSION, 'session-1');
  assert.equal(homes.placement.open(launchOf('provider-claude', 'claude')), null);
  assert.equal(homes.launchHome(MISSION), undefined);
  homes.begin(MISSION, 'session-1');
  homes.placement.open(launchOf('provider-claude', 'claude'));
  assert.deepEqual(warnings.filter((line) => line.includes('keeps the slot profile')), [
    `[fence] claude mission ${MISSION.slice(0, 8)} keeps the slot profile (started before claudeHome=mission)`,
  ]);

  homes.begin(OTHER, 'session-2');
  assert.equal(homes.placement.open(launchOf('provider-claude', 'claude', OTHER))!.path, dirOf('provider-claude', OTHER));
  assert.equal(homes.launchHome(OTHER)!.configDir?.env, 'CLAUDE_CONFIG_DIR');
});

test('C0: a claude subscription account is unchanged by the switch (wrong: claude@work is refused, or moved into a mission folder without its own sign-in)', () => {
  const { homes, asked } = host({ claudeHome: 'mission' });
  homes.begin(MISSION, null);
  assert.equal(homes.placement.open(launchOf('provider-claude', 'claude@work')), null);
  assert.deepEqual(asked, []);
});
