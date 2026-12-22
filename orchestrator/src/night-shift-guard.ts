/**
 * The limits of the night conversation that code holds, in two places:
 *
 *  - its mission token reads and writes nothing (closed list, like the General's). That refuses the
 *    start of any work, mail, uploads, merges, calendar changes and Kaggle jobs through Timon, for
 *    the conversation and for every helper it starts, which carry the same token. It is also why the
 *    night needs no opening in the evening's start lock: nothing it could start gets through.
 *  - its CLI is launched without foreign MCP servers, account connectors and the project browser
 *    (`agent.ts`), and with the tools and commands below denied.
 *
 * The command rules match the text of a command. They stop the usual spellings, not a determined
 * rewording; the task text says the same limits again.
 */
import type { Request, Response } from 'express';
import { apiError } from './api-error.js';
import { auditRequest } from './users/audit-actor.js';
import { nightModeOfMission, type NightMode } from './night-shift-store.js';
import { settingStr } from './settings.js';

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

const GIT_SUBCOMMANDS = ['push', 'merge', 'send-pack'];

/**
 * Commands that publish, merge or release, as Claude Code rule patterns (`*` may stand anywhere).
 * `git -* …` catches options before the subcommand (`git -C <folder> …`) and leaves plain
 * `git commit`, `log` and `status` alone. Price: with such options a commit whose message holds
 * one of these words on its own is refused too.
 */
export const NIGHT_DENIED_PATTERNS: ReadonlyArray<string> = [
  ...GIT_SUBCOMMANDS.flatMap((sub) => [`git ${sub}*`, `git -* ${sub}`, `git -* ${sub} *`]),
  'gh *', 'npm publish*', 'kaggle *', 'shutdown*',
];

/** A report night only looks. */
const REPORT_DENIED_TOOLS: ReadonlyArray<string> = ['Bash', 'PowerShell', 'Write', 'Edit', 'NotebookEdit', 'Agent'];

export function nightDeniedTools(mode: NightMode): string[] {
  const commands = NIGHT_DENIED_PATTERNS.flatMap((p) => [`Bash(${p})`, `PowerShell(${p})`]);
  return mode === 'report' ? [...commands, ...REPORT_DENIED_TOOLS] : commands;
}

/** Whether the night conversation's token may send `method path`. */
export function nightRouteAllowed(mode: NightMode, method: string, path: string): boolean {
  if (READ_METHODS.has(method)) return true;
  // The narrator's voice uses the person's Gemini key, which may cost: only when its setting says so.
  return mode === 'on' && method === 'POST' && path === '/api/gemini-live/speech-files'
    && settingStr('TIMON_NIGHT_SHIFT_SPEECH').trim().toLowerCase() === 'on';
}

/** True when the response has been sent: the night conversation asked for something outside its list. */
export function rejectNightRoute(req: Request, res: Response): boolean {
  const auth = req.auth;
  if (!auth || auth.kind !== 'api-token' || !auth.missionId) return false;
  const mode = nightModeOfMission(auth.missionId);
  if (!mode || nightRouteAllowed(mode, req.method, req.path)) return false;
  auditRequest(req, 'authz.denied', 'night_shift_limit');
  res.status(403).json(apiError('night_shift_limit', `the night conversation may not call ${req.method} ${req.path}`));
  return true;
}
