/**
 * Central registry of TIMON settings.
 *
 * Before this module, ~60 `TIMON_*` variables were read directly via
 * `process.env` all over the place, with their default hardcoded at the
 * read site. Consequence: almost every setting was INVISIBLE — you could
 * not know they existed without grepping the code, and you could not
 * change them without editing a `.env` or the systemd unit.
 *
 * Here, each setting is declared once (type, default, label, group) and
 * resolved in a strict order:
 *
 *     environment variable  >  `settings` table  >  registry default
 *
 * The environment keeps absolute priority: that is what lets you force a
 * setting punctually (debug, one-shot run, leftover systemd override)
 * without touching the persisted configuration. The counterpart is that
 * an env-forced setting is not editable from the UI — hence `resolve()`
 * exposing the SOURCE of the value, so the settings page can say so
 * explicitly instead of looking like a bug.
 *
 * Do NOT declare bootstrap variables here (`TIMON_HOME`, MCP paths,
 * orchestrator URL): they are needed to find and open the database, so
 * reading them from the database would be circular. They stay in the env.
 */
import { isAbsolute } from 'node:path';
import { dbApi } from './db.js';
import { config } from './config/load.js';
import { memoryPresetSettings, resourceMemoryInfo } from './resource-memory-presets.js';
import { BROWSER_HOST_SETTING } from './host/browser-host-service.js';
import { setRetryJitterGate } from './retry-jitter.js';
import { setKeyAclCheckGate } from './secrets/key-acl-gate.js';
import { GEMINI_LIVE_VOICES } from './plugins-bundled/gemini-live/voices.js';
import { externalHelperStateDirSetting } from './external-helpers.js';

export type SettingType = 'bool' | 'int' | 'float' | 'string';

export type SettingDef = {
  key: string;
  type: SettingType;
  /** Fallback default; resolve() exposes the effective hardware default. */
  default: boolean | number | string;
  group: string;
  label: string;
  description?: string;
  /** Unit displayed next to the field (ms, days, characters…). */
  unit?: string;
  /** Rare or dangerous setting: collapsed by default in the UI. */
  advanced?: boolean;
  /**
   * Bundled plugin (catalog id) the setting belongs to. Storage and
   * resolution stay here; the UI files the setting under that plugin and
   * hides it while the plugin is disabled.
   */
  owner?: string;
  /** The value is a folder path: the UI offers the OS folder picker where one exists. */
  input?: 'directory';
  /**
   * Inclusive bounds of a numeric setting, enforced on write and sent to the
   * UI. A value already stored out of range is NOT clamped here: the reader
   * that would misbehave on it bounds it itself (`currentProfile`).
   */
  min?: number;
  max?: number;
  /**
   * The only values a string setting takes, offered as a list in the UI and
   * enforced on write. Empty stays allowed: it is the "no choice" of a setting
   * whose default is empty. A free text field let a name the consumer does not
   * know be stored and silently ignored (Gemini voice "Orbit", 2026-12-02).
   */
  choices?: readonly string[];
  /** A folder on this machine: a value that is no absolute path is refused on write. Empty stays allowed. */
  absolutePath?: boolean;
  /**
   * When true, an empty environment value is a real value (it can lift a
   * non-empty default). Every other setting still treats an empty env as
   * unset so it does not wipe a config/db/default value.
   */
  allowEmpty?: boolean;
  /**
   * Not offered in the interface nor writable through the settings API: the
   * value comes from the environment or `timon.config.json` only, and a value
   * stored in the database is ignored. For a feature that is not safe enough
   * to sit behind a toggle anyone can flip.
   */
  hidden?: boolean;
};

export type SettingSource = 'env' | 'config' | 'db' | 'default';

export type ResolvedSetting = {
  def: SettingDef;
  value: boolean | number | string;
  source: SettingSource;
  /** Raw value stored in the database, if present (for the UI). */
  dbValue: string | null;
};

/* ────────────────────────────────────────────────────────────────────────
   The registry. Defaults reproduce historical behaviour.
   CAUTION with booleans: the original semantics were not homogeneous
   (some `=== '1'` hence off by default, others `=== '0'` hence on by
   default). The `default` field carries that difference; it is intentional.
   ──────────────────────────────────────────────────────────────────────── */

export const SETTINGS: SettingDef[] = [
  // ── Backlog ───────────────────────────────────────────────────────────
  { key: 'TIMON_TODO_OUTCOME_ENABLED', type: 'bool', default: false, group: 'Backlog', owner: '@timon/todo-outcomes',
    label: 'Idea outcomes',
    description: "Shows the Outcome block on backlog ideas and accepts resolution, public note and duplicate reference. "
      + "Meant for a community-feedback setup (a bot relaying outcomes to idea authors); off by default." },

  // ── AI CLIs (filed under @timon/backends) ─────────────────────────────
  { key: 'TIMON_CLI_UPDATE_CHECK', type: 'bool', default: true, group: 'Misc', owner: '@timon/backends',
    label: 'Check for CLI updates',
    description: "Asks each AI CLI's vendor (the npm registry, x.ai) for its newest version, at startup and then on the "
      + "interval below, to show 'Update available' on the provider cards. Off: nothing is requested; the "
      + "installed version is still read from the CLI itself." },
  { key: 'TIMON_CLI_UPDATE_INTERVAL_HOURS', type: 'int', default: 12, group: 'Misc', owner: '@timon/backends',
    unit: 'h', min: 1, max: 168, label: 'CLI update check interval',
    description: "Hours between two checks for newer AI CLI versions. One hour at the least.",
    advanced: true },

  // ── Timon updates (filed under @timon/updates) ────────────────────────
  { key: 'TIMON_UPDATES_CHECK', type: 'bool', default: true, group: 'Misc', owner: '@timon/updates',
    label: 'Check for Timon updates',
    description: "Reads the signed list of Timon releases on timon-ai.com at startup and every 6 hours, to show "
      + "a banner when a newer version is published for this build's channel. The request carries no licence, "
      + "account or machine identifier. Off: nothing is requested, announcements included. A build run from the "
      + "sources never checks." },
  // Default strings match RELEASES_URL / NOTICES_URL in @timon/updates (kept here so
  // the registry does not import that plugin). feed-url.test.ts pins the equality.
  { key: 'TIMON_UPDATES_FEED_URL', type: 'string',
    default: 'https://timon-ai.com/.well-known/timon-releases.json',
    group: 'Misc', owner: '@timon/updates', advanced: true,
    label: 'Timon updates feed URL',
    description: "HTTPS address of the signed releases list (no credentials in the URL). The default is the "
      + "official feed so security fixes still arrive. Set to off to make no request at all for updates. An "
      + "invalid value makes no request and never falls back to the official feed. Only a signed-in person may "
      + "change this." },
  { key: 'TIMON_NOTICES_CHECK', type: 'bool', default: true, group: 'Misc', owner: '@timon/updates',
    label: 'Show Timon announcements',
    description: "Reads the signed list of announcements on timon-ai.com with the update check, to show them as "
      + "cards at the bottom left. Same request as the update check: no licence, account or machine identifier. "
      + "Off, or with the update check off: nothing is requested." },
  { key: 'TIMON_NOTICES_FEED_URL', type: 'string',
    default: 'https://timon-ai.com/.well-known/timon-notices.json',
    group: 'Misc', owner: '@timon/updates', advanced: true,
    label: 'Timon announcements feed URL',
    description: "HTTPS address of the signed announcements list (no credentials in the URL). Set to off to make "
      + "no request for announcements. An invalid value makes no request and never falls back to the official "
      + "feed. Only a signed-in person may change this." },

  // ── Missions & concurrency ────────────────────────────────────────────
  { key: 'TIMON_MAX_LIVE_MISSIONS', type: 'int', default: 12, group: 'Missions',
    label: 'Live missions (soft cap)',
    description: "Ceiling consulted by the autonomous spawners (dispatcher, wake). Human chat does not check it." },
  { key: 'TIMON_HARD_MAX_LIVE_MISSIONS', type: 'int', default: 0, group: 'Missions',
    label: 'Live missions (hard circuit breaker)',
    description: "Absolute ceiling, all sources combined. 0 = automatic (2× the soft cap). Last resort against runaway.",
    advanced: true },
  { key: 'TIMON_MAX_WORKER_PLACES', type: 'int', default: 3, group: 'Missions',
    label: 'Worker places at once',
    description: "Hard ceiling on worker missions running at the same time (builders, reviewers, helpers together), from 1 to 3. The main agent's own conversation and chats a person opens are not counted." },
  externalHelperStateDirSetting,
  { key: 'TIMON_MAX_PARALLEL', type: 'int', default: 8, group: 'Missions',
    label: 'Kanban tasks dispatched in parallel',
    description: "Number of Kanban tasks dispatched at the same time. The global live-mission cap bounds the rest." },
  { key: 'TIMON_MAX_STEPS_PER_TURN', type: 'int', default: 0, group: 'Missions', unit: 'calls', min: 0,
    label: 'Tool calls per turn (limit)',
    description: "0 disables it (default). Ceiling on the tool calls one turn may make. At 80 % the agent is warned in its running turn; at the limit the mission is stopped with the cause \"tool call limit reached\", and its Kanban task is not replayed automatically. The count starts again at each turn." },
  { key: 'TIMON_MISSION_TOKEN_BUDGET', type: 'int', default: 0, group: 'Missions', unit: 'tokens', min: 0,
    label: 'Token budget per mission',
    description: "0 disables it (default). Ceiling on the input plus output tokens a mission may use across all its turns. At the limit the mission is stopped with the cause \"token budget reached\", and its Kanban task is not replayed automatically. Cached input is not counted separately. The total is kept in memory: a daemon restart starts it again at zero." },
  { key: 'TIMON_LOAD_THRESHOLD', type: 'float', default: 0.9, group: 'Missions',
    label: 'Machine load threshold per core',
    description: "1-minute loadavg normalised per core above which spawning is slowed down.",
    advanced: true },
  { key: 'TIMON_SWITCH_TRANSCRIPT_MAX_TOKENS', type: 'int', default: 80_000, group: 'Missions',
    unit: 'tokens', label: 'Full transcript on backend switch',
    description: "Switching backend mid-mission starts from a blank session: "
      + "below this threshold the entire transcript is resent (nothing is lost); "
      + "above it we fall back to a summary, which is lossy. 0 = always summarise." },
  { key: 'TIMON_SWITCH_KICKOFF_MARGIN_BYTES', type: 'int', default: 2_000, group: 'Missions',
    unit: 'bytes', label: 'Handover wrapping margin',
    description: "The handover message wraps the context in a title, an explanation and "
      + "a follow-up. Reserved out of what the target CLI accepts, so the wrapping never "
      + "pushes the prompt past the limit. Only bites on a CLI that reads its prompt from argv.",
    advanced: true },
  { key: 'TIMON_MISSION_TITLE_MODEL', type: 'string', default: 'auto', group: 'Missions',
    label: 'Title model',
    description: "Model that names the conversations you open, for every account that has not chosen "
      + "its own in Settings. `auto`: the lightest model of the conversation's backend. `off`: no "
      + "generated title. `<backend>:<model>`: that one (e.g. `claude:haiku`), on a backend that runs "
      + "a local process. Each title costs one short call on that backend's quota, and the first "
      + "message of the conversation is sent to it." },
  { key: 'TIMON_MISSION_TITLE_TIMEOUT_MS', type: 'int', default: 60_000, group: 'Missions', unit: 'ms',
    label: 'Title generation timeout',
    description: "A conversation you open gets a short title from a one-shot model call at the end of "
      + "its first turn. Past this delay the call is killed and the mission keeps the first "
      + "message as its label; nothing is retried.",
    advanced: true },
  { key: 'TIMON_SUMMARY_TIMEOUT_MS', type: 'int', default: 300_000, group: 'Missions', unit: 'ms',
    label: 'Summariser timeout',
    description: "Compacting a transcript spawns a one-shot CLI that no reaper watches: "
      + "unbounded, a silent one would hold up whoever waits for the summary — a backend "
      + "switch above all. Past this delay it is killed and the caller falls back.",
    advanced: true },
  { key: 'TIMON_SESSION_ONE_SHOT_OPEN_MS', type: 'int', default: 30_000, group: 'Missions', unit: 'ms',
    label: 'Session one-shot opening timeout',
    description: "A summary, a memory pass or a Dreaming prompt on an agent that speaks a session "
      + "protocol (opencode, Hermes) first opens a throwaway session with it. Past this delay "
      + "without a session, the agent is stopped and the call fails, instead of waiting for the "
      + "summariser timeout.",
    advanced: true },

  // ── Task budget (P22 S1; 0 = off) ─────────────────────────────────────
  { key: 'TIMON_TASK_BUDGET_MAX_MISSIONS', type: 'int', default: 0, group: 'Missions',
    label: 'Task budget: max missions',
    description: "Ceiling of missions for one root task (including review, iteration and requeue). "
      + "0 = off. Unattended runs may raise this; a person can raise it further.",
    advanced: true, min: 0 },
  { key: 'TIMON_TASK_BUDGET_MAX_WALL_MS', type: 'int', default: 0, group: 'Missions', unit: 'ms',
    label: 'Task budget: max wall time',
    description: "Ceiling of wall-clock time summed over every mission of a root task. 0 = off.",
    advanced: true, min: 0 },
  { key: 'TIMON_TASK_BUDGET_MAX_TURNS', type: 'int', default: 0, group: 'Missions',
    label: 'Task budget: max turns',
    description: "Ceiling of finished turns across every mission of a root task. 0 = off.",
    advanced: true, min: 0 },
  { key: 'TIMON_TASK_BUDGET_MAX_CHILDREN_PER_MISSION', type: 'int', default: 0, group: 'Missions',
    label: 'Task budget: max children per mission',
    description: "Ceiling of child missions one parent mission may spawn. 0 = off.",
    advanced: true, min: 0 },
  { key: 'TIMON_TASK_BUDGET_MAX_TOKENS', type: 'int', default: 0, group: 'Missions', unit: 'tokens',
    label: 'Task budget: max tokens',
    description: "Optional ceiling of input+output tokens for a root task. 0 = off. Unknown "
      + "token usage never counts as 0 and never blocks.",
    advanced: true, min: 0 },
  // ── P22, off by default ───────────────────────────────────────────────
  { key: 'TIMON_RETRY_JITTER', type: 'bool', default: false, group: 'Missions',
    label: 'Spread retry waits',
    description: "Stretches each task's requeue backoff, turn replay and quota reopening by a fixed "
      + "per-task amount (up to +20 %, reopening up to +3 min), so tasks stopped together do not "
      + "all come back on the same second. Never shortens a wait. Off: the exact waits as before.",
    advanced: true },
  { key: 'TIMON_SECRET_KEY_ACL_CHECK', type: 'bool', default: false, group: 'Permissions',
    label: 'Check the secret key file ACL (Windows)',
    description: "On Windows, reads the vault key file's ACL before using it and refuses the key "
      + "when another account is allowed to read it (an unreadable ACL is only warned). "
      + "Costs one PowerShell call per key read. Off: not checked, as before.",
    advanced: true },

  // ── LLM fallback (exhausted quota) ────────────────────────────────────
  // A single fallback backend for all of TIMON: when a series of tasks runs
  // out of credits, the whole series switches onto it, orchestrator included.
  // cf. backend-fallback.ts.
  { key: 'TIMON_FALLBACK_ENABLED', type: 'bool', default: true, group: 'LLM fallback',
    label: 'Automatic switch on exhausted quota',
    description: "When a backend announces its usage limit, the missions and tasks that depend on it restart on the fallback backend instead of dying in a cascade." },
  // P15: a different role name proves nothing (a seeded reviewer inherits the pilot's LLM).
  // cf. review-independence.ts.
  { key: 'TIMON_REVIEW_INDEPENDENT_PROVIDER', type: 'bool', default: true, group: 'LLM fallback',
    label: 'Reviews by another provider',
    description: "A review runs on another model vendor than every mission that wrote the code it judges (two accounts of one vendor count as one). When the planned reviewer is the same vendor, the review moves to an available provider of another vendor, Claude and Grok first; when there is none, or the code's vendor cannot be told, the review is BLOCKED with the reason instead of passing. Off = the review runs where it was planned." },
  { key: 'TIMON_REVIEW_PREFERRED_BACKEND', type: 'string', default: '', group: 'LLM fallback',
    label: 'Review provider',
    description: 'The provider every review runs on when it can (for example "codex"), wherever the review was planned. It is skipped when it is not available or, with "Reviews by another provider" on, when it wrote the code itself; the review then takes the usual route. A review set to a provider by hand keeps it. Empty = the usual route.' },
  { key: 'TIMON_PREFERRED_BACKEND', type: 'string', default: '', group: 'LLM fallback',
    label: 'Preferred provider',
    description: "Provider a new agent, mission or chat runs on when nothing else names one, as long as it is active and signed in. Empty (default) = the first active provider that is signed in." },
  { key: 'TIMON_DENIED_BACKENDS', type: 'string', default: 'codex', group: 'LLM fallback',
    label: 'Denied providers',
    allowEmpty: true,
    description: "Comma-separated provider ids that must never run (automatic choice, fallback, seeding, agent config, or an explicit override). Case-insensitive; spaces around ids are ignored. Denying codex also denies every provider that starts the same Codex process (for example Ollama Cloud). Default: codex. Only an exactly empty value lifts the denial; spaces/commas alone or any unreadable value keep the default." },
  { key: 'TIMON_BACKGROUND_MODEL_CALLS', type: 'string', default: '', group: 'LLM fallback',
    label: 'Background model calls',
    allowEmpty: true,
    description: "Comma-separated reason ids that may call a model without a person, task or mission asking in that moment (dream_improve, dream_opportunity, librarian, fact_capture, project_score, memory_synth, mission_title, closure_question, lesson_draft, evaluation_judge, upstream_review, job_match, mail_triage). Empty (default) = none. An unreadable value allows nothing. Each feature's own switch still applies. Only a signed-in person may change this setting." },
  { key: 'TIMON_FALLBACK_BACKEND', type: 'string', default: '', group: 'LLM fallback',
    label: 'Fallback backend (last resort)',
    description: "Fallback used LAST, when neither the task, nor the series, nor the model-equivalence matrix proposed a workable target. Must be the id of a provider that is installed and active (claude, codex, a provider plugin…). Empty (default) = stop at equivalence: nothing assumes a given provider exists." },
  { key: 'TIMON_FALLBACK_MODEL', type: 'string', default: '', group: 'LLM fallback',
    label: 'Fallback model',
    description: "Model used when the fallback backend above is the one that answers. Empty = that backend's default model. Has no effect on fallbacks coming from the series or the equivalence matrix, which carry their own model." },
  { key: 'TIMON_FALLBACK_COOLDOWN_MS', type: 'int', default: 5 * 60 * 60 * 1000, group: 'LLM fallback',
    unit: 'ms', label: 'How long a backend stays sidelined',
    description: "Applied only when the provider does NOT give the time its quota reopens. When it does, that time is the one that counts. Default: 5 h, Anthropic's sliding window.",
    advanced: true },
  { key: 'TIMON_BACKEND_EXHAUSTED_COOLDOWN_MS', type: 'int', default: 24 * 60 * 60 * 1000, group: 'LLM fallback',
    unit: 'ms', label: 'How long a backend WITHOUT CREDIT stays sidelined',
    description: "Applied when the backend answers with a payment error (HTTP 402, 'balance exhausted') rather than a usage limit: no window reopens here, only a top-up brings it back. Longer than the quota cooldown on purpose, and lifted early by the first turn that succeeds on that backend. Default: 24 h.",
    advanced: true },

  // ── Circuit breaker (backend structurally unavailable) ────────────────
  // Reads no error message: N sterile turns in a row (0 turn, 0 token, under
  // two seconds) are enough to sideline a backend. cf. backend-breaker.ts.
  { key: 'TIMON_BREAKER_ENABLED', type: 'bool', default: true, group: 'LLM fallback',
    label: 'Circuit breaker on repeated sterile turns',
    description: "Sidelines a backend that bounces every mission back instantly (broken auth, dead endpoint, account with no credit) without waiting to recognise its error message." },
  // TODO #459: a turn the provider could not finish (dropped stream, 5xx,
  // overloaded) is replayed by Timon on a mission nobody watches. cf. turn-retry.ts.
  { key: 'TIMON_TURN_RETRIES', type: 'int', default: 3, group: 'LLM fallback',
    label: 'Automatic retries of a turn the provider dropped',
    description: "Unattended missions only (Kanban task, wake, routine, sub-mission): once the provider has given up its own retries on a transient failure, Timon replays the same turn in the same session this many times. 0 disables it. A human chat shows a Retry button instead." },
  { key: 'TIMON_TURN_RETRY_BASE_MS', type: 'int', default: 30_000, group: 'LLM fallback', unit: 'ms',
    label: 'Wait before the first automatic retry', advanced: true,
    description: "Doubled at each retry (30 s, 60 s, 120 s by default), and never shorter than the wait the provider itself announced." },
  { key: 'TIMON_BREAKER_THRESHOLD', type: 'int', default: 3, group: 'LLM fallback',
    label: 'Sterile turns before the breaker trips',
    description: "Consecutive bounces on the SAME backend, inside the window below. Minimum 2: a single bounce is a fluke.",
    advanced: true },
  { key: 'TIMON_BREAKER_WINDOW_MS', type: 'int', default: 10 * 60 * 1000, group: 'LLM fallback',
    unit: 'ms', label: 'Window the breaker counts over',
    description: "Older failures are forgotten. What we look for is a burst, not a total: three bounces in ten minutes, not three in a week. Default: 10 min.",
    advanced: true },
  { key: 'TIMON_BREAKER_STERILE_MS', type: 'int', default: 2000, group: 'LLM fallback',
    unit: 'ms', label: 'Below this, a failed turn is a bounce',
    description: "A turn that fails in under this time having produced neither a turn nor a token did not work: it bounced off the provider. Default: 2 s.",
    advanced: true },
  { key: 'TIMON_BREAKER_COOLDOWN_MS', type: 'int', default: 30 * 60 * 1000, group: 'LLM fallback',
    unit: 'ms', label: 'How long the breaker sidelines a backend',
    description: "Shorter than the quota and no-credit cooldowns on purpose: the cause here is UNKNOWN, so it may well be transient (a service outage, an expired token that gets refreshed). Lifted early by the first turn that succeeds. Default: 30 min.",
    advanced: true },

  // ── Resources (anti-freeze guard: day/night profile, cgroups) ─────────
  // Defaults calibrated for the reference machine: 62 GB RAM, 32 cores.
  // Do not raise them without checking that the desktop stays usable under load.
  { key: 'TIMON_RESOURCE_GUARD_ENABLED', type: 'bool', default: true, group: 'Resources',
    label: 'Confine missions (systemd scope)',
    description: "Launches each mission in its own systemd scope (slice timon-missions.slice) with a memory ceiling, nice and ionice inherited by all of its processes — including an ffmpeg started three levels down. Disabling it makes the machine vulnerable to a heavy generation again." },
  { key: 'TIMON_DISK_MIN_FREE_MB', type: 'int', default: 3072, group: 'Resources', unit: 'MB', min: 0,
    label: 'Free space floor for starting tasks',
    description: "Below this much free space where Timon keeps its worktrees, no task starts and no worktree is created: the tasks wait, and you get one alert. Each task adds a worktree and writes to the database, and a full disk stops Timon itself. Dispatching resumes on its own once space is back. 0 = no floor." },
  { key: 'TIMON_AGENT_LOG_MAX_MB', type: 'int', default: 64, group: 'Resources', unit: 'MB', min: 0,
    label: "Size cap of an agent's event archive",
    description: "Every agent appends its missions' events to memory/log.jsonl. Past this size the file becomes log.1.jsonl (replacing the previous one) and a new one starts, so an agent keeps at most twice this on disk. 0 = no cap." },
  { key: 'TIMON_DAY_START_HOUR', type: 'int', default: 8, group: 'Resources', unit: 'h', min: 0, max: 23,
    label: 'Start of the day (local)',
    description: "Start of the window where you work on the machine: missions are throttled then. From 0 to 23." },
  { key: 'TIMON_DAY_END_HOUR', type: 'int', default: 20, group: 'Resources', unit: 'h', min: 0, max: 24,
    label: 'End of the day (local)',
    description: "Outside this window the night profile applies: ceilings are relaxed. From 0 to 24 "
      + "(24 = the day runs until midnight; equal to the start = always night)." },
  { key: 'TIMON_DAY_CPU_QUOTA_PCT', type: 'int', default: 400, group: 'Resources', unit: '%',
    label: 'Mission CPU quota — day',
    description: "In % of one core, for ALL missions combined (400 = 4 cores out of 32). The rest is guaranteed to the desktop." },
  { key: 'TIMON_NIGHT_CPU_QUOTA_PCT', type: 'int', default: 1600, group: 'Resources', unit: '%',
    label: 'Mission CPU quota — night',
    description: "1600 = 16 cores out of 32. We keep half the machine free even at night (thermals, and a remote session remains possible)." },
  { key: 'TIMON_DAY_MEM_MAX_GB', type: 'int', default: 16, group: 'Resources', unit: 'GB',
    label: 'Memory — day hard ceiling',
    description: "COLLECTIVE ceiling of all missions. Past this, the kernel kills a mission process, confined to this cgroup: the machine and the desktop session are left alone. There is deliberately no soft threshold below it: throttling the missions creates memory pressure that the system OOM daemon may answer by killing the whole desktop session." },
  { key: 'TIMON_NIGHT_MEM_MAX_GB', type: 'int', default: 24, group: 'Resources', unit: 'GB',
    label: 'Memory — night hard ceiling',
    description: "Collective night memory ceiling. The automatic default follows the detected RAM class." },
  { key: 'TIMON_MISSION_MEM_MAX_GB', type: 'int', default: 12, group: 'Resources', unit: 'GB',
    label: 'Memory — per-mission ceiling',
    description: "Individual ceiling of a mission and its processes. This is what turns \"the machine freezes\" into \"this particular mission gets killed\": the ffmpeg of 13/08 had climbed to 35 GB." },
  { key: 'TIMON_DAY_NICE', type: 'int', default: 15, group: 'Resources',
    label: 'Mission nice — day',
    description: "CPU priority (0 = normal, 19 = lowest). Inherited by every process of the mission." },
  { key: 'TIMON_NIGHT_NICE', type: 'int', default: 5, group: 'Resources',
    label: 'Mission nice — night' },
  { key: 'TIMON_DAY_IONICE_CLASS', type: 'int', default: 3, group: 'Resources',
    label: 'ionice class — day', advanced: true,
    description: "1 = real-time, 2 = best-effort, 3 = idle. The cgroup io controller is not delegated to the user manager, so disk priority goes through ionice on the process, not IOWeight." },
  { key: 'TIMON_NIGHT_IONICE_CLASS', type: 'int', default: 2, group: 'Resources',
    label: 'ionice class — night', advanced: true },
  { key: 'TIMON_DAY_MAX_LIVE_MISSIONS', type: 'int', default: 4, group: 'Resources',
    label: 'Live missions — day ceiling',
    description: "Lowers the global cap during the day. Four missions each launching an encode is the crash scenario. Clamped to the global cap, never above it." },
  { key: 'TIMON_DAY_MAX_PARALLEL', type: 'int', default: 2, group: 'Resources',
    label: 'Dispatched tasks — day ceiling',
    description: "Lowers Kanban dispatcher parallelism during the day." },
  { key: 'TIMON_RESOURCE_WATCH_MS', type: 'int', default: 30_000, group: 'Resources', unit: 'ms',
    label: 'Watch frequency', advanced: true,
    description: "How often cgroup counters are re-read (profile switch, OOM detection). Floor at 5 s." },
  // P16a/P16d-8: explicit warn|block always win; when unset, a readiness binding
  // present → block, else warn. Linux and macOS never read this setting.
  { key: 'TIMON_WINDOWS_UNATTENDED', type: 'string', default: 'warn', group: 'Resources',
    label: 'Unattended launches on Windows',
    description: "warn: unattended missions on Windows may start without a fence and carry the "
      + "UNFENCED label. block: unattended launches wait until a Windows fence is ready (E1). "
      + "When unset, a readiness binding (even stale) selects block; without one, warn. "
      + "Has no effect on Linux or macOS.",
    advanced: true },

  // ── Reaper (cleanup of dead missions) ─────────────────────────────────
  { key: 'TIMON_REAP_IDLE_MS', type: 'int', default: 600_000, group: 'Reaper', unit: 'ms',
    label: 'Idle time before reap', description: "An autonomous mission whose turn ended is terminated once nothing has been heard from it for this long, unless it still has a background process of its own running (see the next setting)." },
  { key: 'TIMON_REAP_BG_MS', type: 'int', default: 3_600_000, group: 'Reaper', unit: 'ms',
    label: 'Idle time before reap, background job running',
    description: "1 h by default. An autonomous mission whose turn ended but whose CLI still has a process it started (a test suite launched in the background, waiting for its completion notice) is spared past the idle time above, up to this hard ceiling, measured from the end of its turn. Missions with no such process are unaffected." },
  { key: 'TIMON_CHAT_ATTACHMENT_TTL_MS', type: 'int', default: 2_592_000_000, group: 'Reaper', unit: 'ms',
    label: 'Chat attachments kept after a mission ends',
    description: "30 days by default. Files attached in chat are deleted once their mission has been finished for this long — never while it is running, and a resumed mission counts as running again. 0 disables the cleanup." },
  { key: 'TIMON_PROVIDER_SESSION_TTL_MS', type: 'int', default: 2_592_000_000, group: 'Reaper', unit: 'ms',
    label: 'Provider sessions kept after a mission ends',
    description: "30 days by default. A CLI that keeps its conversation in the mission's own folder (Codex) can resume it as long as that folder exists: it outlives a stop or a kill, and is deleted once its mission has been finished for this long — never while it is running, and a resumed mission counts as running again. 0 disables the cleanup." },
  { key: 'TIMON_REAP_HUNG_MS', type: 'int', default: 2_700_000, group: 'Reaper', unit: 'ms',
    label: 'Silent turn before reap',
    description: "45 min by default. A running turn is stopped as hung once its agent has produced nothing for this long — no output, no tool progress, no event. A long turn that keeps working is left alone (see the turn budget below). Also the implicit ceiling of an automatic permission timeout: a longer one is pointless." },
  { key: 'TIMON_REAP_TURN_MAX_MS', type: 'int', default: 14_400_000, group: 'Reaper', unit: 'ms',
    label: 'Turn budget',
    description: "4 h by default, 0 disables it. Hard ceiling on the duration of a single turn, even one still working: past it the turn is stopped with the cause \"turn budget reached\", never reported as hung. For an autonomous mission, the turns its CLI opens by itself (after a background job finishes) count as one, from the end of the last turn Timon started. A turn waiting on a human permission card is spared, like the hung reap." },
  { key: 'TIMON_REAP_CHAT_IDLE_MS', type: 'int', default: 3_600_000, group: 'Reaper', unit: 'ms',
    label: 'Idle time before reaping chats',
    description: "1 h by default. A human chat whose turn is finished keeps its CLI process alive: without this delay it occupies a global-cap slot for life (night of 2026-08-22: 9 idle chats until 4:45am → cap 12/12, nothing else would start). The reap only kills the PROCESS — the session stays resumable, the next message resumes the conversation. Much longer than the autonomous idle reap: someone may come back to their chat." },
  { key: 'TIMON_REAP_SLOT_IDLE_MS', type: 'int', default: 5_000, group: 'Reaper', unit: 'ms',
    label: 'Idle time before reap, Windows worker slot',
    description: "5 s by default. On Windows with the worker fence, a mission's CLI holds one of the few worker slots for as long as its process lives. An autonomous mission in a slot whose turn ended is therefore stopped once its work is done, after this short idle time instead of the one above, so the next worker can start at once. The background-job rule still applies, and the conversation stays resumable: the next message continues it." },
  { key: 'TIMON_REAP_SLOT_CHAT_IDLE_MS', type: 'int', default: 5_000, group: 'Reaper', unit: 'ms',
    label: 'Idle time before reaping chats, Windows worker slot',
    description: "5 s by default. The same for a human chat whose CLI runs in a Windows worker slot: it gives its slot back once all its work is done (turn over, no job of its own running, no question waiting), because an idle chat would otherwise keep a whole worker slot. Only the process stops; the next message resumes the conversation, a few seconds slower. A backend that cannot resume its session keeps the chat idle time above." },
  { key: 'TIMON_REAP_GENERAL_IDLE_MS', type: 'int', default: 600_000, group: 'Reaper', unit: 'ms',
    label: "Idle time before the General's slot is released, Windows",
    description: "10 min by default, 0 never releases it. On Windows with the worker fence, the General runs in a slot of its own, and a new conversation with it is refused while an older one still holds that slot. The older one gives it back once it has had no turn for this long AND none of its work is still out: no helper or worker mission it started still running, no task it created queued or running, no question waiting for you. While its workers run, even for an hour, it keeps its slot. Only the process stops; the conversation stays resumable. Worker slots are not affected." },
  { key: 'TIMON_STALL_NOTICE_MS', type: 'int', default: 600_000, group: 'Reaper', unit: 'ms',
    label: 'Silent worker before the General is told',
    description: "10 min by default, 0 turns it off. A worker whose turn is still running but from which nothing came for this long (no output, no tool progress, no event) is marked as silent on its place and in the missions list, and the General that delegated to it is woken once, with the worker, its task and since when it is silent. The worker is not stopped; the mark goes away with its next sign of life. A turn waiting on a permission, the General's own conversation and inbox wake-ups are never marked." },
  { key: 'TIMON_GENERAL_HELPER_NOTICE_MS', type: 'int', default: 1_200_000, group: 'Reaper', unit: 'ms', min: 0,
    label: 'Long General helper before a notice',
    description: "20 min by default, 0 turns it off. When a background helper of the General (Claude Code) has been running this long, Timon delivers one short notice to the General's conversation with the helper's name or type and how many minutes it has been running. The helper is not stopped; each helper is named at most once." },
  { key: 'TIMON_GENERAL_SILENT_TURNS', type: 'bool', default: true, group: 'Reaper',
    label: 'The General may end a turn without a message',
    description: "On by default. When a helper or worker finished and there is nothing for you to know or decide, the General answers with the single word NO_UPDATE. That answer is kept in the history but draws no message, plays no sound and is not read aloud. Off, every answer is shown as written." },
  { key: 'TIMON_DELEGATE_START_WAIT_MS', type: 'int', default: 90_000, group: 'Reaper', unit: 'ms',
    label: 'Wait for a free worker slot when delegating', advanced: true,
    description: "1.5 min by default, 0 answers at once. A General's delegation (mission_spawn) that finds every worker slot taken waits up to this long for one to free up, releasing an idle mission's slot meanwhile, instead of failing. Past it, the delegation is refused with the reason and the next step, and no mission is created." },
  { key: 'TIMON_REAP_INTERVAL_MS', type: 'int', default: 60_000, group: 'Reaper', unit: 'ms',
    label: 'Reaper sweep frequency', advanced: true,
    description: "How often the reaper inspects live missions." },
  { key: 'TIMON_REAP_ORPHAN_GRACE_MS', type: 'int', default: 120_000, group: 'Reaper', unit: 'ms',
    label: 'Grace before reaping orphans', advanced: true,
    description: "Delay granted to a mission with no live process before it is considered orphaned. Avoids killing a mission that is still starting." },

  // ── Worktrees (garbage collection of task branches) ───────────────────
  { key: 'TIMON_WORKTREE_GC_ENABLED', type: 'bool', default: true, group: 'Worktrees',
    label: 'Automatic worktree cleanup',
    description: "Deletes the worktree and branch of a DONE task whose work is already integrated into the base. A branch that is not integrated is NEVER deleted, whatever the age of the task." },
  // Hidden while its reactivation waits for a maintainer's decision (TODO
  // #1210): a toggle in Settings would invite turning on a cleanup that
  // deletes a branch and a worktree by itself.
  { key: 'TIMON_INTEGRATION_CLEANUP_ENABLED', type: 'bool', default: false, group: 'Worktrees', hidden: true,
    label: 'Cleanup after a job lands',
    description: "Experimental, off by default, env or config only. Once a job's integration branch has landed, removes the branch and the worktree its sequential agent coded in, when both are proven in the target, and proposes the deletion of its remote copy for a person to approve. Task worktrees are left to the worktree cleanup." },
  { key: 'TIMON_WORKTREE_GC_GRACE_MIN', type: 'int', default: 30, group: 'Worktrees', unit: 'min',
    label: 'Grace before cleanup', advanced: true,
    description: "Delay after a task closes before its worktree becomes a candidate. Gives the merger and the following doc task time to work in it." },
  { key: 'TIMON_WORKTREE_GC_REMOTE_TARGET', type: 'bool', default: true, group: 'Worktrees',
    label: "Free worktrees already in the remote's target", advanced: true,
    description: "A job that lands through a pull request keeps its worktrees until Timon sees the pull request merged. When the pull request is merged on the forge outside Timon, that never happens: with this setting, the folder of a finished task goes as soon as its work is in the remote's target branch as the last fetch left it (origin/main), clean and with a merge recorded. Its branch is kept." },
  { key: 'TIMON_WORKTREE_GC_BUILD_CACHE', type: 'bool', default: true, group: 'Worktrees',
    label: 'Remove build caches of finished worktrees', advanced: true,
    description: "A worktree kept after its task is done (its job has not landed yet, or it holds unmerged work) still carries the build output written in it, such as a Next.js .next folder of several hundred MB. With this setting, such a folder goes once every task of the worktree is done, only when git ignores it." },
  { key: 'TIMON_WORKTREE_ADD_STALL_MS', type: 'int', default: 120_000, group: 'Worktrees', unit: 'ms', min: 10_000,
    label: 'Worktree creation without progress', advanced: true,
    description: "2 min by default. Creating a task's worktree may take as long as git keeps reporting its checkout progress, as on a large repository or a disk slowed down by an antivirus. Past this delay without any progress, git and the processes it started are stopped, the half-made worktree is removed (its branch is kept) and the task is blocked with the reason." },

  // ── Permissions ───────────────────────────────────────────────────────
  { key: 'TIMON_PERMISSION_AUTONOMOUS_TIMEOUT_MS', type: 'int', default: 300_000, group: 'Permissions', unit: 'ms',
    label: 'Delay before auto-deny (autonomous missions)',
    description: "SHORT delay, for an Allow / Deny card (forms have their own delay), applied when nobody could be notified on their phone (Web Push not configured, no subscription, send failed): the assumption \"nobody will click\" holds, and leaving a night agent hanging is pointless. Past this delay the request is denied with a message inviting the agent to pick an alternative. If the push was delivered, \"Delay before auto-deny (human notified)\" applies instead. Chat missions are NEVER auto-resolved." },
  { key: 'TIMON_PERMISSION_PUSHED_TIMEOUT_MS', type: 'int', default: 2_100_000, group: 'Permissions', unit: 'ms',
    label: 'Delay before auto-deny (human notified)',
    description: "LONG delay, applied as soon as a Web Push notification was delivered to at least one device: someone was notified and can answer from the lock screen, we give them time. Hard-clamped to 80 % of \"Blocked turn before reap\" (45 min): past that the reaper would kill the mission before the denial can fire, which is worse than the denial itself." },

  { key: 'TIMON_PERMISSION_FORM_TIMEOUT_MS', type: 'int', default: 1_800_000, group: 'Permissions', unit: 'ms',
    label: 'Delay before a form expires (autonomous missions)',
    description: "Applies to a form an agent opens (`question`, `kanban_plan`) instead of the delay before auto-deny: a form takes reading and choosing, not a single click. Past it the form expires and the agent is told to go on without the answer. Hard-clamped like the other delays to 80 % of \"Blocked turn before reap\". Chat missions never expire." },

  { key: 'TIMON_PERMISSION_DETACH_GRACE_MS', type: 'int', default: 30_000, group: 'Permissions', unit: 'ms',
    label: 'Grace before retiring an abandoned card', advanced: true,
    description: "When the agent stops waiting for a card (call cancelled, MCP bridge gone), the card is retired after this delay, unless the bridge reconnects to it first. Longer than the bridge's own reconnect backoff, so a dropped socket is not mistaken for a cancellation." },

  { key: 'TIMON_GENERAL', type: 'string', default: 'off', group: 'Permissions',
    label: 'General (one conversation that plans the work)',
    description: 'off: the General is not used and the app shows the usual chat. shadow: the General talks, plans and shows what it would start, but creates no task. on: full effect. Any other value reads off. Only a signed-in person may change this setting.' },
  { key: 'TIMON_BRIEFING', type: 'bool', default: false, group: 'Permissions',
    label: 'Daily briefing',
    description: 'On: once a day, at the first start of Timon that day (or from 05:00 when it runs through the night), a short briefing appears in the notifications and on the cockpit: what waits for you, blocked tasks, missions ended since the last briefing, projects with commits in the last five days and new vault notes. Read from Timon itself, no model is called. A source that cannot be read says so instead of showing nothing.' },
  { key: 'TIMON_BRIEFING_WATCH', type: 'string', default: '', group: 'Permissions',
    label: 'Daily briefing: watched repositories',
    description: 'GitHub repositories (owner/name, separated by commas) whose new releases the daily briefing lists, at most 10. Each briefing then asks api.github.com once per repository, without any account or token. Empty: nothing is asked and the section is left out.' },
  { key: 'TIMON_GENERAL_LEAN_LAUNCH', type: 'bool', default: true, group: 'Permissions', advanced: true,
    label: 'Lean General launch (Claude CLI)',
    description: "On: a General on the Claude CLI starts with the General's own system prompt instead of Claude Code's, only the read-only file tools Read, Glob and Grep besides Timon's General tools (no shell, no write, no edit), no user, project or local settings (hooks, plugins), no skills, no CLAUDE.md and no auto memory. Off: the full Claude Code launch, with Timon's servers still the only MCP servers. Applies to General sessions started after the change." },
  // Claude Code accepts 100k up to the model's window (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`); 1M is the
  // largest window it offers today. 400k: what the maintainers' own sessions run with on Opus.
  { key: 'TIMON_GENERAL_CONTEXT_WINDOW_TOKENS', type: 'int', default: 400_000, min: 100_000, max: 1_000_000, group: 'Permissions', advanced: true,
    label: "General's context limit (Claude CLI)",
    description: "The context limit of the General's conversation on the Claude CLI, in tokens. Once its context reaches the handoff threshold (a share of this limit, set below), the General is asked at the end of its turn to write its handoff, and its next turn starts on a fresh session that begins by reading it. The CLI's own compaction is only the safety net, at this limit plus 10 % (at least 80000 tokens above the threshold); after such a compaction the General also writes its handoff and goes on in a fresh session. Between 100000 and 1000000; the model's own window caps it. Applies to turns started after the change." },
  // Phase 3 "clockwork" (06/12/2026): no worker starts without a package of the General's plan.
  { key: 'TIMON_PLAN_REQUIRED', type: 'bool', default: true, group: 'Permissions', advanced: true,
    label: 'Work plan required before a worker starts',
    description: "On (with the worker fence on and a main agent seated): a task the General creates for a worker must belong to a package of its work plan, and the General starts packages with plan_item_start; a task without one is refused, and one that slipped through is blocked before it starts. Follow-up tasks of the daemon (review, merge, documentation), routines, triggers and the tasks you create yourself are never concerned. Off: the General may create tasks freely, as before." },
  { key: 'TIMON_GENERAL_HANDOFF_THRESHOLD_PCT', type: 'int', default: 80, min: 50, max: 95, group: 'Permissions', advanced: true,
    label: "General's handoff threshold (percent of its context limit)",
    description: "Once the context of the General's conversation on the Claude CLI reaches this share of its context limit, the General is asked, at the end of a turn and never in the middle of one, to write its handoff. Timon checks the file and starts its next turn on a fresh session that reads it. Between 50 and 95." },
  // A new project used to keep the previous project's context (live test at 106k tokens).
  { key: 'TIMON_GENERAL_FRESH_ON_PROJECT_MIN_TOKENS', type: 'int', default: 30_000, min: 0, max: 1_000_000, group: 'Permissions', advanced: true,
    label: 'Fresh General chat when a new project starts (tokens)',
    description: "When a new project is created, or the General submits the first plan of a project that had none, and the General's conversation already belongs to another project and has grown by at least this many tokens since its session started (its rules and tools alone never count), Timon asks it at the next clean end of turn for the same handoff as at the context threshold, then continues in a fresh session. 0 turns it off. Never mid-turn, never twice for the same project, and never when the General has no session yet." },
  { key: 'TIMON_CONTEXT_MODE', type: 'string', default: 'off', group: 'Permissions', advanced: true,
    label: 'Context measurement (remote agents)',
    description: 'off: nothing is measured. shadow: each request a remote agent (ChatGPT plan) sends is measured — sizes, counts, a short hash and the usage the provider reported, never a text — and kept per mission; the requests stay exactly as they are. on: measured as in shadow, and Timon manages the context: a request over the context budget is not sent (the turn ends with context_over_budget), after a finished turn whose last request passed the threshold the session continues from a record Timon builds (plans and the latest part of the thread) instead of its whole history, and a ChatGPT plan conversation reopened after a restart starts from that record instead of empty. Applies to sessions opened after the change. Any other value reads off.' },
  // min: above the largest seed (32 KiB thread + 8 KiB plans, about 10k tokens) with room to grow;
  // below it a rebase fired every turn (P14 S3 pilot). `rebaseThresholdBytes` clamps env/config too.
  { key: 'TIMON_CONTEXT_THRESHOLD_TOKENS', type: 'int', default: 60_000, min: 16_000, group: 'Permissions', advanced: true,
    label: 'Context threshold (remote agents, mode on)',
    description: 'With the context mode on: once the history a request of a remote agent carries (its fixed instructions and tools not counted) passed this many tokens (estimated at 4 characters each), the next finished turn rebuilds its context from Timon\'s record; after a rebuild, only once it grew again by half this value. At least 16000.' },
  { key: 'TIMON_CONTEXT_REBASE_MIN_TURNS', type: 'int', default: 8, min: 1, max: 1000, group: 'Permissions', advanced: true,
    label: 'Turns between context rebuilds (remote agents, mode on)',
    description: 'With the context mode on: after Timon rebuilt the context of a remote agent, at least this many answered turns run before the next rebuild (each one starts the provider cache anew). A history past the context budget is rebuilt sooner.' },
  { key: 'TIMON_CONTEXT_BUDGET_TOKENS', type: 'int', default: 100_000, min: 1, group: 'Permissions', advanced: true,
    label: 'Context budget (remote agents, mode on)',
    description: 'With the context mode on: a request of a remote agent above this many tokens (estimated at 4 characters each) is not sent; the turn ends with context_over_budget instead of a silent cut.' },
  { key: 'TIMON_CONTEXT_RESULTS', type: 'bool', default: false, group: 'Permissions', advanced: true,
    label: 'Keep tool results for later reading (remote agents)',
    description: "Stores the text of each successful host tool result a remote agent received (file contents, git diffs and logs, after secret redaction) in Timon's database, per mission, so it can be read back later by the same mission and owner. Each result is kept for 7 days, then deleted; deleting the mission deletes them at once. Private vault reads and failed calls are never stored. Off by default." },
  { key: 'TIMON_HOST_TOOLS_ENABLED', type: 'bool', default: false, group: 'Permissions',
    label: 'Host tools for remote agents',
    description: "Offers remote agents tools that run on this machine, inside the mission's folder: read and list files, git status, log and diff, and, with a person's approval for each call, write or delete a file, git add and git commit. Writes need a task worktree and a person watching the mission; main and master are never written. Off by default. Only a signed-in person may change this setting." },

  // ── Wake ──────────────────────────────────────────────────────────────
  { key: 'TIMON_WAKE_SWEEP_MS', type: 'int', default: 30_000, group: 'Wake', unit: 'ms',
    label: 'Inbox sweep frequency',
    description: "How often the inter-agent inbox is scanned. Determines the max delay before a message addressed to an agent wakes it." },
  { key: 'TIMON_WAKE_PAIR_MAX_MESSAGES', type: 'int', default: 30, group: 'Wake',
    label: 'Agent-to-agent messages before holding',
    description: "Most messages two agents may exchange, both directions counted, within the window below without a human stepping in. Past it, their messages are held in the inbox, neither agent is woken by the other, and you get an alert naming the pair. Writing to either agent in the chat resumes them. Task and mission returns are never counted." },
  { key: 'TIMON_WAKE_PAIR_WINDOW_MS', type: 'int', default: 1_800_000, group: 'Wake', unit: 'ms',
    label: 'Agent-to-agent window', advanced: true,
    description: "Sliding window over which the agent-to-agent messages above are counted." },

  // ── Memory: injection ─────────────────────────────────────────────────
  { key: 'TIMON_MEMORY_INJECTION_ENABLED', type: 'bool', default: true, group: 'Memory — injection',
    label: 'Inject memory into prompts',
    description: "Injects learned rules and pitfalls into every agent's prompt at spawn. Disabling it makes agents amnesic from one mission to the next." },
  { key: 'TIMON_MEMORY_CORE_CAP', type: 'int', default: 10, group: 'Memory — injection',
    label: 'Injected core rules (ceiling)',
    description: "Maximum number of \"core\" rules injected at spawn. Higher = better-informed agents, but a heavier prompt on every mission." },
  { key: 'TIMON_MEMORY_RECALL_MAX_CHARS', type: 'int', default: 12_000, group: 'Memory — injection', unit: 'characters',
    label: 'Memory recall budget',
    description: "Character budget allocated to memory recall in the prompt. Caps the token cost of injection." },
  { key: 'TIMON_MEMORY_SEARCH_CAP', type: 'int', default: 40, group: 'Memory — injection',
    label: 'Max memory search results', advanced: true,
    description: "Number of results returned by a memory search." },

  { key: 'TIMON_VAULT_PATH', type: 'string', default: '', group: 'Memory — injection', owner: '@timon/memory', input: 'directory',
    label: 'Obsidian vault folder',
    description: "Folder of one Obsidian vault, used by search, the librarian, the graph and dreaming. Empty: those stay off unless the older vault setting still names a folder. Agents search it; a change is only a proposal with a diff that a person approves, a snapshot is kept before each write, and notes are never removed." },
  { key: 'TIMON_VAULT_SEARCH_VARIANT', type: 'string', default: 'index', group: 'Memory — injection', owner: '@timon/memory',
    label: 'Vault search method', advanced: true, choices: ['index', 'scan', 'legacy'],
    description: "How the vault is searched. index: a full-text index kept beside Timon's data, rebuilt whenever it is deleted. scan: reads every note at each search, same ranking. legacy: the earlier search, every word must occur and nothing is ranked." },
  { key: 'TIMON_VAULT_FOLDER_WEIGHTS', type: 'string', default: '', group: 'Memory — injection', owner: '@timon/memory',
    label: 'Vault folder weights', advanced: true,
    description: 'JSON list of {"prefix": "folder/sub", "weight": 1.1}: notes under a folder rank a little higher or lower. Weights are kept between 0.5 and 1.5. Empty: only inbox and archive folders count less.' },

  // ── Memory: fact capture ──────────────────────────────────────────────
  { key: 'TIMON_FACT_CAPTURE_ENABLED', type: 'bool', default: false, group: 'Memory — capture',
    label: 'Capture facts at the end of a mission',
    description: "At the end of each mission, a small model extracts the notable facts (decisions, pitfalls, preferences). That is the source that feeds the overnight synthesis." },
  { key: 'TIMON_FACT_CAPTURE_MODEL', type: 'string', default: 'claude-haiku-5-5', group: 'Memory — capture',
    label: 'Capture model',
    description: "Model that extracts facts at the end of a mission. Deliberately small and fast: the job is simple and fires on every mission." },
  { key: 'TIMON_LESSONS_ENABLED', type: 'bool', default: false, group: 'Memory — capture',
    label: 'Lesson candidates from task events',
    description: "When a task ends on an error, when a review asks for changes, when a person sends a task back with a reason, or when a task succeeds after one of those, Timon stores one lesson candidate as a note in the vault inbox (90-Inbox/TIMON). Only a real error counts (a crash, a timeout, a red check, a review that asked for changes, a correction by a person), not a task that waits for a decision. Each note names its evidence (task, review, mission, commit); a review's finding, or a commit Timon recorded itself and found in the repository, makes it verified. An error recorded a second time, in any project, becomes a rule; a person's correction becomes one at once. Needs a configured vault. Off (default) = nothing is stored." },
  { key: 'TIMON_LESSONS_MODEL', type: 'string', default: 'claude-haiku-5-5', group: 'Memory — capture',
    label: 'Lesson model',
    description: "Small model that words a lesson after a failed task or a later successful attempt. It may also name the kind of mistake, so that the same mistake is recognised under other words. It runs only while the reason lesson_draft is allowed in Background model calls; without it a note holds the recorded facts only." },
  { key: 'TIMON_LESSONS_DAILY_MODEL_CALLS', type: 'int', default: 10, group: 'Memory — capture',
    min: 0, max: 100, label: 'Lesson model calls per day',
    description: "Most model calls lesson candidates may start in one day (UTC). 0 = never a model." },
  { key: 'TIMON_LESSON_HINTS_ENABLED', type: 'bool', default: false, group: 'Memory — capture',
    label: 'Known errors in the task of a worker',
    description: "Before a worker starts a task, Timon adds the errors it recorded to the task's first message, marked as hints: every rule (an error recorded at least twice, or corrected by a person, in any project) that fits the kind of task, and up to three verified lessons of the task's own project. A hint is no permission and never replaces an approval. Off (default) = the task's message is unchanged." },
  { key: 'TIMON_EVALUATION_ENABLED', type: 'bool', default: false, group: 'Memory — capture',
    label: 'Evaluate finished jobs',
    description: "When a job ends (done, merged or failed), Timon scores it from 0 to 100 from figures it recorded itself: the outcome, review rounds and failed runs, the pull request's checks, your corrections, and its time and cost against the usual ones of the same kind of task. Nothing an agent wrote about its own work counts. A model adds its opinion on every job, only while the reason evaluation_judge is allowed in Background model calls. The Evaluation tile shows the scores; the record only grows and says when a row was changed. Off (default) = nothing is scored." },
  { key: 'TIMON_EVALUATION_MODEL', type: 'string', default: 'claude-opus-5-6', group: 'Memory — capture',
    label: 'Evaluation model',
    description: "Model that gives an opinion on every finished job, independent of the agents that did it. It runs only while the reason evaluation_judge is allowed in Background model calls, without any tool. A job it calls a failure gets at most 59 points; it never lifts a failed job. Once a day it also looks at the rules that wait and takes over those it finds right, at most three new ones; the Learning tile shows each one, and you take it back with one click. Your own words stay as you wrote them." },
  { key: 'TIMON_EVALUATION_DAILY_MODEL_CALLS', type: 'int', default: 100, group: 'Memory — capture',
    min: 0, max: 500, label: 'Evaluation model calls per day',
    description: "Most jobs the evaluation model may be asked about in one day (UTC), the most doubtful first. 0 = never a model." },
  { key: 'TIMON_LIVE_OBSERVER_ENABLED', type: 'bool', default: true, group: 'Memory — capture',
    label: 'Live observer',
    description: "While the General works, the evaluation model reads your conversation with it: at the end of its answers and at once when it starts a building helper. It compares what you said with what the General said and did. If the General clearly goes against you (for example builds before the plan you asked for), a note labelled Observer appears in the chat and the General receives it. The note is not you: it approves and decides nothing. At most three notes per conversation and hour. It runs only while Evaluate finished jobs is on and the reason evaluation_judge is allowed in Background model calls." },
  { key: 'TIMON_LIVE_OBSERVER_DAILY_CALLS', type: 'int', default: 60, group: 'Memory — capture',
    min: 0, max: 500, label: 'Observer model calls per day',
    description: "Most looks of the live observer in one day (UTC). 0 = never a model." },
  { key: 'TIMON_EVENING_ADVISER_ENABLED', type: 'bool', default: true, group: 'Memory — capture',
    label: 'Evening adviser',
    description: "In the end-of-day run, after dreaming and before the backup, the evaluation model (Evaluation model) looks at what waits for you and decides it, so that only delicate things reach you. Memory rules from the night synthesis: it adopts what is right and new, drops what is wrong, trivial or doubled, and hands anything that changes, replaces or lowers a rule, or touches approvals, protections, money, credentials or publishing, to you; at most three new core rules a day. Forgotten leftovers in the General's own scratch folders (older than 24 hours): it moves clearly temporary ones to the Recycle Bin, never deleting for good, after checking each again with the same protection as the General's delete card, and never while a mission works in that folder. Ideas from dreaming: it may drop weak or doubled ones, never adopt or start one. It runs only while the reason evaluation_judge is allowed in Background model calls and Evaluation model calls per day is above 0; every decision is listed with its reason in the end-of-day report, and a rule it adopted shows on the Memory page with a one-click Take back. Off = nothing is decided for you and the cards stay as they were." },
  { key: 'TIMON_PARKED_DIR', type: 'string', default: '', group: 'Memory — capture',
    label: 'Folder for put-aside leftovers',
    description: "A leftover the evening adviser asked about and got no answer on for three days is moved, never deleted, into this folder with a note of where it came from. Empty (default) = the folder Aufgehoben inside the General's work folder. It must be on the same drive as that work folder." },
  { key: 'TIMON_PROJECT_BACKUP_DIR', type: 'string', default: '', group: 'Memory — capture',
    label: 'Folder for project copies',
    description: "At end of day every project with work that exists nowhere else is copied, including uncommitted and new files, as a checked git bundle into this folder; the project itself is only read and nothing is uploaded. Ignored files and anything that looks like credentials are never copied and are named. Empty (default) = the folder backup-projekte in Timon's home. It counts as secured only on another physical disk than the project; a virtual disk counts as the disk its file is on." },
  { key: 'TIMON_VAULT_DUPES_WEEKLY', type: 'bool', default: false, group: 'Memory — capture',
    label: 'Weekly duplicate check of the vault',
    description: "Once a week Timon looks for notes in the vault that likely say the same thing and opens at most ten proposals for you: a copy is proposed to be marked as replaced (gilt: nein), a similar note to be compared, two notes that may contradict each other are marked as a conflict. Nothing is deleted and no note changes until you approve. A pair you refused is not proposed again while both notes stay the same. Off (default) = no pass runs." },
  { key: 'TIMON_WORKDAY_NOTE_LINKS', type: 'bool', default: false, group: 'Memory — capture',
    label: 'Link orphan notes at end of day',
    description: "During end of day, before the nightly backup, Timon looks at vault notes that have no link yet. With a checkable reason (same project and an existing project index, or a named note or issue that exists) it can add a wikilink in its own marked block at the end of the note; the rest of the note stays as you wrote it. Off (default) = the step only reports what it would link, and writes nothing. Turn it on after you have checked a preview." },
  { key: 'TIMON_VAULT_DUPES_SKIP', type: 'string', default: '', group: 'Memory — capture',
    label: 'Folders the duplicate check skips',
    description: "Vault folders the weekly duplicate check leaves out, separated by commas, written from the vault's top folder (for example sync/history). Use it for folders a tool fills with generated notes, such as logs or copies of a history. Notes whose front matter says status: checkpoint are always left out. Empty (default) = only the backup and system folders the search skips anyway." },

  // ── Memory: overnight synthesis ───────────────────────────────────────
  { key: 'TIMON_MEMORY_SYNTH_ENABLED', type: 'bool', default: true, group: 'Memory — synthesis',
    label: 'Overnight synthesis enabled',
    description: "Overnight pass that turns accumulated raw facts into durable rules, per project. This is what makes memory progress instead of piling up." },
  { key: 'TIMON_MEMORY_SYNTH_MODEL', type: 'string', default: 'claude-sonnet-5-6', group: 'Memory — synthesis',
    label: 'Synthesis model',
    description: "Memory curator's model. It writes the retained rules directly, with no human validation." },
  { key: 'TIMON_MEMORY_SYNTH_AGENT', type: 'string', default: 'TIMON.librarian', group: 'Memory — synthesis',
    label: 'Agent that synthesises',
    description: "Agent under whose identity the synthesis runs (determines cwd, MCP and permissions)." },
  { key: 'TIMON_MEMORY_SYNTH_HOUR', type: 'int', default: 3, group: 'Memory — synthesis', unit: 'h',
    label: 'Start hour (local)',
    description: "Start of the overnight synthesis window. Placed before scoring and dreaming, which consume its result." },
  { key: 'TIMON_MEMORY_SYNTH_WINDOW_H', type: 'int', default: 4, group: 'Memory — synthesis', unit: 'h',
    label: 'Window width',
    description: "How long synthesis may fire. Past this window it waits for the next night." },
  { key: 'TIMON_MEMORY_SYNTH_MIN_FACTS', type: 'int', default: 5, group: 'Memory — synthesis',
    label: 'Minimum facts to trigger',
    description: "Below this number of pending facts the project is skipped: not enough material for a useful synthesis." },
  { key: 'TIMON_MEMORY_SYNTH_MAX_FACTS', type: 'int', default: 80, group: 'Memory — synthesis',
    label: 'Max facts per pass',
    description: "Ceiling of facts processed per pass, to bound the cost of a night." },
  { key: 'TIMON_MEMORY_SYNTH_SPACING_MS', type: 'int', default: 90_000, group: 'Memory — synthesis', unit: 'ms',
    label: 'Spacing between projects', description: "Spreads credit consumption over the window.", advanced: true },

  // ── Memory: promotion & forgetting ────────────────────────────────────
  { key: 'TIMON_MEMORY_PROMOTION_ENABLED', type: 'bool', default: false, group: 'Memory — promotion',
    label: 'Promotion of recurring facts',
    description: "Spots facts that come back often and proposes them as durable rules." },
  { key: 'TIMON_MEMORY_PROMOTE_THRESHOLD', type: 'int', default: 3, group: 'Memory — promotion',
    label: 'Occurrences before promotion',
    description: "How many times a fact must reappear before it is proposed as a durable rule. Lower = more reactive memory, but noisier." },
  { key: 'TIMON_MEMORY_PROMOTE_INTERVAL_MS', type: 'int', default: 21_600_000, group: 'Memory — promotion', unit: 'ms',
    label: 'Interval between passes', advanced: true,
    description: "How often the recurring-fact promoter runs." },
  { key: 'TIMON_MEMORY_DECAY_ENABLED', type: 'bool', default: false, group: 'Memory — promotion',
    label: 'Gradual forgetting (decay)',
    description: "Archives old non-salient facts. Reversible: facts go into learnings.archive.jsonl. The curated project tier is never touched." },
  { key: 'TIMON_MEMORY_DECAY_HALFLIFE_DAYS', type: 'float', default: 30, group: 'Memory — promotion', unit: 'days',
    label: 'Forgetting half-life',
    description: "Forgetting speed: after one half-life, an unused fact has lost half of its score." },
  { key: 'TIMON_MEMORY_DECAY_THRESHOLD', type: 'float', default: 0.1, group: 'Memory — promotion',
    label: 'Archival threshold', advanced: true,
    description: "Score below which a fact is archived. Higher = more aggressive forgetting." },

  // ── Global digest ─────────────────────────────────────────────────────
  { key: 'TIMON_DIGEST_HOT_DAYS', type: 'int', default: 30, group: 'Global digest', unit: 'days',
    label: '"Hot projects" window',
    description: "Activity window past which a project is no longer considered \"hot\" in the global digest." },
  { key: 'TIMON_DIGEST_HOT_MAX', type: 'int', default: 6, group: 'Global digest',
    label: 'Hot projects kept',
    description: "Number of \"hot\" projects kept in the digest injected into project-less agents." },
  { key: 'TIMON_DIGEST_CHAR_CAP', type: 'int', default: 2_500, group: 'Global digest', unit: 'characters',
    label: 'Max digest size',
    description: "Maximum size of the global digest. It is injected into the prompt, so it is paid in tokens on every concerned mission." },

  // ── Project scoring ───────────────────────────────────────────────────
  { key: 'TIMON_SCORE_ENABLED', type: 'bool', default: true, group: 'Scoring', label: 'Scoring enabled',
    description: "Overnight pass that grades each project (profitability × progress) to prioritise attention. Dreaming relies on it to choose what to think about." },
  { key: 'TIMON_SCORE_MODEL', type: 'string', default: 'claude-sonnet-4-6', group: 'Scoring', label: 'Model',
    description: "Model used to evaluate projects." },
  { key: 'TIMON_SCORE_AGENT', type: 'string', default: 'TIMON.librarian', group: 'Scoring', label: 'Agent',
    description: "Agent under whose identity scoring runs." },
  { key: 'TIMON_SCORE_HOUR', type: 'int', default: 5, group: 'Scoring', unit: 'h',
    label: 'Start hour (local)', description: "After memory synthesis (3 h by default)." },
  { key: 'TIMON_SCORE_WINDOW_H', type: 'int', default: 2, group: 'Scoring', unit: 'h', label: 'Window width',
    description: "How long scoring may fire. Past this window it waits for the next night." },
  { key: 'TIMON_SCORE_STALE_DAYS', type: 'int', default: 14, group: 'Scoring', unit: 'days',
    label: 'Age before re-scoring',
    description: "A project not re-graded for this long is re-evaluated, even with no recent activity." },
  { key: 'TIMON_SCORE_SPACING_MS', type: 'int', default: 90_000, group: 'Scoring', unit: 'ms',
    label: 'Spacing between projects', advanced: true,
    description: "Pause between two graded projects. Spreads credit consumption." },

  // ── Dreaming ──────────────────────────────────────────────────────────
  { key: 'TIMON_DREAM_ENABLED', type: 'bool', default: true, group: 'Dreaming', owner: '@timon/dreams', label: 'Dreaming enabled',
    description: "Overnight pass where the dreaming agent explores improvement leads and opportunities. NEVER creates a task: everything lands in a review queue to be validated." },
  { key: 'TIMON_DREAM_MODEL', type: 'string', default: 'claude-sonnet-5-6', group: 'Dreaming', owner: '@timon/dreams', label: 'Model',
    description: "Model used to dream." },
  { key: 'TIMON_DREAM_AGENT', type: 'string', default: '', group: 'Dreaming', owner: '@timon/dreams', label: 'Agent that dreams',
    description: "Agent under whose identity dreaming runs (cwd, MCP, default model). Empty: the main agent." },
  { key: 'TIMON_DREAM_HOUR', type: 'int', default: 6, group: 'Dreaming', owner: '@timon/dreams', unit: 'h',
    label: 'Start hour (local)', description: "After synthesis (3 h) and scoring (5 h)." },
  { key: 'TIMON_DREAM_WINDOW_H', type: 'int', default: 1, group: 'Dreaming', owner: '@timon/dreams', unit: 'h', label: 'Window width',
    description: "How long dreaming may fire. Past this window it waits for the next night." },
  { key: 'TIMON_DREAM_IMPROVE_TOP_N', type: 'int', default: 4, group: 'Dreaming', owner: '@timon/dreams',
    label: 'Projects explored per night',
    description: "Number of projects explored per night, taken from the highest-graded. We do not dream about cold projects." },
  { key: 'TIMON_DREAM_IMPROVE_PER_PROJECT', type: 'int', default: 2, group: 'Dreaming', owner: '@timon/dreams',
    label: 'Leads per project',
    description: "Number of leads proposed per explored project." },
  { key: 'TIMON_DREAM_OPP_MAX', type: 'int', default: 0, group: 'Dreaming', owner: '@timon/dreams',
    label: 'External opportunities per night',
    description: "Number of business ideas sought per night (web search). 0, the default, switches this phase off; 3 was the earlier value." },
  { key: 'TIMON_DREAM_MIN_PRIORITY', type: 'int', default: 8, group: 'Dreaming', owner: '@timon/dreams',
    label: 'Minimum project priority', description: "Below this, the project is skipped." },
  { key: 'TIMON_DREAM_DEDUP_DAYS', type: 'int', default: 30, group: 'Dreaming', owner: '@timon/dreams', unit: 'days',
    label: 'Deduplication window',
    description: "A lead already proposed inside this window will not be proposed again. Without this, the same ideas would be re-suggested every night." },
  { key: 'TIMON_DREAM_SPACING_MS', type: 'int', default: 90_000, group: 'Dreaming', owner: '@timon/dreams', unit: 'ms',
    label: 'Spacing between dreams', advanced: true,
    description: "Pause between two dreams. Spreads credit consumption over the overnight window." },
  { key: 'TIMON_DREAM_IMPROVE_TIMEOUT_MS', type: 'int', default: 200_000, group: 'Dreaming', owner: '@timon/dreams', unit: 'ms',
    label: 'Timeout of an "improve" dream', advanced: true,
    description: "Anti-hang guard: an improvement dream is not a tracked mission, so the reaper will not catch it." },
  { key: 'TIMON_DREAM_OPP_TIMEOUT_MS', type: 'int', default: 360_000, group: 'Dreaming', owner: '@timon/dreams', unit: 'ms',
    label: 'Timeout of an "opportunity" dream', advanced: true,
    description: "Same for opportunity hunting, which is longer because it performs web searches." },

  // ── Terminal ──────────────────────────────────────────────────────────
  { key: 'TIMON_TERMINAL_ENABLED', type: 'bool', default: true, group: 'Terminal', owner: '@timon/terminal-native',
    label: '"Open a terminal" button',
    description: "Shows in the chat a button that opens the native terminal of the machine hosting the orchestrator, positioned on the mission folder. Disabling it hides the button AND refuses the call on the server side." },
  { key: 'TIMON_TERMINAL_COMMAND', type: 'string', default: 'hyper', group: 'Terminal', owner: '@timon/terminal-native',
    label: 'Terminal command',
    description: "Executable launched with the folder as its only argument (hyper, gnome-terminal, x-terminal-emulator…). No shell is interposed." },

  { key: 'TIMON_TERMINAL_WEB_ENABLED', type: 'bool', default: true, group: 'Terminal', owner: '@timon/terminal-web',
    label: 'Built-in terminal',
    description: "A terminal emulator inside Timon (desktop, browser, phone) running a shell on this machine as the daemon's user. Only accounts holding the \"terminal:open\" permission can open one (the superadmin always can). Disabling it refuses new sessions and attachments." },
  { key: 'TIMON_TERMINAL_WEB_IDLE_MIN', type: 'int', default: 30, group: 'Terminal', owner: '@timon/terminal-web', unit: 'min',
    label: 'Close a detached terminal after',
    description: "A built-in terminal keeps running when its window closes or the phone locks, so a long command finishes. With no window attached for this long, its shell is killed." },
  { key: 'TIMON_TERMINAL_WEB_SHELL', type: 'string', default: '', group: 'Terminal', owner: '@timon/terminal-web', advanced: true,
    label: 'Built-in terminal shell',
    description: "Executable started in each built-in terminal. Empty: your login shell (PowerShell on Windows). Only a signed-in person may change this setting." },
  { key: 'TIMON_TERMINAL_ASSISTANT_SCRIPT', type: 'string', default: '', group: 'Terminal', owner: '@timon/terminal-web', absolutePath: true,
    label: 'Assistant program',
    description: "Full path of a program or script that a button in the top bar opens in a terminal of its own, for example a .ps1 that attaches to your assistant. It runs on this machine as the daemon's user. Empty (default) = no button. Only a signed-in person may change this setting." },
  { key: 'TIMON_TERMINAL_ASSISTANT_NAME', type: 'string', default: 'Assistant', group: 'Terminal', owner: '@timon/terminal-web',
    label: 'Assistant name',
    description: "Label of the assistant's button and title of its terminal." },
  { key: 'TIMON_TERMINAL_ASSISTANT_AUTO_OPEN', type: 'bool', default: true, group: 'Terminal', owner: '@timon/terminal-web',
    label: 'Open the assistant with Timon',
    description: "Opens the assistant's terminal by itself once when the Timon window is opened, on a wide screen. Closed by hand, it stays closed until the window is opened again." },

  // ── Backup ────────────────────────────────────────────────────────────
  // Read by the nightly backup (routines.ts) right after each archive.
  { key: 'TIMON_BACKUP_DIR', type: 'string', default: '', group: 'Backup', owner: '@timon/routines', absolutePath: true,
    label: 'Backup folder',
    description: "Folder the nightly archives are written to, as a full path, best on another disk than the Timon home. It is created when missing. "
      + "Archives already written stay where they are, and the limits below count only those in this folder. "
      + "The archives hold your conversations: choose a folder only your account can read. Only a signed-in person may change this setting. "
      + "Empty (default) = the backups folder of the Timon home." },
  { key: 'TIMON_BACKUP_KEEP', type: 'int', default: 7, group: 'Backup', owner: '@timon/routines', unit: 'archives',
    min: 1, max: 3650,
    label: 'Backups kept',
    description: "Number of nightly archives kept in the backup folder. "
      + "Right after each backup, the oldest ones beyond this number are deleted." },
  { key: 'TIMON_BACKUP_MAX_AGE_DAYS', type: 'int', default: 0, group: 'Backup', owner: '@timon/routines', unit: 'days',
    min: 0, max: 3650,
    label: 'Delete backups older than',
    description: "Archives older than this are deleted right after each backup, whatever their number. "
      + "The newest archive is always kept. 0 = no age limit, only the number above applies." },

  // ── Agent trash ───────────────────────────────────────────────────────
  { key: 'TIMON_AGENT_TRASH_ENABLED', type: 'bool', default: true, group: 'Agent trash', owner: '@timon/agents',
    label: 'Keep deleted agents in the trash',
    description: "Deleting an agent moves its folder (configuration, system prompt, identity docs, memory) to the trash "
      + "of the Timon home, from which it can be restored. Off: a deletion is final." },
  { key: 'TIMON_AGENT_TRASH_RETENTION_DAYS', type: 'int', default: 30, group: 'Agent trash', owner: '@timon/agents', unit: 'days',
    min: 0, max: 3650,
    label: 'Empty the trash after',
    description: "A deleted agent is purged for good this many days after its deletion. 0 = kept until purged by hand." },

  // ── Misc ──────────────────────────────────────────────────────────────
  { key: 'TIMON_BRAIN_VAULT', type: 'string', default: '', group: 'Misc', input: 'directory', advanced: true,
    label: 'Obsidian vault folder',
    description: "Deprecated: use TIMON_VAULT_PATH. Read only when that setting is empty. An existing value is left as it is." },
  { key: 'TIMON_VAULT_MCP_SERVER', type: 'string', default: '', group: 'Misc', advanced: true,
    label: 'Notes connector kept for task agents',
    description: "Id of one external MCP server, as the MCP page lists it (for example the account connector that serves your notes). Task agents and the librarian keep it; every other account connector stays off for them. Empty = none." },
  { key: 'TIMON_PREAPPROVED_MCP_TOOLS', type: 'string', default: '', group: 'Misc', advanced: true,
    label: 'MCP tools allowed without asking',
    description: "Comma-separated tool names (mcp__server__tool) any agent may call without an Allow/Deny card. List read-only tools only: a write stays behind a decision." },
  { key: 'TIMON_PROTECTED_PATHS', type: 'string', default: '', group: 'Misc', advanced: true,
    label: 'Folders the General never deletes',
    description: "Folders and files the General's delete tool always refuses, with everything inside them and every folder that holds them. One path per line or separated by semicolons. Disk roots, system folders, profile folders, Timon's own home, registered projects and git repositories are protected anyway." },
  { key: 'TIMON_MCP_STDIO_BRIDGE', type: 'bool', default: true, group: 'Misc', advanced: true,
    label: 'Run MCP servers with variables outside the agent',
    description: "On: a local (stdio) MCP server that has environment variables is started by Timon itself and reached by the agent through Timon, so its variables are never written into the agent's configuration; if it cannot start, the agent runs without it. Agents that cannot reach an MCP server through Timon yet, such as opencode and Hermes, start it themselves, with its variables, as when this is off. Off: the agent's tool starts it as before, its variables written in its configuration." },
  { key: 'TIMON_CHROME_PATH', type: 'string', default: '', group: 'Misc', advanced: true,
    label: 'Chrome used to sign in from the built-in browser',
    description: "Empty = Google Chrome, then Microsoft Edge, then Chromium, found automatically. Full path of the Chrome, Edge or Chromium to open for Sign in with Chrome (the file must be named like one of them); needed only when yours is installed somewhere unusual or as a snap or flatpak." },
  { key: 'TIMON_LOG_SYSTEM_PROMPT', type: 'bool', default: false, group: 'Misc',
    label: 'Log the full system prompt',
    description: "Debug: very verbose. Written to prompts-<day>.log in the tmp folder of the Timon home, not to the daemon log.", advanced: true },

  // ── Maintenance (person-only routes; empty = feature off) ─────────────
  // Env or timon.config.json only: these start a scheduled task that restarts
  // the daemon, or run the owner's publish/merge helpers. Never a Settings toggle.
  { key: 'TIMON_LIVE_UPDATE_TASK', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'Live update scheduled task',
    description: "Windows scheduled task name the person-only live-update route runs (`schtasks /Run /TN`). Empty = feature off." },
  { key: 'TIMON_LIVE_UPDATE_RESULT', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'Live update result file',
    description: "Absolute path of the JSON file the live-update task writes ({state, detail, from, to, at}). Empty = no last result." },
  { key: 'TIMON_PUBLISH_COMMAND', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'Publish command argv',
    description: "JSON array of argv for the controlled publish helper (e.g. [\"python\",\"-I\",\"C:/Users/…/controlled_publish.py\"]). Empty = feature off." },
  { key: 'TIMON_PUBLISH_CHECK_COMMAND', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'Publish check command argv',
    description: "JSON array of argv run before publishing, with the worktree as last argument. Empty = no pre-check." },
  // The real pre-upload check takes 18-26 min; the old 20 min constant killed good runs.
  { key: 'TIMON_PUBLISH_CHECK_TIMEOUT_MS', type: 'int', default: 2_700_000, min: 300_000, max: 7_200_000, group: 'Misc', hidden: true,
    label: 'Publish check timeout',
    description: "Milliseconds the publish pre-check may run before it is killed (default 45 min, between 5 and 120 min). Env or timon.config.json only." },
  { key: 'TIMON_MERGE_COMMAND', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'Merge command argv',
    description: "JSON array of argv for the controlled merge helper. Empty = feature off." },
  { key: 'TIMON_WORKDAY_END_TASK', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'End-of-workday guard scheduled task',
    description: "Windows scheduled task name the person-only end-of-workday (Feierabend) route starts after writing the guard contract (`schtasks /Run /TN`). Empty = feature off." },
  { key: 'TIMON_WORKDAY_CLI_UPDATE_TASK', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'End-of-workday CLI update scheduled task',
    description: "Windows scheduled task name the end-of-workday run starts for the CLI update step and waits on. Empty = that step is skipped." },

  { key: 'TIMON_NIGHT_SHIFT', type: 'string', default: 'off', group: 'Misc', hidden: true,
    label: 'Night shift after the end of the workday',
    description: "off (default), report or on. on: after the end-of-workday steps the General works at most 2 hours on one thing before the backup. report: at most 10 minutes, read only, it writes down what it would do." },
  { key: 'TIMON_NIGHT_SHIFT_DIR', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'Night shift folder',
    description: "Folder the night results are written to; the General must be able to write there. Empty = `night-shift` in the main agent's working folder." },
  { key: 'TIMON_NIGHT_SHIFT_CHANNEL_BOOK', type: 'string', default: '', group: 'Misc', hidden: true,
    label: 'Night shift channel rules',
    description: "Text file with the rules of your video channel; its content is given to the night conversation. Empty = none." },
  { key: 'TIMON_NIGHT_SHIFT_SPEECH', type: 'string', default: 'off', group: 'Misc', hidden: true,
    label: 'Night shift narrator voice',
    description: "on: the night conversation may use the narrator voice (your Gemini key, which may cost money). Default off." },

  { key: 'TIMON_NIGHT_SHIFT_BROWSER', type: 'string', default: 'off', group: 'Misc', hidden: true,
    label: 'Night shift browser',
    description: "on: the night conversation may open, read and scroll pages in the built-in browser, also those you are signed in to there. It cannot click, type or run scripts. Default off." },

  // ── Infra ─────────────────────────────────────────────────────────────
  // These keys were read as `process.env.*` directly, outside the registry:
  // invisible from the UI and impossible to take along in an export. They
  // joined the registry in P0.3. Defaults reproduce EXACTLY the historical
  // default at the read site.
  // Read by `timon service install` and the update runner through
  // `browser-host-service.ts`, in the same order, without this module (no database there).
  { key: BROWSER_HOST_SETTING, type: 'bool', default: true, group: 'Infra', advanced: true,
    label: 'Built-in browser service on a server',
    description: "Linux, installed package, no desktop session (a server): installing the background service also installs a second one that runs the built-in browser with no window, so agents can browse with the app closed. Off: it is not installed, and the next service install or update removes it. Never installed on a machine with a desktop, where the Timon app runs the browser." },
  { key: 'TIMON_ORCH_URL', type: 'string', default: 'http://localhost:3000', group: 'Infra', advanced: true,
    label: 'Orchestrator URL for agents',
    description: "Injected into TIMON MCPs launched in missions." },
  { key: 'TIMON_PUBLIC_API_URL', type: 'string', default: 'http://api.timon.localhost', group: 'Infra', advanced: true,
    label: 'Public API URL',
    description: "Base of the OAuth redirect_uri; must be reachable from the browser." },
  { key: 'TIMON_PUBLIC_APP_URL', type: 'string', default: 'http://timon.localhost', group: 'Infra', advanced: true,
    label: 'Public app URL',
    description: "Where the user returns after an OAuth dance." },
  { key: 'TIMON_TRAEFIK_HOST', type: 'string', default: 'traefik', group: 'Infra', advanced: true,
    label: 'Traefik container name',
    description: "Host reachable for Traefik from the docker network." },
  { key: 'TIMON_DEPLOY_HOOK_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/kanban-code',
    label: 'Rebuild Docker services after a merge',
    description: 'Off by default. When on, a completed merge that touched app/, channels/ or remote/ asks you before rebuilding — an agent cannot switch this on or approve the rebuild.' },
  { key: 'TIMON_COMPOSE_PROJECT', type: 'string', default: '', group: 'Infra', owner: '@timon/kanban-code',
    allowEmpty: true, advanced: true,
    label: 'Docker Compose project name',
    description: 'Trusted Compose project name (-p) for post-merge rebuilds. Empty (default) = no rebuild card is offered. Never guessed from the checkout folder name.' },
  { key: 'TIMON_BROWSER_IMAGE', type: 'string', default: 'lscr.io/linuxserver/chromium:latest', group: 'Infra', owner: '@timon/browser-embedded', advanced: true,
    label: 'Embedded browser image' },
  { key: 'TIMON_BROWSER_PROXY_IMAGE', type: 'string', default: 'alpine/socat', group: 'Infra', owner: '@timon/browser-embedded', advanced: true,
    label: 'CDP relay image' },
  { key: 'TIMON_BROWSER_NETWORK', type: 'string', default: 'traefik_network', group: 'Infra', owner: '@timon/browser-embedded', advanced: true,
    label: 'Browser docker network' },
  { key: 'TIMON_BROWSER_HOSTS', type: 'string', default: 'timon.localhost', group: 'Infra', owner: '@timon/browser-embedded', advanced: true,
    label: 'Routable hosts of the browser stream',
    description: 'Comma-separated.' },
  { key: 'TIMON_BROWSER_WEB_PORT', type: 'int', default: 3000, group: 'Infra', owner: '@timon/browser-embedded', advanced: true,
    label: 'Browser container web port' },
  { key: 'TIMON_BROWSER_IDLE_MINUTES', type: 'int', default: 30, group: 'Infra', owner: '@timon/browser-embedded', unit: 'min',
    label: 'Auto-close the browser after inactivity',
    description: '≤ 0 disables automatic close.' },
  { key: 'TIMON_BROWSER_RECORDING_RETENTION_DAYS', type: 'int', default: 7, group: 'Infra', owner: '@timon/browser-recording', unit: 'days',
    label: 'Keep unlearned browser recordings',
    description: 'Recordings not turned into a skill are deleted after this many days. ≤ 0 keeps them until deleted by hand.' },
  { key: 'TIMON_BROWSER_ANNOTATION_RETENTION_DAYS', type: 'int', default: 7, group: 'Infra', owner: '@timon/browser-annotations', unit: 'days',
    label: 'Keep open browser annotations',
    description: 'Annotations not resolved or dismissed are deleted after this many days. ≤ 0 keeps them until deleted by hand.' },
  { key: 'TIMON_BROWSER_ANNOTATION_RESOLVED_RETENTION_DAYS', type: 'int', default: 1, group: 'Infra', owner: '@timon/browser-annotations', unit: 'days',
    label: 'Keep resolved browser annotations',
    description: 'Resolved or dismissed annotations are deleted this many days after their resolution. ≤ 0 keeps them until deleted by hand.' },
  { key: 'TIMON_CHROME_DEVTOOLS_MCP', type: 'string', default: 'chrome-devtools-mcp@latest', group: 'Infra', owner: '@timon/browser-embedded', advanced: true,
    label: 'chrome-devtools MCP npm package' },
  { key: 'TIMON_VAPID_SUBJECT', type: 'string', default: 'mailto:timon@localhost', group: 'Infra', owner: '@timon/web-push', advanced: true,
    label: 'VAPID subject (Web Push)' },
  { key: 'TIMON_VAPID_PUBLIC_KEY', type: 'string', default: '', group: 'Infra', owner: '@timon/web-push', advanced: true,
    label: 'VAPID public key',
    description: "The PRIVATE key stays out of the registry (secret, env or secrets.env only)." },
  { key: 'TIMON_ALLOW_HTTP', type: 'bool', default: false, group: 'Infra', advanced: true,
    label: 'Allow remote access over HTTP',
    description: "Local development only: without HTTPS, the remote token travels in the clear. Applied when the app restarts. An app served by Docker Compose ignores this setting: it reads TIMON_ALLOW_HTTP from its .env." },
  { key: 'VF_DB_PATH', type: 'string', default: '', group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'video-factory database',
    description: "Empty disables the Video Factory connection." },
  { key: 'STUDIO_DIR', type: 'string', default: '', group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'video studio folder',
    description: "Folder of the video studio (it holds ablauf/studio.mjs). The General's studio_job tool runs that program only. Empty = the tool answers \"not set up\". Needs the video-factory module." },
  { key: 'STUDIO_NODE', type: 'string', default: '', group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Node program for the video studio',
    description: "Empty = the program that runs the daemon. The studio needs Node 24 or newer." },
  { key: 'STUDIO_RESUME_MINUTES', type: 'int', default: 20, min: 5, max: 240, group: 'Infra', unit: 'min', owner: '@timon/video-factory', advanced: true,
    label: 'video studio: look at open jobs every',
    description: "Open studio jobs go on (fetch, cut, check) after a start and then at this interval. Nothing runs while no job is open." },
  { key: 'DOT_MAIL_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Order start pictures from the Dot by mail',
    description: "When a studio job lacks start pictures, the General may mail the picture order to the Dot (studio_job request_pictures) and the replies are collected here. Off by default. Needs DOT_MAIL_FROM, DOT_MAIL_TO and the secret DOT_MAIL_APP_PASSWORD in the vault. Only a signed-in person can change it." },
  { key: 'DOT_MAIL_FROM', type: 'string', default: '', group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Gmail address used for the Dot',
    description: "Your Gmail address. It sends the order to the Dot and receives the replies. The app password is the secret DOT_MAIL_APP_PASSWORD in the vault. Only a signed-in person can change it." },
  { key: 'DOT_MAIL_TO', type: 'string', default: '', group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Address of the Dot',
    description: "The one address that receives the picture orders; it must end in @dotmail.com. Only a signed-in person can change it." },
  { key: 'MAIL_HOTMAIL_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Read Hotmail',
    description: "Reads the inbox of your Hotmail / Outlook.com account, read only, through the Microsoft 365 mail server in MAIL_HOTMAIL_MCP_DIR. Off by default. You sign in once yourself with Hotmail-anmelden.cmd in that folder. Only a signed-in person can change it." },
  { key: 'MAIL_HOTMAIL_MCP_DIR', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true, input: 'directory',
    label: 'Folder of the Microsoft 365 mail server',
    description: "The folder that holds node_modules/@softeria/ms-365-mcp-server and Hotmail-anmelden.cmd. It is started only for the length of one query. Only a signed-in person can change it." },
  { key: 'MAIL_GMAIL_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Read Gmail',
    description: "Reads the inbox of your Gmail account over IMAP, read only (nothing is marked as read). Together with MAIL_GMAIL_SEND_ENABLED this is the only way the mail module uses the secret DOT_MAIL_APP_PASSWORD. Off by default. Only a signed-in person can change it." },
  { key: 'MAIL_GMAIL_ADDRESS', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'Gmail address to read',
    description: "Empty = the address in DOT_MAIL_FROM. Only a signed-in person can change it." },
  { key: 'MAIL_CONTACT_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Read the contact address',
    description: "Reads the inbox of your own mail address over IMAP, read only. Needs the host, the port, the address and the secret MAIL_CONTACT_PASSWORD in the vault. Off by default. Only a signed-in person can change it." },
  { key: 'MAIL_CONTACT_HOST', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'IMAP server of the contact address',
    description: "The IMAP server name of the mail provider, for example imap.example.org. Only a signed-in person can change it." },
  { key: 'MAIL_CONTACT_PORT', type: 'int', default: 993, min: 1, max: 65535, group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'IMAP port of the contact address',
    description: "The encrypted IMAP port, normally 993. Only a signed-in person can change it." },
  { key: 'MAIL_CONTACT_ADDRESS', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'Contact address (login name)',
    description: "The address of the mailbox, also the login name. The password is the secret MAIL_CONTACT_PASSWORD in the vault. Only a signed-in person can change it." },
  { key: 'MAIL_STUDIO_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Read the studio address',
    description: "Reads the inbox of your studio mail address over IMAP, read only. Needs the host, the port, the address and the secret MAIL_STUDIO_PASSWORD in the vault. Off by default. Only a signed-in person can change it." },
  { key: 'MAIL_STUDIO_HOST', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'IMAP server of the studio address',
    description: "The IMAP server name of the mail provider, for example imap.example.org. Only a signed-in person can change it." },
  { key: 'MAIL_STUDIO_PORT', type: 'int', default: 993, min: 1, max: 65535, group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'IMAP port of the studio address',
    description: "The encrypted IMAP port, normally 993. Only a signed-in person can change it." },
  { key: 'MAIL_STUDIO_ADDRESS', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'Studio address (login name)',
    description: "The address of the mailbox, also the login name. The password is the secret MAIL_STUDIO_PASSWORD in the vault. Only a signed-in person can change it." },
  { key: 'MAIL_HOTMAIL_SEND_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Send answers from Hotmail',
    description: "Lets you send an answer to a Hotmail message from the page E-mails, with the button Send, after you have seen the whole text. The General can only write a draft. Needs a second sign-in that includes the right to send. Separate from the reading switch; off by default. Only a signed-in person can change it." },
  { key: 'MAIL_GMAIL_SEND_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Send answers from Gmail',
    description: "Lets you send an answer to a Gmail message from the page E-mails, with the button Send, after you have seen the whole text. The General can only write a draft. Uses the secret DOT_MAIL_APP_PASSWORD over SMTP (smtp.gmail.com). Separate from the reading switch; off by default. Only a signed-in person can change it." },
  { key: 'MAIL_CONTACT_SEND_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Send answers from the contact address',
    description: "Lets you send an answer to a message of the contact address from the page E-mails, with the button Send, after you have seen the whole text. The General can only write a draft. Needs MAIL_CONTACT_SMTP_HOST. Separate from the reading switch; off by default. Only a signed-in person can change it." },
  { key: 'MAIL_CONTACT_SMTP_HOST', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'SMTP server of the contact address',
    description: "The SMTP server name of the mail provider, for example smtp.example.org. The connection is encrypted and the certificate is checked. Login name and password are the same as for reading. The sent answer is not copied to the Sent folder of this mailbox. Only a signed-in person can change it." },
  { key: 'MAIL_CONTACT_SMTP_PORT', type: 'int', default: 465, min: 1, max: 65535, group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'SMTP port of the contact address',
    description: "465 (encrypted from the start) or 587 (STARTTLS, required). Only a signed-in person can change it." },
  { key: 'MAIL_STUDIO_SEND_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/mail',
    label: 'Send answers from the studio address',
    description: "Lets you send an answer to a message of the studio address from the page E-mails, with the button Send, after you have seen the whole text. The General can only write a draft. Needs MAIL_STUDIO_SMTP_HOST. Separate from the reading switch; off by default. Only a signed-in person can change it." },
  { key: 'MAIL_STUDIO_SMTP_HOST', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'SMTP server of the studio address',
    description: "The SMTP server name of the mail provider, for example smtp.example.org. The connection is encrypted and the certificate is checked. Login name and password are the same as for reading. The sent answer is not copied to the Sent folder of this mailbox. Only a signed-in person can change it." },
  { key: 'MAIL_STUDIO_SMTP_PORT', type: 'int', default: 465, min: 1, max: 65535, group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'SMTP port of the studio address',
    description: "465 (encrypted from the start) or 587 (STARTTLS, required). Only a signed-in person can change it." },
  { key: 'MAIL_PYTHON', type: 'string', default: '', group: 'Infra', owner: '@timon/mail', advanced: true,
    label: 'Python program for reading mail',
    description: "Empty = look for python3, python or py. The IMAP reader is a small standard-library Python program. Only a signed-in person can change it." },
  { key: 'GOOGLE_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/google',
    label: 'Google Calendar and Google Docs for the General',
    description: "The General may look at, enter, change and delete your calendar events and find, read and change your own Google documents (never create or delete one, never invite anyone). Needs GOOGLE_DIR. Off by default. Only a signed-in person can change it." },
  { key: 'GOOGLE_DIR', type: 'string', default: '', group: 'Infra', owner: '@timon/google', advanced: true, input: 'directory',
    label: 'Folder with the Google sign-in',
    description: "The folder that holds client.json and zugang.json (the saved Google sign-in). The files are read only when a token is needed and never copied. Only a signed-in person can change it." },
  { key: 'STUDIO_LIBRARY_DIR', type: 'string', default: '', group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Studio: library folder for finished results',
    description: "Empty = off. A folder of yours (it must exist): every finished song is also copied to Musik/<name>.wav inside it, never over a file that is already there. The original stays in the studio folder. Only a signed-in person can change it." },
  { key: 'FLOW_MUSIC_ENABLED', type: 'bool', default: false, group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Make songs with Google Flow Music',
    description: "The General may order one song at a time (studio_job song). A fixed program drives flowmusic.app in the browser profile \"Flow Music\" (sign in there once), uses your saved vocal and saves the WAV in the studio folder. Off by default. Only a signed-in person can change it." },
  { key: 'FLOW_MUSIC_VOICE', type: 'string', default: 'Layan', group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Saved vocal for Flow Music',
    description: "Name of the vocal saved in your Flow Music library that sings every song. Only a signed-in person can change it." },
  { key: 'FLOW_MUSIC_MAX_PER_DAY', type: 'int', default: 5, min: 1, max: 20, group: 'Infra', owner: '@timon/video-factory', advanced: true,
    label: 'Flow Music: most songs per day',
    description: "Every order counts, also one whose result is unclear. Only a signed-in person can change it." },
  { key: 'DISPATCHER_INTERVAL_MS', type: 'int', default: 60_000, group: 'Infra', unit: 'ms', advanced: true,
    label: 'Kanban dispatcher cadence' },
  { key: 'TIMON_EVENTS_HOT_DAYS', type: 'int', default: 0, group: 'Infra', unit: 'days',
    label: 'Hot retention of the events table',
    description: "0 = archival disabled. Past this, older events migrate to ~/.timon/archive/events.db. They stay readable, but a default export or backup no longer includes them." },
  { key: 'TIMON_EVENTS_RETENTION_DAYS', type: 'int', default: 180, group: 'Infra', unit: 'days',
    min: 0, max: 36_500,
    label: 'Mission history retention',
    description: "The messages, tool calls and outputs of a mission idle for longer than this are deleted for good, archived ones included, once a day. The mission stays in the list with its title. A running mission, or one an open task still needs, keeps its whole history. 0 keeps everything." },
  { key: 'TIMON_LEARNINGS_RETENTION_DAYS', type: 'int', default: 0, group: 'Infra', unit: 'days',
    min: 0, max: 36_500,
    label: 'Raw memory facts retention',
    description: "Raw facts agents noted after their missions (learnings, and each agent's learnings.jsonl files) older than this are deleted for good, once a day. Curated memory rules are not affected. 0 keeps everything." },
  { key: 'TIMON_TRACE_SPANS_RETENTION_DAYS', type: 'int', default: 90, group: 'Infra', unit: 'days', advanced: true,
    min: 0, max: 3650,
    label: 'Mission timeline retention',
    description: "The timeline of a mission over for this long is removed, keeping its tool, error and duration totals; a button on the mission rebuilds it from its events. A workflow run's own steps are kept. 0 keeps every timeline." },
  { key: 'TIMON_INTEGRATION_RECEIPT_RETENTION_DAYS', type: 'int', default: 30, group: 'Infra', unit: 'days', advanced: true,
    min: 0, max: 3650,
    label: 'Delivered integration messages retention',
    description: "Messages a messaging integration delivered are kept this long to recognise a provider sending them again, then deleted. A message that ran out of retries is kept this long after its failure, for you to replay it. Messages still being processed are never deleted. 0 keeps them forever." },
  { key: 'TIMON_LOG_RETENTION_DAYS', type: 'int', default: 14, group: 'Infra', unit: 'days',
    label: 'Log retention',
    description: "Daily log files (daemon, desktop app, prompt dumps) in the tmp folder of the Timon home older than this are deleted. 0 keeps them forever." },
  { key: 'TIMON_LOG_MAX_MB', type: 'int', default: 200, group: 'Infra', unit: 'MB',
    label: 'Log size ceiling',
    description: "Past this total, the oldest daily log files are deleted first. 0 = no ceiling." },
  { key: 'TIMON_TRACE_SPAN_MAX_BYTES', type: 'int', default: 4096, group: 'Infra', unit: 'bytes', advanced: true,
    label: 'Trace span payload ceiling',
    description: "Maximum size of a span's input / output (tool arguments, tool result) kept in trace_spans. Larger values are truncated; the events table keeps the full payload." },
  { key: 'TIMON_TTS_URL', type: 'string', default: '', group: 'Infra', owner: '@timon/tts', advanced: true,
    label: 'External TTS service URL',
    description: "Empty = the local TTS service (container) is used." },
  { key: 'TIMON_GPT_LIVE_ENABLED', type: 'bool', default: false, group: 'Voice', owner: '@timon/gpt-live',
    label: 'GPT-Live conversation mode',
    description: "Adds a live voice conversation button to the chat composer. Uses the OPENAI_GPT_LIVE_API_KEY secret, billed per minute by OpenAI." },
  { key: 'TIMON_VOICE_USE_GPT_LIVE', type: 'bool', default: false, group: 'Voice', owner: '@timon/gpt-live',
    label: 'Use GPT-Live for the voice conversation',
    description: "The voice conversation runs on Gemini Live by default. On: it runs on OpenAI GPT-Live instead, with its own switch and key." },
  { key: 'TIMON_GEMINI_LIVE_ENABLED', type: 'bool', default: false, group: 'Voice', owner: '@timon/gemini-live',
    label: 'Gemini Live conversation mode',
    description: "Adds a live voice conversation button to the chat composer and lets the General's screen speak with Gemini's voice. Uses the GEMINI_API_KEY secret, billed by Google." },
  { key: 'TIMON_GEMINI_LIVE_VOICE', type: 'string', default: '', group: 'Voice', owner: '@timon/gemini-live',
    label: 'Gemini Live voice', choices: GEMINI_LIVE_VOICES,
    description: "One of the voices the Live API offers (the Gemini app's own voices are not among them). Empty = Google's default voice. Applies from the next conversation; Interface › Dictation plays a sample of each." },
];

const BY_KEY = new Map(SETTINGS.map((d) => [d.key, d]));

/** Keys removed from the registry, with the reason a user who still sets them
 *  gets in the log. A removed key is otherwise silently ignored — `timon.config.json`
 *  accepts any key and the env is never validated — and a user tuning a knob
 *  that no longer does anything deserves to be told. */
export const RETIRED_SETTINGS: Readonly<Record<string, string>> = {
  // 19/09/2026: a finite MemoryHigh on the mission slice throttles it into
  // memory pressure, pressure propagates up to user@UID.service, and
  // systemd-oomd then killed the whole graphical session (resources.ts).
  TIMON_DAY_MEM_HIGH_GB: 'the mission slice no longer has a soft memory threshold; TIMON_DAY_MEM_MAX_GB is the only memory ceiling',
  TIMON_NIGHT_MEM_HIGH_GB: 'the mission slice no longer has a soft memory threshold; TIMON_NIGHT_MEM_MAX_GB is the only memory ceiling',
};

/** Retired keys still defined somewhere, with where. Empty in the normal case. */
export function retiredSettingsInUse(): { key: string; source: Exclude<SettingSource, 'default'> }[] {
  const stored = dbApi.getAllSettings();
  const fromConfig = configSettings();
  const out: { key: string; source: Exclude<SettingSource, 'default'> }[] = [];
  for (const key of Object.keys(RETIRED_SETTINGS)) {
    const env = process.env[key];
    if (env !== undefined && env !== '') out.push({ key, source: 'env' });
    else if (fromConfig[key] !== undefined) out.push({ key, source: 'config' });
    else if (stored[key] != null) out.push({ key, source: 'db' });
  }
  return out;
}

/** Cache of resolved values. Invalidated on every write — settings are
 *  read in hot loops (dispatcher, reaper), we do not want a SQLite
 *  query per tick. */
let cache: Map<string, ResolvedSetting> | null = null;

export function invalidateSettingsCache(): void {
  cache = null;
}

function parse(type: SettingType, raw: string): boolean | number | string | null {
  switch (type) {
    case 'bool':
      // Accepts both historical conventions ('1'/'0') and booleans
      // written in full words from the UI.
      if (['1', 'true', 'on', 'yes'].includes(raw.toLowerCase())) return true;
      if (['0', 'false', 'off', 'no'].includes(raw.toLowerCase())) return false;
      return null;
    case 'int': {
      const n = Number(raw);
      return Number.isFinite(n) ? Math.trunc(n) : null;
    }
    case 'float': {
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    }
    case 'string':
      return raw;
  }
}

/** `settings` section of the config file. An unreadable config must not
 *  prevent the registry from answering: we fall back to database + env. */
function configSettings(): Record<string, string | number | boolean> {
  try {
    return config().settings;
  } catch {
    return {};
  }
}

function buildCache(): Map<string, ResolvedSetting> {
  const stored = dbApi.getAllSettings();
  const memoryDefaults = memoryPresetSettings(resourceMemoryInfo().autoClassGb);
  const out = new Map<string, ResolvedSetting>();
  for (const registered of SETTINGS) {
    const def = { ...registered, default: memoryDefaults[registered.key] ?? registered.default };
    const dbValue = stored[def.key] ?? null;
    const envRaw = process.env[def.key];
    let value: ResolvedSetting['value'] = def.default;
    let source: SettingSource = 'default';

    if (dbValue !== null && !def.hidden) {
      const parsed = parse(def.type, dbValue);
      if (parsed !== null) { value = parsed; source = 'db'; }
    }
    // `timon.config.json` overrides the database: it is the PORTABLE source,
    // the one an export takes along, whereas the `settings` table is local.
    const fromConfig = configSettings()[def.key];
    if (fromConfig !== undefined) {
      const parsed = parse(def.type, String(fromConfig));
      if (parsed !== null) { value = parsed; source = 'config'; }
    }
    // The env overrides everything else: a punctual override always wins.
    // An empty env is unset for every setting unless `allowEmpty` opts in
    // (TIMON_DENIED_BACKENDS needs '' to lift its non-empty default).
    if (envRaw !== undefined && (envRaw !== '' || def.allowEmpty)) {
      const parsed = parse(def.type, envRaw);
      if (parsed !== null) { value = parsed; source = 'env'; }
    }
    out.set(def.key, { def, value, source, dbValue });
  }
  return out;
}

function resolveAllCached(): Map<string, ResolvedSetting> {
  if (!cache) cache = buildCache();
  return cache;
}

/** Resolved value + provenance. Used by the API so the UI can
 *  flag "forced by the environment". */
export function resolve(key: string): ResolvedSetting | undefined {
  return resolveAllCached().get(key);
}

export function resolveAll(): ResolvedSetting[] {
  return [...resolveAllCached().values()];
}

/* ── Typed accessors — this is what the rest of the code uses ──────────── */

export function settingBool(key: string): boolean {
  return resolveAllCached().get(key)?.value as boolean;
}

export function settingInt(key: string): number {
  return resolveAllCached().get(key)?.value as number;
}

export function settingNum(key: string): number {
  return resolveAllCached().get(key)?.value as number;
}

export function settingStr(key: string): string {
  return resolveAllCached().get(key)?.value as string;
}

/** Readable refusal when a numeric value falls outside the declared bounds. */
function outOfRange(def: SettingDef, value: boolean | number | string): string | null {
  if (typeof value !== 'number') return null;
  const below = def.min !== undefined && value < def.min;
  const above = def.max !== undefined && value > def.max;
  if (!below && !above) return null;
  const range = def.min !== undefined && def.max !== undefined
    ? `between ${def.min} and ${def.max}`
    : def.min !== undefined ? `at least ${def.min}` : `at most ${def.max}`;
  return `${def.label} (${def.key}) must be ${range}, got ${value}`;
}

/** Writes a setting. `null` restores the default (deletes the row).
 *  Returns a readable error if the key is unknown or the value is invalid. */
export function setSetting(key: string, raw: string | null): { ok: true } | { ok: false; error: string } {
  const def = BY_KEY.get(key);
  if (!def) return { ok: false, error: `unknown setting: ${key}` };
  if (def.hidden) return { ok: false, error: `${key} is set through the environment or timon.config.json only` };
  if (raw === null) {
    dbApi.deleteSetting(key);
    invalidateSettingsCache();
    return { ok: true };
  }
  const parsed = parse(def.type, raw);
  if (parsed === null) {
    return { ok: false, error: `invalid value for ${key} (type ${def.type}): ${raw}` };
  }
  const range = outOfRange(def, parsed);
  if (range) return { ok: false, error: range };
  if (def.choices && raw !== '' && !def.choices.includes(raw)) {
    return { ok: false, error: `${def.label} (${def.key}) must be one of: ${def.choices.join(', ')}` };
  }
  if (def.absolutePath && raw.trim() !== '' && !isAbsolute(raw.trim())) {
    return { ok: false, error: `${def.label} (${def.key}) must be a full path` };
  }
  dbApi.setSetting(key, raw);
  invalidateSettingsCache();
  return { ok: true };
}

export function settingGroups(): string[] {
  return [...new Set(SETTINGS.filter((s) => !s.hidden).map((s) => s.group))];
}

// P22: the retry jitter and the key-file ACL check read their switch here, at
// call time, so a value changed in the settings applies without a restart.
setRetryJitterGate(() => settingBool('TIMON_RETRY_JITTER'));
setKeyAclCheckGate(() => settingBool('TIMON_SECRET_KEY_ACL_CHECK'));
