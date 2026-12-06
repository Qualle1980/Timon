/**
 * Schema of the configuration file `~/.timon/timon.config.json`.
 *
 * Every key is optional: a missing or empty file must reproduce
 * EXACTLY the current installation (the profile of the running OS, `expert`
 * edition, every module on `auto`). That is the condition for the migration to a
 * config-driven system to change no behaviour on the day it lands.
 *
 * The file is our own format (machine profile, host, daemon, licence, UI).
 * The `settings` section overrides the `settings.ts` registry with the same
 * `TIMON_*` keys; the `modules` section will be translated into plugin entries by
 * `kernel/registry.ts` (Phase 1).
 */
import { z } from 'zod';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { DEFAULT_ADMISSION_LIMITS } from '../admission-defaults.js';

/**
 * Where this daemon is installed, inferred from the location of its own code.
 *
 * The value was hard-coded to the source checkout of the development
 * workstation. Right there, wrong everywhere else, and silently:
 * in a Windows package, `timon service install` registered a task
 * pointing at a non-existent `dist/boot.js`. The task got created, the service never
 * started, and the shell silently fell back on its embedded
 * daemon (observed 12/09/2026). The fallback on `packagedServiceOptions` only
 * covered linux and darwin.
 *
 * `<root>/dist/config/schema.js` compiled, `<root>/src/config/schema.ts`
 * under tsx: two levels up in both cases. A config file
 * keeps the last word, and `TIMON_INSTALL_DIR` above it.
 */
export function defaultInstallDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** Current schema version — incremented on each migration (`config/load.ts`). */
export const CONFIG_VERSION = 1;

export const ProfileSchema = z.enum(['linux-desktop', 'linux-server', 'macos', 'windows']);

/**
 * The profile of an operating system, used when the file names none.
 *
 * A fixed `linux-desktop` default made every config-less home (a test home, a
 * first launch before the wizard writes the file) report a Linux profile on
 * macOS and Windows, in `doctor` and in the boot line. `linux-server` is never
 * guessed: nothing tells a headless Linux from a desktop one reliably.
 */
export function profileForPlatform(platform: NodeJS.Platform): z.infer<typeof ProfileSchema> {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux-desktop';
}
export const EditionSchema = z.enum(['expert', 'lite']);

const ListenSchema = z.object({
  host: z.string().default('127.0.0.1').describe("Listener address; use loopback for local-only access."),
  port: z.number().int().positive().default(3000).describe("TCP listening port."),
});

/** `0.0.0.0` / `::` would be every interface again — the hole TODO #339 closed. */
function isUnspecifiedAddress(value: string): boolean {
  const address = value.trim().replace(/^\[(.*)\]$/, '$1');
  return isIP(address) === 4 ? address === '0.0.0.0' : /^[0:]+$/.test(address);
}

const DaemonListenSchema = ListenSchema.extend({
  /**
   * Extra addresses the daemon also binds, WITHOUT counting as exposed: auth
   * and cookies keep following `host`. Meant for one thing — the Docker bridge
   * gateway (`172.17.0.1`), so a containerised app reaches a loopback daemon.
   * Every process able to reach such an address talks to the daemon
   * unauthenticated: never a LAN address. IP literals only, no wildcard.
   */
  extraHosts: z.array(
    z.string()
      .refine((value) => isIP(value.trim().replace(/^\[(.*)\]$/, '$1')) !== 0, { message: 'an IP address literal' })
      .refine((value) => !isUnspecifiedAddress(value), { message: 'never a wildcard address (0.0.0.0, ::)' }),
  ).default([]).describe("Unauthenticated extra listener addresses, for a container bridge only (e.g. 172.17.0.1)."),
});

export const DaemonSchema = z.object({
  listen: DaemonListenSchema.prefault({}).describe("Network listener configuration."),
  installDir: z.string().default(defaultInstallDir).describe("Absolute orchestrator installation directory; defaults to where this daemon's own code lives."),
  /**
   * Who keeps the daemon alive. `windows` = the logon scheduled task of step
   * 5.7.2 — added when the service became mandatory on the three OSes. Purely
   * additive: no existing file carries it, so no migration.
   * `none` = nobody, i.e. the desktop client runs the daemon itself.
   */
  supervisor: z.enum(['systemd-user', 'launchd', 'windows', 'none']).default('systemd-user').describe("Operating-system supervisor responsible for the daemon."),
  heapMb: z.number().int().positive().default(4096).describe("Maximum Node heap size in MiB."),
  /** `auto` = required as soon as the daemon or the WebUI listens off the loopback, or `behindTlsProxy` is set. */
  auth: z.enum(['auto', 'required', 'off']).default('auto').describe("Daemon authentication mode; auto requires authentication as soon as the daemon or the web app listens off loopback, or behind a TLS proxy."),
  /**
   * Peer addresses allowed to speak for someone else through
   * `X-Forwarded-For` (audit finding #9). Empty by default: the audit trail
   * then records the TCP peer, the only address a client cannot forge. List
   * the reverse proxy's own address here — anything else keeps its socket
   * address in the log even when it sends the header.
   */
  trustedProxies: z.array(z.string()).default([]).describe("Peer addresses trusted to supply forwarded client addresses."),
  /**
   * The daemon listens on the loopback but the browser reaches it over
   * HTTPS through a reverse proxy (Caddy, Tailscale Serve…). `listen.host`
   * alone would then say "plain HTTP" and the session cookie would go out
   * without `Secure` (SECU-USERS U-8). True forces the flag.
   */
  behindTlsProxy: z.boolean().default(false).describe("Force secure session cookies when HTTPS terminates at a reverse proxy."),
});

/** Loopback literals only: a name could resolve elsewhere, a LAN address exposes the proxy. */
function isLoopbackAddress(value: string): boolean {
  const address = value.trim().replace(/^\[(.*)\]$/, '$1');
  if (isIP(address) === 4) return address.startsWith('127.');
  return isIP(address) === 6 && (address === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(address));
}

/**
 * The daemon's egress proxy (TODO #590): missions' outbound traffic is
 * journaled per mission. `log` records every connection without blocking;
 * `allow` answers 403 for hosts outside `allowHosts` (and for every IP
 * literal / private target). The proxy authenticates every client with the
 * mission's own token, and binds the loopback only — it is an open relay for
 * whoever holds a token, so it never faces a network. Port `0` lets the OS
 * pick a free one; missions learn it from the daemon.
 */
export const EgressSchema = z.object({
  mode: z.enum(['log', 'off', 'allow']).default('off')
    .describe("Outbound proxy for missions: off (no proxy, no connection journal, the default), log each connection without blocking, or allow only hosts listed in allowHosts (everything else 403)."),
  host: z.string()
    .refine(isLoopbackAddress, { message: 'a loopback address literal (127.0.0.1, ::1)' })
    .default('127.0.0.1')
    .describe("Loopback address the egress proxy listens on."),
  port: z.number().int().min(0).max(65_535).default(0).describe("Egress proxy port; 0 lets the system choose a free one."),
  allowHosts: z.array(z.string()).default([])
    .describe("Hostnames the proxy may dial when mode is allow; IP literals are never dialled even when listed. Ignored in log and off."),
}).strict();

/** A path the fence grants: absolute or `~/…`, never relative to whatever cwd the daemon has. */
export const FencePathSchema = z.string().refine((p) => p.startsWith('~/') || isAbsolute(p), {
  message: 'must be an absolute path or start with ~/',
});

/**
 * Per-agent or per-project relaxation of the fence (`host/isolation.ts`,
 * `resolveFence`): the agent's entry wins over the project's, which wins over
 * the global values. Kept in the configuration file on purpose — a mission
 * can read neither this file nor write it, so it cannot grant itself one.
 */
export const FenceExceptionSchema = z.object({
  unixSockets: z.enum(['deny', 'allow']).optional().describe("Overrides `host.isolation.unixSockets` for these missions."),
  writable: z.array(FencePathSchema).default([]).describe("Extra writable paths for these missions, added to `host.isolation.writable`."),
}).strict();

/**
 * The Windows job around every mission CLI (P16b slice 3, `host/windows-job.ts`).
 * It ends the whole tree on a stop and caps its memory and process count; it
 * guards no file, so the mission stays `UNFENCED`. Read at every launch:
 * `job: false` applies to the next one, without a restart.
 */
export const WindowsJobSchema = z.object({
  job: z.boolean().default(true).describe("Run each mission CLI on Windows in a job object, so a stop ends its whole process tree; `false` starts missions without it from the next launch on."),
  /** MiB for the whole tree; null = a job without a memory limit. 6144 leaves room for a `next build` (~3 GB) next to the CLI. */
  jobMemoryMb: z.number().int().positive().nullable().default(6144).describe("Memory (MiB) one mission's process tree may commit on Windows before the job ends it; null sets no memory limit."),
  maxProcesses: z.number().int().min(1).max(1024).default(256).describe("Processes one mission's tree may run at once on Windows (1-1024)."),
  /**
   * The `windows-account` fence (P16d, `host/windows-fence.ts`): missions run
   * as a worker account through its broker. Off by default; even on, a mission
   * is fenced only once the fence is provisioned and accepted (readiness
   * binding). Turning it on takes effect at the next daemon start, turning it
   * off at the next launch. Optional rather than defaulted: absent reads as off,
   * and a config without it parses to the same object as before P16d.
   */
  enabled: z.boolean().optional().describe("Run missions on Windows as a separate worker account (the worker fence); needs the provisioned accounts and an accepted setup. Off by default."),
  /** Worker slots the fence may use, in order (absent: w1, w2; w3 runs only when listed); each needs its account from provision-winfence.ps1. */
  slots: z.array(z.enum(['w1', 'w2', 'w3'])).min(1).max(3).refine((s) => new Set(s).size === s.length, 'each slot once')
    .optional().describe("Worker slots (accounts) the Windows worker fence may run missions in."),
  /**
   * The General's own slot and account (`wg`, `timon-general`, provisioned by provision-winfence.ps1).
   * Optional rather than defaulted, like `shareSlots`: absent, the General takes a worker slot as before.
   * Set, the General runs only there (refused while it is not provisioned) and no worker mission does.
   */
  generalSlot: z.literal('wg').optional().describe("Run the General's missions on Windows in their own slot and account (wg, timon-general) instead of a worker slot; the main agent's conversations count as the General's, the work it hands out does not. Absent, the General shares the worker slots."),
  /**
   * A slot account is shared by every mission it runs, so a mission placed in a slot that holds
   * another mission's folder can reach that folder. Optional rather than defaulted, like `enabled`:
   * absent reads as `allow`, today's behaviour, now with a warning in the daemon log.
   */
  shareSlots: z.enum(['allow', 'wait']).optional().describe("When only worker slots holding other missions' folders are free: allow runs the mission there with a warning in the log (the default), wait holds it back until a slot without them is free."),
  /**
   * Where a fenced Claude mission keeps its configuration and transcripts. `profile` (absent reads
   * so): the slot account's own profile, shared by every Claude mission of the slot. `mission`: a
   * folder of the mission inside the slot, with the slot's sign-in linked into it. Optional rather
   * than defaulted, like `shareSlots`, until the token refresh through that link is measured live.
   */
  claudeHome: z.enum(['profile', 'mission']).optional().describe("Where a Claude mission in a Windows worker slot keeps its configuration and conversations: profile shares the slot account's own profile between the slot's missions (the default), mission gives each mission its own folder in the slot."),
  /**
   * The budget for the sum of the worker jobs' commit limits (`jobMemoryMb`
   * each), read by the admission through the `windows-slots` source (P16d-3).
   * Optional, no default: absent, the commitments are reported but not capped.
   */
  totalJobMemoryMb: z.number().int().positive().nullable().optional().describe("Memory (MiB) all Windows worker jobs together may commit; a new start waits while one more job would pass it. Absent: not capped."),
}).strict();

/**
 * Filesystem confinement of a mission (audit finding #4, `host/isolation.ts`).
 *
 * Two policies read it. The masking (`resolveIsolation`, `deny`/`readOnly`/
 * `allow`) needs a launcher that accepts systemd sandboxing directives, which
 * the `--scope` launcher does not. The fence (`resolveFence`, `writable`,
 * `unixSockets`, `exceptions`) is applied by the kernel from inside the launch
 * chain; the reasoning and the measurements are in `host/isolation.ts` and
 * `docs/SECURITY.md` §9.1.
 *
 * Every object of this block is strict: a misspelt key (`writeable`,
 * `unixSocket`) would otherwise be dropped, and the mission would run with
 * a fence other than the one the operator believes they wrote.
 */
export const IsolationSchema = z.object({
  /**
   * `auto` fences missions wherever the host can, and launches them unfenced
   * with a warning elsewhere; `enforce` refuses to launch a mission the host
   * cannot fence; `off` never fences.
   */
  filesystem: z.enum(['auto', 'enforce', 'off']).default('auto').describe("Mission filesystem confinement: `auto` confines missions where the host supports it and warns elsewhere, `enforce` refuses to start a mission that cannot be confined, `off` disables confinement."),
  /** Paths of the user's home a mission may write, besides its own folders. */
  writable: z.array(FencePathSchema).default([]).describe("Extra paths missions may write; the rest of the user's home is read-only to them."),
  /** Unix sockets (Docker, ssh-agent, D-Bus, the session bus) from inside a mission. */
  unixSockets: z.enum(['deny', 'allow']).default('deny').describe("Whether missions may open Unix sockets (Docker, ssh-agent, D-Bus)."),
  exceptions: z.object({
    agents: z.record(z.string(), FenceExceptionSchema).default({}).describe("Confinement exceptions by agent name."),
    projects: z.record(z.string(), FenceExceptionSchema).default({}).describe("Confinement exceptions by project slug."),
  }).strict().prefault({}).describe("Confinement exceptions for some agents or projects."),
  /** Extra paths to mask, absolute or `~/…`. Added to the built-in list. */
  deny: z.array(z.string()).default([]).describe("Additional paths requested to be hidden from missions."),
  /** Paths kept visible but read-only. */
  readOnly: z.array(z.string()).default([]).describe("Paths requested to remain visible but read-only."),
  /** Paths never masked, whatever the built-in list says. Applied last. */
  allow: z.array(z.string()).default([]).describe("Paths exempted from filesystem masking."),
  /**
   * EXTENSION POINT, not implemented (`Host.isolation.runAs`). A real boundary
   * needs the mission to run under another OS account or in a namespace, which
   * needs a privileged helper Timon does not ship. Setting it today is refused
   * loudly rather than honoured silently.
   */
  runAs: z.string().nullable().default(null).describe("Reserved OS-account isolation option; non-null values are currently refused by the runtime."),
  egress: EgressSchema.prefault({}).describe("Outbound network proxy offered to missions."),
  windows: WindowsJobSchema.prefault({}).describe("The Windows job every mission CLI runs in (stop ends the whole tree, memory and process limits); not a file fence."),
}).strict();

/**
 * Adaptive admission of new mission spawns (L1, `admission.ts`): free RAM,
 * commit share and a smoothed CPU value, each with hysteresis, plus slots from
 * the measured need of the running workers. Applies on Windows (loadavg is 0
 * there). Running work is never stopped; only new starts wait.
 *
 * The defaults (`admission-defaults.ts`) come from the owner's measurement of
 * a 15 GiB laptop on 2026-11-29 (`tools/resmon`). A null value means "the default".
 */
const admissionNumber = (description: string) => z.number().nonnegative().nullable().default(null).describe(description);
const admissionPct = (description: string) => z.number().min(0).max(100).nullable().default(null).describe(description);
export const HostResourcesSchema = z.object({
  /** Minimum free physical RAM in MiB before admitting a new spawn; null = the default (1000). */
  minFreeRamMb: z.number().int().nonnegative().nullable().default(null)
    .describe("Minimum free physical RAM (MiB) required to spawn a new mission on Windows; null uses the default (1000)."),
  /** Commit-charge floor; reserved for P16d, unused (the commit share below is what admission reads). */
  minFreeCommitMb: z.number().int().nonnegative().nullable().default(null)
    .describe("Minimum free commit charge (MiB); reserved for P16d."),
  hysteresisMb: admissionNumber("Free RAM above minFreeRamMb (MiB) needed before new starts resume; null uses the default (400)."),
  maxCommitPct: admissionPct("Commit share (%) at which new starts wait; null uses the default (88)."),
  resumeCommitPct: admissionPct("Commit share (%) at which new starts resume; null uses the default (82)."),
  maxCpuPct: admissionPct("Smoothed CPU share (%) at which new starts wait; null uses the default (90)."),
  resumeCpuPct: admissionPct("Smoothed CPU share (%) at which new starts resume; null uses the default (75)."),
  minHoldMs: admissionNumber("Minimum time (ms) a block holds before new starts resume; null uses the default (20000)."),
  reserveMb: admissionNumber("RAM (MiB) kept free when computing how many workers fit; null uses the default (1000)."),
  minHeadroomAfterStartMb: admissionNumber("With no worker running, RAM (MiB) that must stay free after one worker's need before it starts; null uses the default (500)."),
  perWorkerMbDefault: z.number().positive().nullable().default(null).describe("Assumed RAM need of one worker (MiB) until one is measured; null uses the default (700)."),
  maxParallel: z.number().int().min(1).nullable().default(null)
    .describe("Upper bound of workers admission allows at once (at least 1); null uses the default (3)."),
}).strict().superRefine((v, ctx) => {
  // A resume line at or above its block line flips between allow and block
  // at every hold expiry: refused with the values it compared.
  const pairs = [['resumeCommitPct', 'maxCommitPct'], ['resumeCpuPct', 'maxCpuPct']] as const;
  for (const [resume, block] of pairs) {
    const r = v[resume] ?? DEFAULT_ADMISSION_LIMITS[resume];
    const b = v[block] ?? DEFAULT_ADMISSION_LIMITS[block];
    if (r >= b) {
      ctx.addIssue({ code: 'custom', path: [resume], message: `host.resources.${resume} must be below ${block} (${b}); it is ${r}` });
    }
  }
});

export const HostSchema = z.object({
  docker: z.enum(['auto', 'required', 'disabled']).default('auto').describe("Container capability policy."),
  // Only the Linux server deployment ships a Traefik; elsewhere a `true` default
  // claimed one that does not exist, and a Docker Desktop host then reconciled
  // browser containers against it.
  traefik: z.boolean().default(() => process.platform === 'linux').describe("Whether a Traefik deployment is available; defaults to true on Linux only."),
  gui: z.enum(['auto', 'disabled']).default('auto').describe("Native graphical integration policy."),
  /** Absolute path (or `~/…`) of a binary; `null`/absent = looked up in the PATH. */
  binaries: z.record(z.string(), z.string().nullable()).default({}).describe("Binary names mapped to absolute paths; null uses PATH discovery."),
  /** Mission filesystem confinement (audit finding #4). */
  isolation: IsolationSchema.prefault({}).describe("Requested mission filesystem restrictions."),
  /** Spawn admission floors (physical RAM on Windows in P16a). */
  resources: HostResourcesSchema.prefault({}).describe("Host resource admission thresholds for new missions."),
});

export const AppSchema = z.object({
  /**
   * Default `false` — a deliberate departure from plan §4.3.1, which imagined it as `true`.
   * The app runs today in Compose and the orchestrator under systemd: a
   * `true` default would spawn a second Next on :3100 at the next restart
   * of the daemon, without a human gesture, contradicting the rule "missing
   * config file = current behaviour" of this schema. The switch is
   * described in `docs/REBUILD.md`.
   */
  enabled: z.boolean().default(false).describe("Whether this feature is enabled."),
  listen: ListenSchema.prefault({ host: '127.0.0.1', port: 3100 }).describe("Network listener configuration."),
  publicUrl: z.string().default('http://timon.localhost').describe("Public URL through which users reach the web app."),
});

/**
 * Value of a module in `config.modules`:
 * `true` (forced on), `false` (disabled), `"auto"` (on if its host
 * capabilities are present), or an object `{ enabled?, …options }`.
 * The object is `passthrough`: the options are specific to each module.
 */
export const ModuleSettingSchema = z.union([
  z.boolean(),
  z.literal('auto'),
  z.looseObject({ enabled: z.union([z.boolean(), z.literal('auto')]).optional().describe("Whether this feature is enabled.") }),
]);
export type ModuleSetting = z.infer<typeof ModuleSettingSchema>;

export const UiSchema = z.object({
  /** Zone ids (see plan §3.6) hidden even if the module runs. */
  hidden: z.array(z.string()).default([]).describe("UI zone identifiers hidden by instance configuration."),
  home: z.enum(['cockpit', 'chat', 'kanban']).default('cockpit').describe("Initial application destination."),
});

export const DeveloperSchema = z.object({
  /** Unset = resolved by `unsignedPluginsAllowed()` against the key registry, closed since it holds a key. */
  unsignedPlugins: z.boolean().optional().describe("Developer mode: allows unsigned plugins when `true`, on Free as on a paid licence; a licence with a fixed plugin composition still refuses them. Unset or `false` refuses them."),
});

/**
 * Secrets vault (SECRETS-VAULT.md §6.1).
 *
 * `inheritEnv` is an escape hatch, not a feature: `false` (the default) means a
 * mission only receives the system whitelist plus the secrets granted to it,
 * `true` restores the historical behaviour where every agent inherited the
 * whole daemon environment — every token included. It exists so a production
 * breakage can be undone in one gesture while it is being diagnosed, and it is
 * expected to stay `false`.
 */
export const SecretsSchema = z.object({
  inheritEnv: z.boolean().default(false).describe("Allow missions to inherit the daemon environment instead of the restricted system and granted-secret set."),
  /**
   * `auto`: the vault master key goes to the OS keyring when a real probe
   * succeeds, otherwise to the `~/.timon/secret-key` file.
   * `off`: always the file. The fallback is not a degradation — the Secret
   * Service is locked outside a graphical session and absent from a VPS
   * (`docs/SECRETS-VAULT.md` §4.2).
   */
  keyring: z.enum(['auto', 'off']).default('auto').describe("Store the vault master key in an available OS keyring, or use the local key file."),
});

/**
 * What a THIRD-PARTY plugin may do with the capabilities it declared
 * (audit finding #5). Permissions say *which* façade a plugin may call;
 * this section says *how far* that call may go.
 *
 * Every list is empty by default, and an empty list REFUSES (one exception: a
 * signed plugin may spawn without an entry, `spawn.autoApproveSigned`). The three
 * capabilities gated here are exactly the ones that reach the machine's AI
 * subscriptions: spawning missions burns them, `host:exec` calls their CLI
 * directly, and `http:outbound` carries whatever was read back out. Refusing
 * by default costs a config line to the operator who wants one of them, and
 * costs an attacker the whole path. `publicImages` is not one of the three: it
 * reaches public hosts only, carries nothing but a URL and brings back nothing
 * but a checked image, so it is on until the operator turns it off.
 */
export const PluginPolicySchema = z.object({
  spawn: z.object({
    /** Missions a single plugin may spawn per window. `0` refuses outright. */
    max: z.number().int().nonnegative().default(5).describe("Maximum missions one plugin may spawn in a window; zero denies spawning."),
    windowMs: z.number().int().positive().default(3_600_000).describe("Time window in milliseconds."),
    /**
     * Plugin ids allowed to spawn at all. A plugin absent from this list, and not
     * approved by its signature below, is refused and raises an `action_required`
     * card on its FIRST attempt: the operator sees the request instead of
     * discovering it in a quota log.
     */
    approved: z.array(z.string()).default([]).describe("Plugin IDs explicitly approved to spawn missions."),
    /**
     * A built-in or signed plugin declaring `missions:spawn` needs no entry in
     * `approved`: the distributor's signature stands for the consent (decision of
     * 2026-11-02). `false` puts every plugin back behind `approved`.
     */
    autoApproveSigned: z.boolean().default(true).describe("Approve signed and built-in plugins that declare missions:spawn without listing them in approved."),
    /** Plugin ids refused whatever else says, signature and `approved` included. */
    denied: z.array(z.string()).default([]).describe("Plugin IDs refused mission spawning, even when signed or listed in approved."),
  }).prefault({}).describe("Approval and rate limits for plugin mission spawning."),
  /** Binary basenames (or absolute paths) a plugin may `host:exec`. */
  exec: z.object({ allow: z.array(z.string()).default([]).describe("Operator allowlist; an empty list refuses access.") }).prefault({}).describe("Allowed binaries for plugin host execution; built-in denials still apply."),
  /**
   * Projects whose tasks a plugin JOB may read (`kanban:read:project`), keyed by
   * plugin id. A job otherwise sees only the tasks it created; the permission
   * says the plugin asks, this table says the operator agreed, and which projects.
   */
  kanban: z.object({
    projects: z.record(z.string(), z.array(z.string()))
      .default({})
      .describe("Plugin ID to the project slugs its jobs may read tasks of; an absent plugin reads none."),
  }).prefault({}).describe("Operator grants for plugin access to the Kanban."),
  /** Hostnames a plugin may reach; `*.example.com` covers subdomains only. */
  http: z.object({
    allow: z.array(z.string()).default([]).describe("Operator allowlist; an empty list refuses access."),
    /**
     * Hosts opened to ONE plugin, keyed by plugin id (TODO #599). Consenting
     * to the host a plugin's manifest names must not open it to every
     * `http:outbound` plugin, which `allow` would; a plugin reaches `allow`
     * plus its own entry here, never another plugin's. Same form as `allow`.
     */
    byPlugin: z.record(z.string().min(1), z.array(z.string()))
      .default({})
      .describe("Plugin ID to the hostnames that plugin alone may reach, on top of the shared allowlist."),
    /**
     * Who opens a host a USER typed in a plugin connection. `admin` by
     * default: an approved URL becomes reachable by the plugin's `ctx.fetch`.
     */
    connectionApproval: z.enum(['admin', 'owner']).default('admin').describe("Who approves the destination of a user's plugin connection: an administrator, or its owner."),
  }).prefault({}).describe("Allowed outbound hostnames; a wildcard covers subdomains only."),
  /**
   * `ctx.fetchPublicImage` (`http:public-images`): an image from any PUBLIC
   * host, through the SSRF guard, with nothing of the plugin's but the URL.
   * On by default, unlike `http.allow`: the hosts are not known in advance (a
   * mail's sender, its avatar), so an allowlist would have to be opened to
   * everything; the sensitive permission shown at install is the consent, and
   * these fields are how the operator takes it back.
   */
  publicImages: z.object({
    enabled: z.boolean().default(true).describe("Whether plugins that declare http:public-images may fetch images from public hosts."),
    denied: z.array(z.string()).default([]).describe("Plugin IDs refused public image fetches, even when enabled."),
    maxBytes: z.number().int().positive().max(52_428_800).default(5_242_880).describe("Largest image one fetch may return, in bytes; a plugin may ask for less."),
    timeoutMs: z.number().int().positive().max(120_000).default(15_000).describe("Longest one fetch may take, redirects included, in milliseconds."),
    max: z.number().int().nonnegative().default(120).describe("Maximum image fetches one plugin may start in a window; zero denies them."),
    windowMs: z.number().int().positive().default(60_000).describe("Time window in milliseconds."),
  }).prefault({}).describe("Image fetches from public hosts for plugins that declare http:public-images; no host allowlist."),
});

/**
 * Online brute-force protection on the credential endpoints (audit finding
 * #6): login, invitation acceptance and invitation peek.
 *
 * Two buckets are counted for every attempt — the caller's address and the
 * subject it aims at (the submitted email, or the invitation token hash).
 * Both must be under their threshold; a lockout on either refuses. Keying on
 * the submitted email rather than on an existing account is what keeps the
 * answer free of an existence oracle: an unknown address is counted exactly
 * like a real one.
 *
 * `trustProxy` says which address to count. `false` (default) counts the TCP
 * peer, the only address a client cannot forge. `true` counts the first hop of
 * `X-Forwarded-For` — correct ONLY behind a reverse proxy that rewrites the
 * header, since every peer address is then the proxy's and a single attacker
 * would lock every user out.
 */
export const AuthThrottleSchema = z.object({
  enabled: z.boolean().default(true).describe("Whether this feature is enabled."),
  /** Failed attempts allowed inside `windowMs` before the first lockout. */
  maxAttempts: z.number().int().positive().default(5).describe("Failed credential attempts allowed before lockout."),
  /** Idle time after which a bucket that is not locked forgets its failures. */
  windowMs: z.number().int().positive().default(900_000).describe("Time window in milliseconds."),
  /** First lockout; each further failure doubles it, up to `maxLockoutMs`. */
  lockoutMs: z.number().int().positive().default(60_000).describe("Initial credential lockout duration in milliseconds."),
  maxLockoutMs: z.number().int().positive().default(3_600_000).describe("Maximum credential lockout duration in milliseconds."),
  trustProxy: z.boolean().default(false).describe("Use forwarded client addresses for throttling only behind a proxy that rewrites them."),
});

/**
 * Anonymous usage statistics (`@timon/telemetry`). The value accepts anything
 * on purpose: a typed one would refuse the whole file over a `null` or a
 * `"maybe"`, while the telemetry itself (`parseToggle`) reads anything that is
 * not a clear yes or no as NO. Fail-closed for this switch, without taking the
 * rest of the configuration down with it.
 */
export const TelemetrySchema = z.object({
  // Documented as the boolean it is meant to be; accepted as anything.
  enabled: z.unknown().optional().meta({
    type: 'boolean',
    description: "Share anonymous usage statistics: true or false. Unset follows the app setting (off by default); any other value turns sharing off without invalidating the file. The TIMON_TELEMETRY environment variable overrides it.",
  }),
});

/**
 * What a `projects.<slug>.workerAllow` pattern may be (`general/task-envelope.ts`): a program and
 * its subcommand or script, or one MCP tool's exact name. Kept here, without imports, so the
 * schema stays pure for the documentation generator.
 */
const NEVER_PATTERNS: ReadonlySet<string> = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'eval', 'exec', 'source',
  'sudo', 'doas', 'su', 'runas', 'runuser', 'env', 'xargs', 'nohup', 'timeout', 'time', 'nice', 'command', 'builtin',
  'watch', 'ssh', 'scp', 'parallel', 'script', 'chroot', 'setsid', 'start', 'start-process', 'invoke-expression',
  'iex', 'invoke-command', 'icm', 'wsl', 'rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'format',
]);

/** Programs that do anything their next word says: a pattern must name that word (`npm run e2e`, not `npm`). */
const NEEDS_SECOND_WORD: ReadonlySet<string> = new Set([
  'node', 'python', 'python3', 'py', 'deno', 'bun', 'ruby', 'perl', 'php', 'java', 'dotnet', 'npx', 'pnpx', 'bunx',
  'uvx', 'pipx', 'npm', 'pnpm', 'yarn', 'git', 'gh', 'docker', 'podman', 'kubectl', 'cargo', 'go', 'pip', 'pip3',
  'uv', 'make', 'curl', 'wget', 'winget', 'choco', 'gradle', 'mvn',
]);

/**
 * Subcommands that publish, delete, sign in or spend, whatever the program (`npm publish`,
 * `cargo publish`, `gh release`, `docker push`, `terraform destroy`): they stay with the person,
 * so no pattern may name one (the person-only check does not know every package manager).
 */
const KEEP_ASKING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'publish', 'unpublish', 'deprecate', 'dist-tag', 'owner', 'push', 'release', 'deploy', 'upload', 'login', 'logout',
  'adduser', 'token', 'auth', 'secret', 'secrets', 'credential', 'credentials', 'delete', 'remove', 'rm', 'uninstall',
  'prune', 'destroy', 'purge', 'apply', 'merge', 'reset', 'clean', 'pay', 'checkout', 'subscribe',
]);

/** Words of an MCP tool name that make it reach other people or money (`create_pull_request`, `send_email`). */
const KEEP_ASKING_TOOL_WORDS: ReadonlySet<string> = new Set([
  'send', 'pull', 'pr', 'comment', 'issue', 'email', 'mail', 'message', 'post', 'tweet', 'transfer', 'payment',
  'invoice', 'order', 'buy', 'share', 'invite', 'grant', 'permission', 'permissions', 'fork', 'write', 'update',
  'create', 'edit', 'set', 'put', 'patch', 'commit', 'execute', 'exec', 'run', 'eval', 'evaluate',
]);

const PATTERN_WORD = /^[A-Za-z0-9@._][\w@.:+/=,-]*$/;
const MCP_PATTERN = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;

/** A command word as the program it names: no folder, no Windows extension, no case. */
export function patternProgramOf(word: string): string {
  const name = word.replace(/\\/g, '/').split('/').pop() ?? word;
  return name.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/** Why `pattern` cannot be a `workerAllow` entry, or null when it can (`general/task-envelope.ts` matches it). */
export function workerAllowPatternProblem(pattern: string): string | null {
  const text = pattern.trim();
  if (text !== pattern || text.length === 0 || text.length > 200) return 'empty, too long or padded with spaces';
  if (text.startsWith('mcp__')) {
    if (!MCP_PATTERN.test(text)) return 'an MCP pattern is one exact tool name, mcp__<server>__<tool>';
    if (text.toLowerCase().startsWith('mcp__timon')) return "Timon's own tools (every timon server) keep their own rules";
    // An outside tool that publishes or sends (`mcp__github__merge_pull_request`, a mail `send`) stays asked.
    const parts = text.slice(5).toLowerCase().split(/[_-]+/);
    if (parts.some((w) => KEEP_ASKING_SUBCOMMANDS.has(w) || KEEP_ASKING_TOOL_WORDS.has(w))) {
      return 'a tool that publishes, sends, deletes or signs in stays with the person';
    }
    return null;
  }
  const words = text.split(/ +/);
  if (words.length > 6) return 'at most six words';
  if (!words.every((w) => PATTERN_WORD.test(w))) return 'plain words only: no quotes, variables, wildcards or shell operators';
  const program = patternProgramOf(words[0]!);
  if (NEVER_PATTERNS.has(program)) return `\`${program}\` runs or deletes whatever follows it`;
  if (words.slice(1).some((w) => KEEP_ASKING_SUBCOMMANDS.has(w.toLowerCase()))) {
    return 'publishing, pushing, deleting, signing in and paying stay with the person';
  }
  if (NEEDS_SECOND_WORD.has(program) && (words.length < 2 || words[1]!.startsWith('-'))) {
    return `\`${program}\` alone would allow anything it can run: name the subcommand or the script`;
  }
  return null;
}

/**
 * Per-project settings, keyed by project slug. `workerAllow`: what the workers of that project
 * may run in their worker slot without asking the General or the person (`general/task-envelope.ts`).
 * Strict: a misspelt key would otherwise be dropped, and the owner would believe a rule holds.
 */
export const WorkerAllowPatternSchema = z.string().superRefine((value, ctx) => {
  const problem = workerAllowPatternProblem(value);
  if (problem) ctx.addIssue({ code: 'custom', message: `workerAllow "${value}": ${problem}` });
});

export const ProjectSettingsSchema = z.object({
  workerAllow: z.array(WorkerAllowPatternSchema).max(100).default([]).describe("Commands (program and subcommand or script, e.g. `npm run e2e`) and MCP tools (exact name) this project's workers may use without asking; deleting, publishing, pushing, rights and Timon's own tools always stay asked."),
}).strict();

export const TimonConfigSchema = z.object({
  version: z.literal(CONFIG_VERSION).default(CONFIG_VERSION).describe("Configuration schema version."),
  profile: ProfileSchema.default(() => profileForPlatform(process.platform)).describe("Host platform profile; defaults to the profile of the running operating system."),
  edition: EditionSchema.default('expert').describe("Requested edition; the effective edition remains constrained by the licence."),
  // No default: an absent key means agents seeded by onboarding work in
  // `<TIMON_HOME>/workspace`, never in a folder guessed from one machine.
  workspacesRoot: z.string().optional().describe("Working folder of the agents created during onboarding; when unset, they share the `home` folder inside the workspace folder of the Timon home."),
  daemon: DaemonSchema.prefault({}).describe("Daemon process and listener configuration."),
  host: HostSchema.prefault({}).describe("Host capabilities and binary configuration."),
  app: AppSchema.prefault({}).describe("Web app served as a daemon-managed child process."),
  modules: z.record(z.string(), ModuleSettingSchema).default({}).describe("Bundled module IDs mapped to enabled state or module-specific options."),
  /**
   * THIRD-PARTY plugins (§10.5), indexed by their manifest id — not by their
   * npm package name: it is the id that governs routes, storage and data
   * folder, and it is the one the user sees. Same shape as `modules`
   * (`false` disables, an object passes its keys to `apply`), with one
   * nuance: a plugin missing from this table is ACTIVE. Installing a plugin is
   * already an explicit act; requiring a second declaration for it to run
   * would make `timon plugin add` a command with no visible effect.
   */
  plugins: z.record(z.string(), ModuleSettingSchema).default({}).describe("Third-party manifest IDs mapped to enabled state or plugin options; absent installed plugins are enabled."),
  developer: DeveloperSchema.prefault({}).describe("Developer-mode preferences."),
  /** Limits applied to third-party plugin capabilities (audit finding #5). */
  pluginPolicy: PluginPolicySchema.prefault({}).describe("Operator ceilings on third-party plugin capabilities."),
  /** Back-off and lockout on the credential endpoints (audit finding #6). */
  authThrottle: AuthThrottleSchema.prefault({}).describe("Credential endpoint back-off and lockout policy."),
  secrets: SecretsSchema.prefault({}).describe("Secret injection and master-key storage preferences."),
  ui: UiSchema.prefault({}).describe("Instance UI visibility and home preferences."),
  telemetry: TelemetrySchema.prefault({}).describe("Anonymous usage statistics sent to the Timon team."),
  /** Overrides of the `settings.ts` registry, same `TIMON_*` keys. */
  settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}).describe("Registry overrides keyed by setting name; environment overrides still take precedence."),
  projects: z.record(z.string().min(1).max(100), ProjectSettingsSchema).default({}).describe("Per-project settings keyed by project slug."),
});

export type TimonConfig = z.infer<typeof TimonConfigSchema>;
export type Profile = z.infer<typeof ProfileSchema>;
export type Edition = z.infer<typeof EditionSchema>;
