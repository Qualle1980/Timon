/**
 * A mission's own writable folder inside its worker slot (P16d-10).
 *
 * A CLI that keeps its state next to the mission (its configuration, its
 * session store, the pictures it makes: `GROK_HOME`, `CODEX_HOME`) gets that
 * folder under the Timon home, which a slot account cannot open. Under the
 * `windows-account` fence the folder is made inside the slot instead:
 *
 *   <slot>\missions\<mission>\home\<plugin>\
 *
 * The slot account reads and writes it (it lies under its slot root), and so
 * does the daemon: the operator has `Modify` on every slot root
 * (`scripts/winfence/plan-steps.json`), so what Timon writes before a turn and
 * reads after it (the rollout, the pictures) is the same file the CLI used.
 * Unlike `in\`, the folder outlives the launch: the next turn resumes the
 * session it holds, so the mission keeps the slot its folder is in. It goes
 * when the mission is done with.
 *
 * Three things a provider writes for the operator cannot be used there, and
 * are settled here for every backend, never per adapter:
 *
 *  - the sign-in: the operator's own file is never linked or copied into a
 *    slot. The slot account signed in itself, in its own profile
 *    (`C:\Users\timon-wN\.codex\auth.json`); the mission's folder gets a link
 *    to that file, so a token the CLI refreshes is written to the one file
 *    every mission of the slot shares. A slot that never signed in refuses
 *    the launch with the command that signs it in;
 *  - Timon's MCP servers: named by their copy in the protected runtime folder, without
 *    `TIMON_HOME` (`slotMcpServers`);
 *  - the operator's profile written into a configuration: the slot account's
 *    own stands in (`slotProfileText`).
 *
 * Pure but for the injected `SlotFs`: every path is a Windows path whatever
 * the machine the tests run on.
 */
import { win32 } from 'node:path';
import { normalizeWinPath, winFold } from './windows-fence-contract.js';
import { slotCanRead, SlotLaunchRefusal, type SlotFs, type SlotReach } from './windows-slot-files.js';

/** A worker slot as the manifest names it. */
export type SlotSite = { readonly id: string; readonly account: string; readonly root: string; readonly profile: string };

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HOME = 'home';
/** A sign-in file larger than this is none: refused rather than copied. */
const MAX_SIGN_IN_BYTES = 1024 * 1024;

const missionsDir = (root: string): string => win32.join(normalizeWinPath(root), 'missions');

/** `<slot>\missions\<mission>\home`: one folder per provider plugin inside. */
export function slotMissionHomeRoot(root: string, missionId: string): string {
  return win32.join(missionsDir(root), missionId, HOME);
}

/** `<slot>\missions\<mission>\home\<plugin>`: what the plugin hands its CLI as its home. */
export function slotMissionHomeDir(root: string, missionId: string, pluginId: string): string {
  return win32.join(slotMissionHomeRoot(root, missionId), pluginId);
}

/**
 * The missions that keep a home in the slot. Only plain folders count, at
 * every step from the slot root: the slot account writes there, and a link it
 * planted must never be read as a mission's folder.
 */
function homedMissions(root: string, fs: SlotFs): string[] {
  const dir = missionsDir(root);
  if (fs.kind(dir) !== 'dir') return [];
  let names: string[];
  try { names = fs.list(dir); } catch { return []; }
  return names.filter((name) => SEGMENT.test(name)
    && fs.kind(win32.join(dir, name)) === 'dir' && fs.kind(win32.join(dir, name, HOME)) === 'dir');
}

/** The slots that hold the home of `missionId`: one, unless something went wrong. */
export function slotsHoldingMission<S extends SlotSite>(slots: readonly S[], missionId: string, fs: SlotFs): S[] {
  if (!SEGMENT.test(missionId)) return [];
  const wanted = winFold(missionId);
  return slots.filter((slot) => homedMissions(slot.root, fs).some((name) => winFold(name) === wanted));
}

/**
 * The same by the first characters of the mission id, which is all a launch's
 * request file names (`…-mission-<8 chars>-<seq>.policy`): `mine` holds a home
 * of that mission, `others` only homes of other missions.
 */
export function slotsByMissionPrefix<S extends SlotSite>(slots: readonly S[], prefix: string, fs: SlotFs): { mine: S[]; others: S[] } {
  const wanted = winFold(prefix);
  const mine: S[] = [];
  const others: S[] = [];
  for (const slot of slots) {
    const names = homedMissions(slot.root, fs);
    if (names.some((name) => winFold(name).startsWith(wanted))) mine.push(slot);
    else if (names.length > 0) others.push(slot);
  }
  return { mine, others };
}

/**
 * How much of other work a slot holds, for the choice among free slots (C2, App-Test 8: every slot
 * held some, so the choice fell back on the configured order and w3 never ran): every folder under
 * `missions` that is not of the mission `prefix` names, and the shared `repo` a mission left in the
 * slot root before missions had folders of their own. Links count too: they are not this mission's.
 */
export function foreignFolderCount(root: string, prefix: string, fs: SlotFs): number {
  const wanted = winFold(prefix);
  const dir = missionsDir(root);
  let names: string[] = [];
  if (fs.kind(dir) === 'dir') {
    try { names = fs.list(dir); } catch { names = []; }
  }
  const others = names.filter((name) => wanted === '' || !winFold(name).startsWith(wanted)).length;
  return others + (fs.kind(win32.join(normalizeWinPath(root), 'repo')) !== null ? 1 : 0);
}

export type SlotMissionHome = { readonly slot: SlotSite; readonly missionId: string; readonly pluginId: string; readonly dir: string };

/** Every plugin's folder of every mission that keeps a home in one of `slots`. */
export function listSlotMissionHomes(slots: readonly SlotSite[], fs: SlotFs, missionId?: string): SlotMissionHome[] {
  const out: SlotMissionHome[] = [];
  const wanted = missionId === undefined ? null : winFold(missionId);
  for (const slot of slots) {
    for (const name of homedMissions(slot.root, fs)) {
      if (wanted !== null && winFold(name) !== wanted) continue;
      const home = slotMissionHomeRoot(slot.root, name);
      let plugins: string[];
      try { plugins = fs.list(home); } catch { continue; }
      for (const pluginId of plugins) {
        if (SEGMENT.test(pluginId) && fs.kind(win32.join(home, pluginId)) === 'dir') out.push({ slot, missionId: name, pluginId, dir: win32.join(home, pluginId) });
      }
    }
  }
  return out;
}

/**
 * Makes the plugin's folder of the mission in `slot` and returns it. Refuses
 * when a step of the way is not a plain folder: the daemon would write the
 * mission's configuration wherever a planted link leads.
 */
export function openSlotMissionHome(slot: SlotSite, missionId: string, pluginId: string, fs: SlotFs): string {
  if (!SEGMENT.test(missionId) || !SEGMENT.test(pluginId)) {
    throw new SlotLaunchRefusal(`the mission id cannot name a folder in the worker slot ${slot.id}`, 'report this launch; it is a bug of the daemon');
  }
  const dir = slotMissionHomeDir(slot.root, missionId, pluginId);
  const home = win32.dirname(dir);
  for (const step of [missionsDir(slot.root), win32.dirname(home), home, dir]) {
    const kind = fs.kind(step);
    if (kind !== null && kind !== 'dir') {
      throw new SlotLaunchRefusal(
        `${step} in the worker slot ${slot.id} is not a plain folder, so the mission's own folder is not made there`,
        `remove it (as ${slot.account} or as administrator), then start the mission again`,
      );
    }
  }
  fs.mkdir(dir);
  return dir;
}

/**
 * Removes what held a mission's plugin folders once they are gone: the `home`
 * folder when nothing is left in it (a folder parked for a backend switch
 * keeps it), then the mission's folder when that is empty too.
 */
export function tidySlotMissionHomes(slots: readonly SlotSite[], missionId: string, fs: SlotFs): void {
  if (!SEGMENT.test(missionId)) return;
  for (const slot of slots) {
    const missions = missionsDir(slot.root);
    const mission = win32.join(missions, missionId);
    const home = win32.join(mission, HOME);
    if (fs.kind(missions) !== 'dir' || fs.kind(mission) !== 'dir') continue;
    try {
      // A link standing where the folder was is removed as an entry (`SlotFs.remove` never follows one).
      if (fs.kind(home) === 'link' || (fs.kind(home) === 'dir' && fs.list(home).length === 0)) fs.remove(home);
      if (fs.list(mission).length === 0) fs.remove(mission);
    } catch { /* held by a process that still drains: the retention purge comes back */ }
  }
}

/* ── The sign-in ────────────────────────────────────────────────────────── */

/**
 * A sign-in file a provider asked to expose in the mission's folder. In a
 * slot it is the slot account's own file, at the same place in its profile.
 */
export type SlotSignIn = {
  /** The plugin's folder of the mission, in the slot. */
  readonly home: string;
  /** Where the CLI looks for the file, relative to `home` (`auth.json`). */
  readonly name: string;
  /** The file relative to a profile (`.codex\auth.json`). */
  readonly profilePath: string;
  /** The provider, as a person knows it (`Codex`). */
  readonly provider: string;
  /** How a person signs the provider's CLI in (`codex login`); absent when the provider declared none. */
  readonly signInCommand?: string;
};

const plainRelative = (path: string): boolean =>
  path !== '' && !/^[A-Za-z]:/.test(path) && !path.startsWith('\\') && !path.startsWith('/')
  && path.split(/[\\/]/).every((part) => part !== '' && part !== '..' && part !== '.');

/** The slot account's own sign-in file for `signIn`. */
export function slotSignInSource(signIn: Pick<SlotSignIn, 'profilePath'>, slot: SlotSite): string {
  return normalizeWinPath(win32.join(slot.profile, signIn.profilePath));
}

/**
 * Puts the slot account's own sign-in where the mission's CLI reads it: a
 * symbolic link to the one file in the slot's profile, so a token the CLI
 * refreshes reaches every later mission of the slot. Without the right to
 * make links the file is copied, and copied again whenever the slot's own is
 * newer; a refresh made in the mission then stays in the mission, which is
 * said once in the log. Throws `SlotLaunchRefusal` when the slot never signed
 * in, or when its sign-in can be neither linked nor read.
 */
export function exposeSlotSignIn(
  signIn: SlotSignIn,
  reach: SlotReach,
  fs: SlotFs,
  fileExists: (path: string) => boolean,
  warn: (line: string) => void,
): 'link' | 'copy' | 'kept' {
  const { slot } = reach;
  const refuse = (reason: string, nextStep: string): never => { throw new SlotLaunchRefusal(reason, nextStep); };
  if (!plainRelative(signIn.name) || !plainRelative(signIn.profilePath)) {
    return refuse(`the sign-in of ${signIn.provider} cannot be placed in the worker slot ${slot.id}`, 'report this launch; it is a bug of the daemon');
  }
  const source = slotSignInSource(signIn, slot);
  const target = normalizeWinPath(win32.join(signIn.home, signIn.name));
  if (!slotCanRead(target, reach) || !slotCanRead(source, reach)) {
    return refuse(`the sign-in of ${signIn.provider} would lie outside what the worker slot ${slot.id} reads`, 'report this launch; it is a bug of the daemon');
  }
  const command = signIn.signInCommand ?? `the sign-in command of ${signIn.provider}`;
  if (!fileExists(source)) {
    // A daemon that may not even list the slot's profile cannot tell a missing sign-in from one it does not see.
    let blind = false;
    try { fs.list(normalizeWinPath(slot.profile)); } catch { blind = true; }
    if (blind) {
      return refuse(
        `Timon cannot look into the profile of ${slot.account} (${slot.profile}), so it cannot tell whether worker slot ${slot.id} is signed in to ${signIn.provider}`,
        'start Timon with the right to read the slot profiles (it needs the same to find each slot\'s own copy of a CLI), then start the mission again',
      );
    }
    return refuse(
      `Worker slot ${slot.id} is not signed in to ${signIn.provider}: ${source} is missing`,
      `sign it in once as ${slot.account} (run \`${command}\` as that account, see scripts/winfence/README.md, "Slot sign-in"), then start the mission again; `
      + 'the operator\'s own sign-in is never copied into a slot',
    );
  }
  // The folder the file goes into is the daemon's own making; a link the slot account put in its place is replaced, never written through.
  const parent = win32.dirname(target);
  if (fs.kind(parent) !== 'dir') fs.mkdir(parent);
  const had = fs.kind(target);
  const stale = (): boolean => {
    const own = fs.modified?.(source) ?? null;
    const copy = fs.modified?.(target) ?? null;
    return own !== null && copy !== null && own > copy;
  };
  if (had === 'file' && !stale()) return 'kept';
  if (had !== null) fs.remove(target);
  try {
    if (!fs.link) throw new Error('this machine makes no file links');
    fs.link(source, target);
    return 'link';
  } catch (linkError) {
    try {
      const data = fs.read(source);
      if (data.length > MAX_SIGN_IN_BYTES) throw new Error(`${data.length} bytes is no sign-in file`);
      fs.write(target, data);
    } catch (copyError) {
      return refuse(
        `Timon can neither link nor read the sign-in of the worker slot ${slot.id} for ${signIn.provider} (${source}: ${(linkError as Error).message}; ${(copyError as Error).message})`,
        `let the daemon make symbolic links (Windows Developer Mode, or start Timon elevated), then start the mission again; ${slot.account} stays signed in`,
      );
    }
    warn(`[winfence] the sign-in of ${signIn.provider} was copied into the mission's folder in ${slot.id} (no symbolic link possible: ${(linkError as Error).message}). `
      + `A token the CLI refreshes there does not reach ${source}: turn on Windows Developer Mode so the daemon can link it.`);
    return 'copy';
  }
}

/**
 * Writes the files a CLI needs in a configuration folder of its own before its
 * first launch there (claude's `settings.json`). What is already there, the
 * CLI's own or the person's, is left alone; so is a link the slot account put
 * in its place, which is never written through.
 */
export function seedSlotMissionHome(dir: string, seed: ReadonlyArray<{ readonly name: string; readonly text: string }>, fs: SlotFs): void {
  for (const { name, text } of seed) {
    if (!SEGMENT.test(name)) throw new SlotLaunchRefusal(`the file ${name} cannot be placed in the mission's folder`, 'report this launch; it is a bug of the daemon');
    const target = win32.join(normalizeWinPath(dir), name);
    if (fs.kind(target) === null) fs.write(target, text);
  }
}

/* ── What a provider writes for the operator, as the slot reads it ───────── */

/** One stdio server of a launch, in the neutral shape the daemon composes (`ProviderMcpServer`). */
export type SlotMcpStdio = { readonly type: 'stdio'; readonly name: string; readonly command: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> };

/**
 * Never written into a configuration in the slot. `TIMON_HOME` names a folder the slot cannot open;
 * the mission's token (here: the reference a provider is handed for it) reaches the servers through
 * the CLI's own environment, so no provider can write it into a file the slot account keeps.
 */
const MCP_ENV_NEVER: ReadonlySet<string> = new Set(['TIMON_HOME', 'TIMON_DAEMON_TOKEN', 'TIMON_API_TOKEN']);

const PATH_LIKE = /^[A-Za-z]:[\\/]/;

/**
 * The MCP servers of a launch as the slot can start them, before a provider
 * writes them into its CLI's configuration: one of Timon's own scripts is
 * named by its copy in the protected runtime folder (`windows-slot-runtime.ts`), no
 * server gets `TIMON_HOME`, a variable that names the operator's profile
 * names the slot account's. A server of the user's whose program or files the
 * slot cannot read is left out and named in the log; one of Timon's refuses
 * the launch, since the CLI would lose its forms and its tools without a word.
 */
export function slotMcpServers<T extends { readonly type: string; readonly name: string }>(
  servers: readonly T[],
  site: { readonly missionId: string; readonly reach: SlotReach; readonly operatorProfile: string | undefined },
  warn: (line: string) => void,
): T[] {
  const { reach } = site;
  const { slot } = reach;
  // Published at the first of Timon's servers: a launch without one needs no runtime folder.
  let runtimeDir: string | null = null;
  const published = (script: string): string => win32.join(runtimeDir ??= reach.runtime(), win32.basename(script));
  const bin = winFold(normalizeWinPath(reach.binDir));
  const own = (arg: string): boolean => PATH_LIKE.test(arg) && winFold(normalizeWinPath(win32.dirname(arg))) === bin && arg.toLowerCase().endsWith('.mjs');
  const out: T[] = [];
  for (const server of servers) {
    if (server.type !== 'stdio') { out.push(server); continue; }
    const stdio = server as unknown as SlotMcpStdio;
    const timons = stdio.args.some(own);
    const closed = [stdio.command, ...stdio.args].filter((a) => PATH_LIKE.test(a) && !own(a) && !slotCanRead(a, reach));
    if (closed.length > 0) {
      if (timons) {
        throw new SlotLaunchRefusal(
          `Timon's MCP server "${stdio.name}" cannot start in the worker slot ${slot.id}: ${closed[0]} is outside what ${slot.account} can read`,
          'install Node.js machine-wide (C:\\Program Files\\nodejs), then start the mission again',
        );
      }
      warn(`[winfence] MCP server "${stdio.name}" is left out of this launch: it names ${closed[0]}, which the worker slot ${slot.id} cannot read`);
      continue;
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(stdio.env)) {
      if (MCP_ENV_NEVER.has(key.toUpperCase())) continue;
      env[key] = slotProfilePath(value, site.operatorProfile, slot);
    }
    out.push({ ...server, args: stdio.args.map((a) => (own(a) ? published(a) : a)), env } as T);
  }
  return out;
}

/** `value` with the slot account's profile in place of the operator's, when it is a path inside it. */
function slotProfilePath(value: string, operatorProfile: string | undefined, slot: SlotSite): string {
  if (!operatorProfile || !PATH_LIKE.test(value)) return value;
  const own = normalizeWinPath(operatorProfile);
  const path = normalizeWinPath(value);
  if (winFold(path) === winFold(own)) return normalizeWinPath(slot.profile);
  return winFold(path).startsWith(`${winFold(own)}${win32.sep}`) ? normalizeWinPath(win32.join(slot.profile, path.slice(own.length + 1))) : value;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A configuration text with the slot account's profile wherever it names the
 * operator's: a provider writes the user's home for the agent's shell
 * (`HOME`, `USERPROFILE`, `APPDATA` of grok's `[shell_environment_policy]`),
 * and as a worker account the agent has its own. Both spellings a
 * configuration holds are covered: the path as it is, and inside a JSON or
 * TOML string (`C:\\Users\\…`). Only a whole path step is replaced.
 */
export function slotProfileText(text: string, operatorProfile: string | undefined, slot: SlotSite): string {
  if (!operatorProfile || !PATH_LIKE.test(operatorProfile)) return text;
  const from = normalizeWinPath(operatorProfile);
  const to = normalizeWinPath(slot.profile);
  const quoted = (path: string): string => JSON.stringify(path).slice(1, -1);
  let out = text;
  for (const [a, b] of [[quoted(from), quoted(to)], [from, to]] as const) {
    out = out.replace(new RegExp(`${escapeRegExp(a)}(?![A-Za-z0-9_.~-])`, 'gi'), () => b);
  }
  return out;
}
