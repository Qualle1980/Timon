/**
 * Probe of the ChatGPT quota the Codex CLI uses, through the official local
 * `codex app-server` (JSON-RPC, one message per line on stdio). No model request,
 * no HTTP call, no credential-file read and no token sent anywhere.
 *
 * Protocol (same as `tools/codex_limits.py`): `initialize` → `initialized` →
 * `account/rateLimits/read`. The process is the daemon's (`binary.converse`:
 * declared program, system whitelist, deadline, stopped with its tree).
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const PACKAGE_VERSION = String(require('../package.json').version || '0.1.0');

/** One app-server start answers for one minute; the chat polls more often. */
const CACHE_TTL_MS = 60_000;
/** Past this, the probe kills the process and reports unknown. */
const PROBE_TIMEOUT_MS = 30_000;
/** The probe queue waits at most this long past a probe's deadline. */
const QUEUE_GRACE_MS = 2_000;
/** How long a "not signed in" answer is reused: longer than the widget's 6 s re-poll. */
const NOT_SIGNED_IN_TTL_MS = 15_000;
/** Probes at once; the broker allows four conversations in total. */
const PROBE_CONCURRENCY = 2;

/**
 * `probe`, or a rejection once `ms` have passed since this call: the caller
 * never waits on a probe whose process does not end.
 *
 * @template T
 * @param {Promise<T>} probe
 * @param {number} ms
 * @returns {Promise<T>}
 */
export function capProbe(probe, ms) {
    let timer;
    const cap = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Codex usage unavailable')), ms);
        timer.unref?.();
    });
    return Promise.race([probe, cap]).finally(() => clearTimeout(timer));
}

/** @param {{ timeoutMs?: number }} opts */
function probeTimeoutMs(opts) {
    return Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : PROBE_TIMEOUT_MS;
}
/** Short windows (≤ 6 h) map to `five_hour`; the weekly one is `seven_day`. */
const FIVE_HOUR_MAX_MINS = 360;
/** Canonical short window the app-server usually reports. */
const FIVE_HOUR_MINS = 300;
const WEEKLY_MINS = 10080;

const CLIENT_INFO = Object.freeze({
    name: 'timon',
    title: 'TIMON',
    version: PACKAGE_VERSION,
});

/** Keys that would move the CLI onto API billing; ChatGPT login only. */
const STRIP_ENV = Object.freeze(['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENROUTER_API_KEY']);

function asRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function finite(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Home directory the CLI should use for this probe (host or account). Same rule as mission auth. */
export function codexProbeHome(configDir) {
    if (configDir)
        return resolve(configDir);
    return resolve(process.env.CODEX_AUTH_DIR || join(homedir(), '.codex'));
}

/** Environment for the app-server: ChatGPT login under `CODEX_HOME`, no API keys. */
export function codexProbeEnv(configDir, base = {}) {
    const env = { ...base, CODEX_HOME: codexProbeHome(configDir) };
    for (const key of STRIP_ENV)
        env[key] = '';
    return env;
}

function normalizeWindow(raw) {
    if (!raw)
        return null;
    const utilization = finite(raw.usedPercent);
    const resetsAt = finite(raw.resetsAt);
    if (utilization === null || utilization < 0 || utilization > 100 || resetsAt === null)
        return null;
    return { utilization, resets_at: new Date(resetsAt * 1000).toISOString() };
}

/**
 * Windows keyed by `windowDurationMins`; the `codex` bucket wins over the legacy
 * single view (same rule as `codex_limits.py`).
 *
 * @param {unknown} result `account/rateLimits/read` result
 */
export function windowsByDuration(result) {
    const root = asRecord(result);
    if (!root)
        return new Map();
    const byLimit = asRecord(root.rateLimitsByLimitId);
    const snaps = [asRecord(byLimit?.codex), asRecord(root.rateLimits)];
    /** @type {Map<number, Record<string, unknown>>} */
    const found = new Map();
    for (const snap of snaps) {
        for (const key of ['primary', 'secondary']) {
            const w = asRecord(snap?.[key]);
            const mins = finite(w?.windowDurationMins);
            if (!w || mins === null || !Number.isInteger(mins))
                continue;
            // The first complete entry per duration wins; an incomplete one only
            // holds the slot until a complete one of the same duration arrives.
            const held = found.get(mins);
            if (held === undefined || (normalizeWindow(held) === null && normalizeWindow(w) !== null))
                found.set(mins, w);
        }
    }
    return found;
}

/**
 * `account/rateLimits/read` result → `AccountUsage`. A window the server did not
 * state is `null`; never invent a zero.
 *
 * @param {unknown} result
 */
export function normalizeCodexUsage(result) {
    const found = windowsByDuration(result);
    /** @type {Record<string, { utilization: number; resets_at: string } | null>} */
    const windows = {};
    for (const [mins, raw] of found) {
        const key = mins <= FIVE_HOUR_MAX_MINS ? 'five_hour' : 'seven_day';
        const normalized = normalizeWindow(raw);
        const isCanonical = mins === FIVE_HOUR_MINS || mins === WEEKLY_MINS;
        const current = windows[key];
        // Prefer a complete window over an incomplete one. Canonical durations
        // still win when they are complete; an incomplete 300 must not erase a
        // valid 360 (or the reverse order).
        if (current === undefined) {
            windows[key] = normalized;
        }
        else if (normalized !== null && (isCanonical || current === null)) {
            windows[key] = normalized;
        }
    }
    return { windows, extra: null };
}

function lineMessage(raw) {
    try {
        return asRecord(JSON.parse(raw));
    }
    catch {
        return null;
    }
}

/**
 * App-server refused rate limits because there is no ChatGPT session. Only
 * phrases that name a missing sign-in count; an outage whose text merely
 * contains "auth" or "session" stays a plain unavailable reading.
 */
export function isRateLimitsAuthError(message) {
    return /authentication required|not (signed|logged) in|(sign|log).?in required|unauthenticated|unauthorized|no (active )?(chatgpt )?(session|account)/i.test(message);
}

/**
 * Drive one app-server conversation to `account/rateLimits/read`.
 *
 * @param {{
 *   write(data: string | Uint8Array): void;
 *   onData(listener: (chunk: Uint8Array) => void): () => void;
 *   stop(): Promise<void>;
 *   exited: Promise<unknown>;
 * }} conversation
 * @returns {Promise<unknown>}
 */
export async function readRateLimitsFromConversation(conversation) {
    return new Promise((resolvePromise, reject) => {
        let settled = false;
        let buffer = '';
        /** `init` until the initialize reply arrives; then `read`. */
        let phase = 'init';
        const finish = (err, result) => {
            if (settled)
                return;
            settled = true;
            off();
            void conversation.stop().finally(() => {
                if (err)
                    reject(err);
                else
                    resolvePromise(result);
            });
        };
        const send = (message) => {
            conversation.write(`${JSON.stringify(message)}\n`);
        };
        const off = conversation.onData((chunk) => {
            buffer += Buffer.from(chunk).toString('utf8');
            let nl;
            while ((nl = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, nl).replace(/\r$/, '');
                buffer = buffer.slice(nl + 1);
                if (!line.trim())
                    continue;
                const msg = lineMessage(line);
                if (!msg)
                    continue;
                if (phase === 'init' && msg.id === 1) {
                    if (msg.error || !asRecord(msg.result))
                        return finish(new Error('Codex usage unavailable'));
                    phase = 'read';
                    send({ method: 'initialized' });
                    send({
                        method: 'account/rateLimits/read',
                        id: 2,
                        params: { excludeResetCreditDetails: true },
                    });
                    continue;
                }
                if (phase === 'read' && msg.id === 2) {
                    if (msg.error) {
                        const errObj = asRecord(msg.error);
                        const message = typeof errObj?.message === 'string' ? errObj.message : '';
                        if (isRateLimitsAuthError(message)) {
                            // Missions need the sign-in as a file, so the hint names the file-store login too.
                            const err = new Error(`${message ? `${message}. ` : ''}No Codex ChatGPT sign-in found; run \`codex login\` (\`codex -c cli_auth_credentials_store=file login\` if Codex keeps it in the OS keyring) and retry`);
                            err.code = 'not_signed_in';
                            err.name = 'UsageNotSignedInError';
                            return finish(err);
                        }
                        return finish(new Error('Codex usage unavailable'));
                    }
                    const result = msg.result;
                    if (asRecord(result))
                        return finish(null, result);
                    return finish(new Error('Codex usage unavailable'));
                }
            }
        });
        void conversation.exited.then(() => finish(new Error('Codex usage unavailable')));
        send({
            method: 'initialize',
            id: 1,
            params: { clientInfo: { ...CLIENT_INFO } },
        });
    });
}

/**
 * Test seam: spawn an explicit command as the app-server (never the real
 * `codex` when tests pass a stand-in). Production uses `binary.converse`.
 *
 * @param {string} command
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} env
 * @param {number} timeoutMs
 */
export function spawnAppServerConversation(command, args, env, timeoutMs) {
    // POSIX: own process group so a timeout ends launcher and grandchildren together.
    // Windows: unchanged (no detached console window); tree kill stays elsewhere.
    const grouped = process.platform !== 'win32';
    const child = spawn(command, [...args], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: grouped,
    });
    let exited = false;
    const exitedPromise = new Promise((resolveExit) => {
        child.once('exit', (code, signal) => {
            exited = true;
            resolveExit({ code, signal });
        });
        child.once('error', (error) => {
            exited = true;
            resolveExit({ code: null, signal: null, error });
        });
    });
    const listeners = new Set();
    child.stdout?.on('data', (chunk) => {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        for (const listener of [...listeners])
            listener(bytes);
    });
    // Drain stderr so a chatty CLI cannot fill the pipe.
    child.stderr?.on('data', () => { /* discarded */ });
    child.stdin?.on('error', () => { /* reported by exited */ });
    const endTree = (signal) => {
        const pid = child.pid;
        if (grouped && pid !== undefined && pid > 1) {
            try {
                process.kill(-pid, signal);
                return;
            }
            catch { /* already gone, or no group */ }
        }
        try {
            child.kill(signal);
        }
        catch { /* gone */ }
    };
    const deadline = setTimeout(() => {
        void conversation.stop();
    }, timeoutMs);
    deadline.unref();
    const conversation = {
        pid: child.pid ?? null,
        write(data) {
            try {
                child.stdin?.write(data);
            }
            catch { /* reported by exited */ }
        },
        onData(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        exited: exitedPromise,
        async stop() {
            clearTimeout(deadline);
            if (exited)
                return;
            try {
                child.stdin?.end();
            }
            catch { /* already closed */ }
            endTree('SIGTERM');
            // Always wait the grace, then SIGKILL the group — even if the launcher
            // already exited (a grandchild may ignore SIGTERM).
            // Referenced on purpose: an unref'd timer can be the last pending work
            // and let a test end while the probe still awaits stop().
            await new Promise((resolve) => {
                setTimeout(resolve, 1_000);
            });
            endTree('SIGKILL');
            await exitedPromise;
        },
    };
    return conversation;
}

function unavailable(cause) {
    const error = new Error('Codex usage unavailable');
    if (cause)
        error.cause = cause;
    return error;
}

/**
 * The probe, with its caches. Built from `ctx.provider`: the process is the
 * daemon's (`binary.converse`) unless a test passes `codexCommand`.
 *
 * @param {import('@timon-ai/sdk/provider').ProviderServices} services
 */
export function createCodexUsage(services) {
    const { isUsageNotSignedInError } = services.runtime.usage;
    const hostSlot = { cache: null };
    /** One slot per account directory: the first account answered must never
     *  become every account's figure. */
    const accountSlots = new Map();
    /** At most PROBE_CONCURRENCY probes at once: a bulk refresh of many accounts
     *  must not fill the broker's conversation slots (four) or race its slot
     *  check, yet two accounts are measured side by side. */
    let active = 0;
    /** @type {Array<() => void>} */
    const waiting = [];

    /** A slot, and a way to leave the queue before it comes. */
    function acquire() {
        if (active < PROBE_CONCURRENCY) {
            active += 1;
            return { turn: Promise.resolve(), leave() { } };
        }
        /** @type {() => void} */
        let take = () => { };
        const turn = new Promise((resolveTurn) => { take = resolveTurn; waiting.push(take); });
        return {
            turn,
            leave() {
                const at = waiting.indexOf(take);
                if (at !== -1)
                    waiting.splice(at, 1);
            },
        };
    }

    function release() {
        const next = waiting.shift();
        if (next)
            next();
        else
            active -= 1;
    }

    /**
     * @param {string | undefined} configDir
     * @param {{ force?: boolean; timeoutMs?: number; now?: number; codexCommand?: readonly [string, ...string[]] }} opts
     */
    async function load(configDir, opts) {
        // One deadline from the caller's start, queue time included: a caller
        // behind other accounts answers "unavailable" on time and leaves the queue.
        const budget = probeTimeoutMs(opts) + QUEUE_GRACE_MS;
        const deadline = Date.now() + budget;
        const ticket = acquire();
        const work = ticket.turn.then(async () => {
            // The probe gets what is left, so the slot is never held past it either:
            // a child that never emits `exit` (stuck I/O) is cut at the deadline.
            const left = Math.max(1, deadline - Date.now());
            try {
                return await capProbe(loadNow(configDir, { ...opts, timeoutMs: Math.max(1, left - QUEUE_GRACE_MS) }), left);
            }
            finally {
                release();
            }
        });
        try {
            return await capProbe(work, budget);
        }
        catch (error) {
            ticket.leave();
            work.catch(() => { });
            throw error;
        }
    }

    /**
     * @param {string | undefined} configDir
     * @param {{ force?: boolean; timeoutMs?: number; now?: number; codexCommand?: readonly [string, ...string[]] }} opts
     */
    async function loadNow(configDir, opts) {
        const timeoutMs = probeTimeoutMs(opts);
        // Production: whitelist via binary.converse + explicit CODEX_HOME / cleared API keys.
        // Tests: `codexCommand` inherits process.env (FAKE_* knobs, PATH) with the same clears.
        const env = opts.codexCommand
            ? codexProbeEnv(configDir, process.env)
            : codexProbeEnv(configDir);
        let conversation;
        try {
            if (opts.codexCommand) {
                const [command, ...prefix] = opts.codexCommand;
                conversation = spawnAppServerConversation(command, [...prefix, 'app-server'], env, timeoutMs);
            }
            else {
                conversation = await services.binary.converse('codex', ['app-server'], { env, timeoutMs });
            }
        }
        catch (error) {
            throw unavailable(error);
        }
        try {
            const result = await readRateLimitsFromConversation(conversation);
            return normalizeCodexUsage(result);
        }
        catch (error) {
            try {
                await conversation.stop();
            }
            catch { /* best effort */ }
            if (isUsageNotSignedInError(error))
                throw error;
            throw unavailable(error);
        }
    }

    async function getCodexUsage(opts = {}) {
        return cachedProbe(hostSlot, opts.force, () => load(undefined, opts), opts.now);
    }

    /**
     * Usage of a subscription account: its own `CODEX_HOME`, never the host's.
     */
    async function getCodexAccountUsage(configDir, opts = {}) {
        const key = resolve(configDir);
        let slot = accountSlots.get(key);
        if (!slot) {
            slot = { cache: null };
            accountSlots.set(key, slot);
        }
        return cachedProbe(slot, opts.force, () => load(key, opts), opts.now);
    }

    /** Drop every cached probe, so a test or a later sign-in starts fresh. */
    function resetCodexUsageCache() {
        hostSlot.cache = null;
        hostSlot.inflight = null;
        accountSlots.clear();
    }

    /**
     * One request per slot at a time: callers arriving while it is in flight
     * (the codex entry and an entry sharing its pool, polled together) join it.
     * A forced caller joins too — the reading in flight is already a fresh one.
     */
    function cachedProbe(slot, force, loadFn, nowMs) {
        if (slot.inflight)
            return slot.inflight;
        const run = readSlot(slot, force, loadFn, nowMs);
        slot.inflight = run;
        const settle = () => {
            if (slot.inflight === run)
                slot.inflight = null;
        };
        run.then(settle, settle);
        return run;
    }

    function clock(nowMs) {
        if (typeof nowMs === 'function')
            return nowMs();
        if (Number.isFinite(nowMs))
            return nowMs;
        return Date.now();
    }

    async function readSlot(slot, force, loadFn, nowMs) {
        const startedAt = clock(nowMs);
        const cache = slot.cache;
        if (!force && cache && startedAt - cache.at < CACHE_TTL_MS) {
            if ('notSignedIn' in cache)
                throw cache.notSignedIn;
            if ('err' in cache)
                throw new Error(cache.err);
            return cache.data;
        }
        try {
            const loaded = await loadFn();
            const completedAt = clock(nowMs);
            const data = { ...loaded, read_at: new Date(completedAt).toISOString() };
            slot.cache = { at: completedAt, data };
            return data;
        }
        catch (error) {
            const completedAt = clock(nowMs);
            if (isUsageNotSignedInError(error)) {
                // Kept briefly: a slow "not signed in" must still reach the next
                // poll (the bulk list may have answered "still measuring" first).
                // Short, so a fresh sign-in shows soon; the ↻ (force) skips it.
                slot.cache = { at: completedAt - (CACHE_TTL_MS - NOT_SIGNED_IN_TTL_MS), notSignedIn: error };
                throw error;
            }
            const message = error instanceof Error ? error.message : String(error);
            slot.cache = { at: completedAt - (CACHE_TTL_MS - 10_000), err: message };
            throw error instanceof Error ? error : new Error(message);
        }
    }

    return { getCodexUsage, getCodexAccountUsage, resetCodexUsageCache };
}
