/**
 * POST /api/gemini-live/speech-files — turns a script into WAV files on disk (01.wav, 02.wav, ...).
 *
 * Auth: the General's own conversation (a mission token of the General) and the local command line
 * (`timon speech`, the daemon token). A person's session, a worker's mission token and an anonymous
 * caller are refused. The route writes only where `resolveSpeechDir` allows it, never overwrites a
 * file unless `replace` is given (and then only the NN.wav of this call), answers with names,
 * seconds and coverage and never with audio. Text, style and key are never logged.
 *
 * A long script does not fit into one call: after `SPEECH_CALL_BUDGET_MS` the answer is `partial`
 * with `next`, and the same call with `start: next` goes on. A caller that hung up stops the run.
 *
 * It spends the owner's Gemini quota: the same switches as read-aloud apply.
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, Response, Router } from 'express';
import { z } from 'zod';
import { apiError } from '../../api-error.js';
import { loadConfig } from '../../agent.js';
import { tokenMission } from '../../delegation-guard.js';
import { isGeneralConversation } from '../../general-conversation.js';
import { mainAgentName } from '../../main-agent.js';
import { settingBool, settingStr } from '../../settings.js';
import { auditRequest } from '../../users/audit-actor.js';
import { isMissionAuth, requireAuth } from '../../users/identity.js';
import {
  GEMINI_LIVE_SECRET, GEMINI_LIVE_SETTING, GEMINI_LIVE_VOICE_SETTING, GEMINI_LIVE_VOICES, STYLE_MAX_CHARS, READ_ALOUD_MAX_CHARS,
  geminiLiveVoice, readGeminiLiveKey, type ReadSampler,
} from './routes.js';
import { resolveSpeechDir } from './speech-dir.js';
import { SPEECH_CALL_BUDGET_MS, SPEECH_MAX_PIECES, speakPieces } from './speech.js';

type Caller = { kind: 'cli' } | { kind: 'general'; missionCwd: string | null };

/** The working folder of a mission: its override, else its agent's folder. */
function missionCwd(mission: { cwd_override?: string | null; agent_name: string }): string | null {
  if (mission.cwd_override) return mission.cwd_override;
  try { return loadConfig(mission.agent_name).cwd ?? null; } catch { return null; }
}

/** Who asks, or null: the daemon token (the command line) or a mission token of the General. */
export function speechCaller(req: Request): Caller | null {
  const auth = req.auth;
  if (!auth) return null;
  if (auth.kind === 'daemon-token') return { kind: 'cli' };
  if (!isMissionAuth(auth)) return null;
  const mission = tokenMission(req);
  if (!mission) return null;
  const general = mainAgentName();
  const isGeneral = isGeneralConversation(mission.id) || (!!general && mission.agent_name.toLowerCase() === general.toLowerCase());
  return isGeneral ? { kind: 'general', missionCwd: missionCwd(mission) } : null;
}

const fileName = (n: number): string => `${String(n).padStart(2, '0')}.wav`;

/** What the target folder already holds of this call's file names, and the first one that is no plain file. */
function existingFiles(dir: string, start: number, count: number): { names: string[]; notFile: string | null } {
  const names: string[] = [];
  let notFile: string | null = null;
  for (let n = start; n <= count; n += 1) {
    try {
      const st = lstatSync(join(dir, fileName(n)));
      names.push(fileName(n));
      if ((!st.isFile() || st.isSymbolicLink()) && !notFile) notFile = fileName(n);
    } catch { /* absent: the usual case */ }
  }
  return { names, notFile };
}

function dropQuietly(path: string): void {
  try { unlinkSync(path); } catch { /* already gone */ }
}

export function registerSpeechFilesRoutes(router: Router, deps: { read: ReadSampler; now: () => number }): void {
  // Built here, not at module level: this module and `routes.ts` import each other.
  const Body = z.strictObject({
    dir: z.string().min(1).max(4000),
    pieces: z.array(z.string().trim().min(1).max(READ_ALOUD_MAX_CHARS)).min(1).max(SPEECH_MAX_PIECES),
    voice: z.string().trim().max(40).optional(),
    style: z.string().trim().max(STYLE_MAX_CHARS).optional(),
    replace: z.boolean().optional(),
    start: z.number().int().min(1).max(SPEECH_MAX_PIECES).optional(),
  }).refine((body) => (body.start ?? 1) <= body.pieces.length);

  router.post('/api/gemini-live/speech-files', async (req: Request, res: Response) => {
    if (!requireAuth(req, res)) return;
    const caller = speechCaller(req);
    if (!caller) {
      res.status(403).json(apiError('speech_files_forbidden', 'only the General and the timon command line can write speech files'));
      return;
    }
    const startedAt = deps.now();
    let gone = false;
    res.on('close', () => { gone = !res.writableEnded; });
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(apiError('speech_files_invalid', `a folder, 1 to ${SPEECH_MAX_PIECES} pieces of 1 to ${READ_ALOUD_MAX_CHARS} characters, an optional known voice, a style of at most ${STYLE_MAX_CHARS} characters and an optional replace flag; start is the number of a piece`));
      return;
    }
    const { pieces, style, replace, start = 1 } = parsed.data;
    let voice = geminiLiveVoice(settingStr(GEMINI_LIVE_VOICE_SETTING));
    if (parsed.data.voice) {
      voice = geminiLiveVoice(parsed.data.voice);
      if (!voice) {
        res.status(400).json(apiError('speech_files_invalid', `voice must be one of: ${GEMINI_LIVE_VOICES.join(', ')}`));
        return;
      }
    }
    const cwd = caller.kind === 'general' ? caller.missionCwd : null;
    const target = resolveSpeechDir(parsed.data.dir, cwd);
    if (!target.ok) {
      auditRequest(req, 'speech_files.refused', null);
      res.status(403).json(apiError('speech_files_dir_refused', `the folder is refused: ${target.reason}`, { reason: target.reason }));
      return;
    }
    const found = target.exists ? existingFiles(target.dir, start, pieces.length) : { names: [], notFile: null };
    if (found.notFile || (found.names.length > 0 && !replace)) {
      const list = (found.notFile ? [found.notFile] : found.names).join(', ');
      res.status(409).json(apiError('speech_files_exists', `nothing was spoken: ${list} already exists${found.notFile ? ' and is not a plain file' : '; pass replace to overwrite the files of this call'}`, { files: list }));
      return;
    }
    if (!settingBool(GEMINI_LIVE_SETTING)) { res.status(409).json(apiError('gemini_live_disabled', 'Gemini Live is disabled')); return; }
    const key = readGeminiLiveKey();
    if (!key) { res.status(409).json(apiError('gemini_live_no_key', `no ${GEMINI_LIVE_SECRET} in the secrets vault`, { secret: GEMINI_LIVE_SECRET })); return; }

    const files: { n: number; file: string; seconds: number; coverage: number }[] = [];
    let writeFailed = false;
    const failure = await speakPieces(key, voice, pieces, style || undefined, deps.read, (piece) => {
      // The folder may have changed since the check: resolve it again right before the first write.
      if (files.length === 0) {
        const again = resolveSpeechDir(parsed.data.dir, cwd);
        if (!again.ok || again.dir !== target.dir) throw new Error('folder changed');
        mkdirSync(target.dir, { recursive: true });
      }
      const name = fileName(piece.n);
      const tmp = join(target.dir, `.${name}.${randomUUID().slice(0, 8)}.tmp`);
      try {
        writeFileSync(tmp, piece.wav, { flag: 'wx' });
        if (!replace) {
          let taken = true;
          try { lstatSync(join(target.dir, name)); } catch { taken = false; }
          if (taken) throw new Error('exists');
        }
        renameSync(tmp, join(target.dir, name));
      } catch (error) {
        dropQuietly(tmp);
        throw error;
      }
      files.push({ n: piece.n, file: name, seconds: piece.seconds, coverage: piece.coverage });
    }, { start, stop: () => gone || deps.now() - startedAt >= SPEECH_CALL_BUDGET_MS }).catch((error: unknown) => {
      // A write problem, not a Google one. Not echoed: the message may quote a path.
      console.warn(`[gemini-live] speech file write failed: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
      writeFailed = true;
      return null;
    });
    auditRequest(req, 'speech_files.written', `${files.length}/${pieces.length} files`);
    if (writeFailed) {
      const piece = start + files.length;
      res.status(500).json({ ...apiError('speech_files_write_failed', `piece ${piece} could not be written; ${files.length} file(s) done stay`, { piece }), files, failed_piece: piece });
      return;
    }
    if (failure) {
      console.warn(`[gemini-live] speech piece ${failure.n} failed: ${failure.reason}${failure.closeCode === null ? '' : ` (close ${failure.closeCode})`}`);
      res.status(502).json({
        ...apiError('speech_files_failed', `piece ${failure.n} could not be spoken (${failure.reason}); ${files.length} file(s) done stay`, { piece: failure.n }),
        files,
        failed_piece: failure.n,
      });
      return;
    }
    const next = start + files.length;
    res.json({
      ...(next <= pieces.length ? { status: 'partial', next } : { status: 'done' }),
      dir: target.dir,
      voice: voice ?? 'default',
      files,
      total_seconds: Math.round(files.reduce((sum, f) => sum + f.seconds, 0) * 10) / 10,
    });
  });
}
