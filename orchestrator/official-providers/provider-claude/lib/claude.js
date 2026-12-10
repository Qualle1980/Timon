import { randomUUID } from 'node:crypto';
import { claudeThinking } from './thinking.js';
import { CLAUDE_TOKEN_ENV, claudeAccountEnv } from './token.js';
import { adoptSession, folderAt, needsOwnConfigDir } from './profile-config.js';
import { claudeLoginDriver } from './login.js';
import { claudeTokenDriver } from './setup-token.js';
import { claudeAccountKeychainService, settleAccountKeychain } from './account-keychain.js';
import { manifestBackend } from './manifest.js';

/**
 * A `readOnlyTools` launch offers NO built-in tool: no command, no write, no fetch, and no file read
 * either — a reader could copy a secret off the disk into what the mission writes (TODO #471). Only
 * the servers of `--mcp-config` stay: `--strict-mcp-config` drops the user's, the project's and the
 * account's own. `--tools=` keeps the empty value in one argument, which a Windows `.cmd` shim
 * would drop if it were a separate `""`.
 */
export const NO_TOOLS_ARGS = Object.freeze(['--tools=', '--strict-mcp-config']);
/** `BuildSpawnOpts.onlyMissionMcp`: no server but those of `--mcp-config` (Codex p13s4codex2 Nr. 1). */
const STRICT_MCP_ARG = '--strict-mcp-config';
/**
 * `BuildSpawnOpts.leanLaunch` (a General): the mission's prompt replaces Claude Code's
 * (`--system-prompt-file`), only the read-only file tools (`--tools=Read,Glob,Grep`: the General
 * reads the project, never writes, runs or fetches itself), no user/project/local settings
 * (`--setting-sources=`: hooks, plugins, permissions), no skills or commands
 * (`--disable-slash-commands`); the environment keeps every CLAUDE.md and the auto memory out.
 * `--system-prompt-snapshot off`: a resumed session otherwise keeps the system prompt recorded on
 * its first request (Claude Code's full one, for a session begun before the lean launch) until it
 * is compacted; off, the file of THIS launch is sent (the same bytes on every request: the prompt
 * cache still hits). Flags and variables as documented for Claude Code 2.1.332 (`claude --help`,
 * cli-reference, env-vars).
 */
export const LEAN_TOOLS_ARG = '--tools=Read,Glob,Grep';
export const LEAN_ARGS = Object.freeze([LEAN_TOOLS_ARG, '--setting-sources=', '--disable-slash-commands', '--system-prompt-snapshot', 'off']);
/**
 * Credential files the lean read tools never open: the names the host tools block
 * (src/host-tools/classify.ts CREDENTIAL_NAMES/DIRS/EXTS). Claude Code applies Read rules
 * to Glob and Grep too (best effort).
 */
const CREDENTIAL_FILE_NAMES = ['.env', '.env.*', '.npmrc', '.netrc', '_netrc', '.git-credentials', '.pypirc', '.pgpass', '.htpasswd',
 'credentials', 'credentials.json', 'secrets.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
 '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore',
 // Agent CLIs' own sign-ins: Claude's <configDir>/.credentials.json (account-keychain.js), Codex' auth.json.
 '.credentials.json', 'auth.json'];
const CREDENTIAL_DIR_NAMES = ['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker', '.claude', '.codex'];
export const LEAN_DENIED_READS = Object.freeze([
 ...CREDENTIAL_FILE_NAMES.map((name) => `Read(**/${name})`),
 ...CREDENTIAL_DIR_NAMES.map((dir) => `Read(**/${dir}/**)`),
]);
/**
 * `BuildSpawnOpts.generalTools` (the person's conversation with the General): what forces the CLI's
 * tool search for every MCP tool. A settings source of its own, because `--settings` wins over the
 * project settings of the General's folder, which a launch variable does not (measured on Claude Code
 * 2.1.339: `ENABLE_TOOL_SEARCH=true` in the environment read `auto:5` from `.claude/settings.json`).
 */
export const GENERAL_TOOL_SEARCH_SETTINGS = Object.freeze({ env: Object.freeze({ ENABLE_TOOL_SEARCH: 'true' }) });
export const LEAN_ENV = Object.freeze({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });

/**
 * The agent's extra folders (`opts.extraDirs`, checked by the daemon) as Claude reads them:
 * `--add-dir` for each, so its tools reach the folder without a card, and for a `read` one an
 * `Edit` rule refused on it (Claude's `Edit` rules cover every tool that edits a file), so
 * `acceptEdits` does not let the CLI write there. The fence is what really keeps a `read`
 * folder read-only, a shell command included. With no fence at all (Windows), a `read` folder
 * gets no `--add-dir`: an edit there stays a question for the permission classifier. A path
 * the comma- or space-separated `--disallowedTools` cannot carry gets no rule, only the fence.
 */
export function extraDirArgs(extraDirs, platform = process.platform) {
    const args = [];
    const denied = [];
    for (const dir of extraDirs ?? []) {
        if (dir.mode === 'read' && platform === 'win32')
            continue;
        args.push('--add-dir', dir.path);
        if (dir.mode === 'read' && dir.path.startsWith('/') && !/[\s,()]/.test(dir.path))
            denied.push(`Edit(/${dir.path.replace(/\/+$/, '')}/**)`);
    }
    return { args, denied };
}

/** What the core reads about this provider (C1, C2); why its values are what they are: `profile.js`. */
const CLAUDE = manifestBackend('claude');

/** The persistent Claude stream-json protocol, entirely against ctx.provider. */
/** `options.platform` and `options.log`: what tests inject; the plugin passes its own log. */
export function createClaudeProvider(services, token, usage, options = {}) {
 const platform = options.platform ?? process.platform;
 const log = options.log;
 const runtime = services.runtime;
 const { streamJsonUser, partialTextDelta } = runtime.streamJson;
 const { extractInitSessionId, providerRetryEvent } = runtime.events;
 const { streamJsonSpans } = runtime.spans;
 const { getClaudeUsage, getClaudeAccountUsage, rememberAccountKeychain, claudeAuthStatus } = usage;
 const { claudeSpawnEnv, readClaudeToken } = token;
const CONTROL_TIMEOUT_MS = 10_000;
const pendingControl = new Map();
function settleControl(requestId, ok) {
    const p = pendingControl.get(requestId);
    if (!p)
        return false;
    pendingControl.delete(requestId);
    p.settle(ok);
    return true;
}

async function buildArgs(opts, thinkingArgs) {
 const cfg = opts.cfg;
 const scratch = await services.scratch.mission(opts);
 scratch.writeFile('system-prompt.md', opts.systemPrompt);
 const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
   opts.leanLaunch ? '--system-prompt-file' : '--append-system-prompt-file', scratch.resolve('system-prompt.md'),
   '--verbose', '--include-partial-messages'];
 if (cfg.model) args.push('--model', cfg.model);
 args.push(...thinkingArgs);
 if (cfg.permission_mode) args.push('--permission-mode', cfg.permission_mode);
 // Bound in every mode, bypassPermissions included: Claude Code forces `default` when the
 // environment asks it to (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB), and a question with no prompt tool
 // is refused without a card for the person.
 const prompts = opts.timonMcp !== false;
 const plan = await services.mcp(opts, { permissionPrompt: prompts });
 args.push('--allowedTools', [...new Set([...(cfg.allowed_tools ?? []), ...plan.preApprovedTools])].join(','));
 // MCP children inherit the mission token. It must never enter argv; user secrets live in a private file.
 const roles = ['user', 'forms', 'timon', 'grepai', 'browser', 'computer'];
 const servers = [...plan.servers].sort((a, b) => roles.indexOf(a.role) - roles.indexOf(b.role)).map((server) => {
   if (server.role === 'user' || server.type !== 'stdio') return server;
   const env = { ...server.env };
   delete env.TIMON_API_TOKEN;
   delete env.TIMON_MISSION_ID;
   delete env.TIMON_AGENT;
   return { ...server, env };
 });
 const config = JSON.parse(runtime.mcp.serializeMcpJson(servers) ?? '{"mcpServers":{}}');
 if (config.mcpServers.grepai?.env && !Object.keys(config.mcpServers.grepai.env).length) delete config.mcpServers.grepai.env;
 const mcpJson = JSON.stringify(config);
 // An external server may carry sealed credentials. They are materialised only by the daemon's scratch writer.
 if (servers.some((s) => s.role === 'user')) {
   scratch.writeFile('mcp-config.json', mcpJson);
   args.push('--mcp-config', scratch.resolve('mcp-config.json'));
 } else args.push('--mcp-config', mcpJson);
 if (plan.permissionTool) args.push('--permission-prompt-tool', plan.permissionTool);
 // ListAgents and SendMessage reach every Claude Code session of the machine, whatever the account
 // folder: an agent would see and write into sessions that are not Timon's, past its teams and permissions.
 // RemoteTrigger (cloud agents) and PushNotification (the account's phones) leave Timon the same way:
 // Timon has its own missions, routines and notifications. advisor stays off for everyone (it forwards
 // a transcript into the parent). The sub-agent tool stays off for workers and lean/read-only launches;
 // the General's own conversation (opts.generalTools, same gate as --tools=) may use it so research and
 // checks run in a sub-agent's context. Claude Code still registers that tool as `Task` (`Agent` is its
 // newer name): denying either name removes it (CLI 2.1.341, measured 2026-12-10), so both go.
 const allowNativeAgent = Boolean(
   opts.generalTools?.includes('Agent') && !opts.readOnlyTools && !opts.leanLaunch,
 );
 const disallowed = new Set([
   ...(cfg.disallowed_tools ?? []),
   'AskUserQuestion', 'Task', 'Agent', 'advisor',
   'ListAgents', 'SendMessage', 'RemoteTrigger', 'PushNotification',
   ...extraDirArgs(opts.extraDirs, platform).denied,
 ]);
 if (allowNativeAgent) {
   disallowed.delete('Agent');
   disallowed.delete('Task');
 }
 for (const name of plan.excludedServers ?? []) {
   const slug = name.replace(/[.\s]+/g, '_').replace(/[^A-Za-z0-9_-]/g, '');
   disallowed.add(`mcp__${slug}__*`);
 }
 // A mission that must run no shell and read or write no file: the built-in set is emptied, so a tool
 // a later CLI adds (or `PowerShell` on Windows) stays off too. MCP tools are not built-ins and stay.
 if (opts.readOnlyTools) args.push(...NO_TOOLS_ARGS);
 // Only the servers of `--mcp-config` (a General mission): the user's, the project's and the
 // account's own stay out, which an exclusion list of the servers Timon knows cannot promise.
 else if (opts.onlyMissionMcp) args.push(STRICT_MCP_ARG);
 // A `readOnlyTools` launch keeps its empty built-in set: the lean read tools are not added to it.
 // The account owner's own Claude Code settings (hooks, env, permissions, their CLAUDE.md) stay out
 // of a mission: Timon gives it its own instructions, tools and permission cards. A lean launch drops
 // every source instead.
 if (!opts.leanLaunch) args.push('--setting-sources=project,local');
 // The General's own conversation: a fixed set of built-in tools (Claude Code's whole set and its
 // skills listing cost about 27k tokens on every request) and tool search for every MCP tool.
 if (opts.generalTools?.length && !opts.readOnlyTools && !opts.leanLaunch) {
   args.push(`--tools=${opts.generalTools.join(',')}`);
   scratch.writeFile('general-settings.json', JSON.stringify(GENERAL_TOOL_SEARCH_SETTINGS));
   args.push('--settings', scratch.resolve('general-settings.json'));
 }
 if (opts.leanLaunch) args.push(...LEAN_ARGS.filter((arg) => !(opts.readOnlyTools && (arg === LEAN_TOOLS_ARG || NO_TOOLS_ARGS.includes(arg)))));
 if (opts.leanLaunch && !opts.readOnlyTools) for (const rule of LEAN_DENIED_READS) disallowed.add(rule);
 args.push('--disallowedTools', [...disallowed].join(','));
 return args;
}
function withThinkingEnv(env, thinking) {
    return Object.keys(thinking).length ? { ...(env ?? {}), ...thinking } : env;
}
const legacy = {
    id: 'claude',

    localEnv: { names: [], prefixes: ['ANTHROPIC_'] },
    defaultCmd: 'claude',
    persistentProcess: true,
    finishMissionOnExit: true,



    sessionResumable: true,


    sessionStore: 'global',


    permissionModel: 'mcp-bridge',


    rateLimitReporting: 'structured',

    thinkingControls: ['levels', 'budget', 'toggle'],


    hostedConnectors: true,

    // `options.force`: a person's ↻ (`UsageProbeOptions`), which skips the 60 s cache and a cached failure.
    async accountUsage(profile, options) {
        const force = options?.force === true;
        const account = services.account.of(profile);
        if (account) {
            // The base profile on an account is the host's sign-in kept by Timon: its long-lived
            // token, when one is kept, runs its missions (`buildSpawn`), so it measures it too.
            const hostKept = !profile.id.includes('@');
            return getClaudeAccountUsage(account.configDir, { force, platform, ...(hostKept ? { fallbackToken: readClaudeToken } : {}) });
        }
        if (Object.keys(profile.env).length > 0)
            return null;
        return getClaudeUsage({ force });
    },
    async buildSpawn(opts, profile) {
        const thinking = claudeThinking(opts.cfg.reasoningEffort, await services.modelReasoning(profile, opts.cfg.model));
        const args = await buildArgs(opts, thinking.args);
        if (opts.resumeSession)
            args.push('--resume', opts.resumeSession);
        if (opts.memoryDir)
            args.push('--add-dir', opts.memoryDir);
        args.push(...extraDirArgs(opts.extraDirs, platform).args);
        const account = services.account.of(profile);
        // macOS keeps an account's sign-in in the keychain, which the fence lets the CLI read but
        // not update: for a fenced launch it moves into the account's folder first (`account-keychain.js`).
        if (account && platform === 'darwin') {
            const entry = services.account.osCredential(profile, claudeAccountKeychainService(account.configDir), opts.missionId);
            const outcome = entry ? await settleAccountKeychain({ entry, configDir: account.configDir, runtime }) : 'none';
            // Outside the fence the CLI keeps the keychain up to date itself: nothing to say.
            if (outcome !== 'none' && outcome !== 'moved' && outcome !== 'unfenced') {
                log?.warn(`[provider-claude] the sign-in of account ${account.id} stays in the macOS keychain (${outcome}): a fenced mission may fail to renew it`);
            }
            // The gauge reads the account's folder and cannot ask the keychain outside a launch: an
            // entry left there (no fence on this Mac) would keep it on "still in the keychain" for good.
            if (entry && outcome !== 'none' && outcome !== 'moved') rememberAccountKeychain(account.configDir, await entry.read());
        }
        let env = account ? claudeAccountEnv(account.configDir) : claudeSpawnEnv(profile.env);
        // The base profile on an account is the host's own sign-in, kept by Timon in a folder of its
        // own: a long-lived token, when one is kept, still runs it, and a session the CLI kept in
        // `~/.claude` before the switch is brought along for `--resume`.
        if (account && !profile.id.includes('@')) {
            const value = readClaudeToken();
            if (value) env = { ...env, [CLAUDE_TOKEN_ENV]: value };
            if (opts.resumeSession) adoptSession({ dir: folderAt(account.configDir), cwd: opts.cfg.cwd, sessionId: opts.resumeSession });
        }
        // Never `~/.claude` for another profile than `claude`: the user's subscription sign-in is there.
        if (!account && needsOwnConfigDir(profile)) {
            const dir = services.scratch.profile(profile);
            if (opts.resumeSession) adoptSession({ dir, cwd: opts.cfg.cwd, sessionId: opts.resumeSession });
            env = { ...(env ?? {}), CLAUDE_CONFIG_DIR: dir.path };
        }
        return {
            cmd: profile.cmd,
            args,
            cwd: opts.cfg.cwd,
            env: withThinkingEnv(opts.leanLaunch ? { ...(env ?? {}), ...LEAN_ENV } : env, thinking.env),
            initialStdin: streamJsonUser(opts.message, opts.images),
        };
    },
    writeUserInput(proc, text, images) {
        proc.stdin.write(streamJsonUser(text, images));
    },
    parseLine(line) {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {

            return [];
        }



        if (parsed === null || typeof parsed !== 'object')
            return [];
        const obj = parsed;
        const type = typeof obj.type === 'string' ? obj.type : 'unknown';




        if (type === 'control_response') {
            const resp = obj.response;
            const rid = typeof resp?.request_id === 'string'
                ? resp.request_id
                : typeof obj.request_id === 'string' ? obj.request_id : null;
            if (rid && settleControl(rid, resp?.subtype === 'success'))
                return [];
        }





        if (type === 'stream_event')
            return partialTextDelta(obj);
        // The CLI retries a failed API request itself and says so on each
        // attempt. Read as a `provider_retry`, the turn goes on in the chat
        // instead of looking stalled, and the daemon counts what was spent.
        if (type === 'system' && obj.subtype === 'api_retry') {
            const status = typeof obj.error_status === 'number' ? obj.error_status : null;
            const words = typeof obj.error === 'string' && obj.error ? obj.error : null;
            return [providerRetryEvent({
                attempt: typeof obj.attempt === 'number' ? obj.attempt : null,
                max: typeof obj.max_retries === 'number' ? obj.max_retries : null,
                delayMs: typeof obj.retry_delay_ms === 'number' ? obj.retry_delay_ms : null,
                status,
                cause: [status !== null ? `HTTP ${status}` : null, words].filter(Boolean).join(' ') || 'API request failed',
            })];
        }
        // `usage` counts the turn, `total_cost_usd` the process since it started.
        if (type === 'result')
            return [{ type, payload: { ...obj, usage_counters: { cost: 'process', tokens: 'turn' } } }];
        return [{ type, payload: parsed }];
    },
    spans: streamJsonSpans,
    extractSessionId: extractInitSessionId,






    isSessionNotFoundError(stderr) {
        return stderr.includes('No conversation found with session ID');
    },

    async setModel(proc, model) {
        if (!proc.stdin || proc.stdin.destroyed || !proc.stdin.writable)
            return false;
        const requestId = randomUUID();
        const frame = JSON.stringify({
            type: 'control_request',
            request_id: requestId,
            request: { subtype: 'set_model', model },
        }) + '\n';
        return new Promise((resolve) => {
            let done = false;
            const finish = (ok) => {
                if (done)
                    return;
                done = true;
                clearTimeout(timer);
                resolve(ok);
            };
            const timer = setTimeout(() => {
                pendingControl.delete(requestId);
                finish(false);
            }, CONTROL_TIMEOUT_MS);


            timer.unref?.();
            pendingControl.set(requestId, { settle: finish });
            try {
                proc.stdin.write(frame, (err) => {
                    if (!err)
                        return;
                    pendingControl.delete(requestId);
                    finish(false);
                });
            }
            catch {
                pendingControl.delete(requestId);
                finish(false);
            }
        });
    },
};

 return {
  id: 'claude', transport: { kind: 'stdio-persistent' },
  launch: legacy.buildSpawn,
  codec: { kind: 'lines', parseLine: legacy.parseLine, extractSessionId: legacy.extractSessionId, writeUserInput: legacy.writeUserInput },
  // `/compact` as a stream-json user message compacts the live session in place
  // (verified on Claude Code 2.1.310, 28/10/2026): `system/status` compacting,
  // `system/compact_boundary`, then a `result` with an empty text.
  session: { store: 'global', resumable: true, notFound: legacy.isSessionNotFoundError, setModel: legacy.setModel, compact: { command: '/compact' } },
  // Inside Timon's mission fence, Claude Code's own sandbox (bwrap, Seatbelt) cannot start: a
  // `sandbox.enabled` from the user's or the project's settings is overridden for a fenced launch,
  // and the fence confines the tools instead. Command-line settings rank above both.
  permission: { model: 'mcp-bridge', nestedSandbox: { offArgs: ['--settings', '{"sandbox":{"enabled":false}}'] } },
  limits: { reporting: 'structured' }, mcp: { timon: true },
  reasoning: { controls: ['levels', 'budget', 'toggle'] }, usage: { probe: legacy.accountUsage },
  // The binary and the sign-in folder: the manifest's entry, the one place they are written (`manifest.js`).
  declares: { binary: CLAUDE.binary,
    credentialDirs: CLAUDE.credentialDirs, hostedConnectors: true, spans: 'stream-json', localEnv: legacy.localEnv,
    accounts: { login: claudeLoginDriver, host: { token: claudeTokenDriver(token, usage) } }, protocols: ['anthropic'], oneShot: { model: 'sonnet' },
    // Async: on macOS the sign-in lives in the keychain.
    authStatus: claudeAuthStatus },
 };
}
