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
 * The command rules match the start of a command line only. They stop the plain spelling, not a
 * determined rewording; the task text says the same limits again.
 */
import type { Request, Response } from 'express';
import { apiError } from './api-error.js';
import { auditRequest } from './users/audit-actor.js';
import { nightModeOfMission, type NightMode } from './night-shift-store.js';
import { settingStr } from './settings.js';

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Commands that publish, merge or release. */
export const NIGHT_DENIED_COMMANDS: ReadonlyArray<string> = [
  'git push', 'git merge', 'git send-pack', 'gh ', 'npm publish', 'kaggle ', 'shutdown',
];

/** A report night only looks. */
const REPORT_DENIED_TOOLS: ReadonlyArray<string> = ['Bash', 'PowerShell', 'Write', 'Edit', 'NotebookEdit', 'Agent'];

export function nightDeniedTools(mode: NightMode): string[] {
  const commands = NIGHT_DENIED_COMMANDS.flatMap((c) => [`Bash(${c}*)`, `PowerShell(${c}*)`]);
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
