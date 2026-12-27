/**
 * Where read-aloud pieces are made and kept, for the button (`routes.ts`) and for the briefing made
 * ahead of the click (`briefing-preload.ts`): one voice session per text, however many ask for it.
 *
 * Pieces of the day's briefing are also written under the Timon home, so a restart does not cost
 * the voice again. Everything else (chat messages) stays in memory only. File names are hashes of
 * voice and text; neither the names nor the log lines carry a word of it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TIMON_HOME } from '../../paths.js';
import { localDay } from '../../daily-briefing.js';
import { asWav, readAloudWithFallback, SampleIncompleteError, type ReadSampler, type ReadStrategy } from './routes.js';

/** Spoken pieces kept in memory for a second listening; they are small, so a whole briefing fits. */
const MAX_MEMORY = 64;
/** Bounds of one day's folder. */
export const READ_CACHE_MAX_FILES = 100;
export const READ_CACHE_MAX_BYTES = 80 * 1024 * 1024;
export const READ_CACHE_DIR = join(TIMON_HOME, 'cache', 'read-aloud');

export type ReadPiece = { wav: Buffer; coverage: number; strategy: ReadStrategy };

/** The voice answered, but with no sound. */
export class NoAudioError extends Error {
  constructor() { super('no audio'); }
}

export type ReadPieceRequest = {
  key: string;
  voice: string | null;
  text: string;
  /** The caller gives up. The session ends once nobody else waits for the same piece. */
  signal?: AbortSignal;
  /** Part of the day's briefing: kept on disk. */
  keep?: boolean;
  by: 'click' | 'preload';
};

export type ReadPieces = {
  get: (request: ReadPieceRequest) => Promise<ReadPiece>;
};

type Pending = { promise: Promise<ReadPiece>; abort: AbortController; waiting: number };

export function readPieceId(voice: string | null, text: string): string {
  return createHash('sha256').update(`${voice ?? ''}\u0000${text}`).digest('hex');
}

export function createReadPieces(deps: { read: ReadSampler; now: () => number; dir?: string }): ReadPieces {
  const dir = deps.dir ?? READ_CACHE_DIR;
  const memory = new Map<string, ReadPiece>();
  const pending = new Map<string, Pending>();
  /** Ids that belong on disk: a click may make a briefing piece before the preload asks for it. */
  const kept = new Set<string>();

  const today = (): string => join(dir, localDay(deps.now()));

  const fromDisk = (id: string): ReadPiece | null => {
    try {
      const name = readdirSync(today()).find((n) => n.startsWith(`${id}.`) && n.endsWith('.wav'));
      const meta = name?.split('.')[1]?.split('-');
      if (!name || !meta) return null;
      return { wav: readFileSync(join(today(), name)), strategy: meta[0] === 'B' ? 'B' : 'A', coverage: Number(meta[1]) / 100 };
    } catch {
      return null;
    }
  };

  /** Older days go, then the oldest files over the bounds. */
  const tidy = (): void => {
    const day = localDay(deps.now());
    for (const name of readdirSync(dir)) {
      if (name !== day) rmSync(join(dir, name), { recursive: true, force: true });
    }
    const files = readdirSync(join(dir, day))
      .map((name) => ({ path: join(dir, day, name), stat: statSync(join(dir, day, name)) }))
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    let bytes = 0;
    files.forEach((file, index) => {
      bytes += file.stat.size;
      if (index >= READ_CACHE_MAX_FILES || bytes > READ_CACHE_MAX_BYTES) rmSync(file.path, { force: true });
    });
  };

  const toDisk = (id: string, piece: ReadPiece): void => {
    try {
      if (fromDisk(id)) return;
      mkdirSync(today(), { recursive: true, mode: 0o700 });
      const file = join(today(), `${id}.${piece.strategy}-${Math.round(piece.coverage * 100)}.wav`);
      writeFileSync(`${file}.tmp`, piece.wav, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
      tidy();
    } catch (error) {
      // The piece is in memory all the same; the code only, a message would name the folder.
      console.warn(`[gemini-live] read-aloud piece not stored: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
    }
  };

  const remember = (id: string, piece: ReadPiece): void => {
    if (memory.size >= MAX_MEMORY) memory.delete(memory.keys().next().value as string);
    memory.set(id, piece);
  };

  const make = (id: string, request: ReadPieceRequest): Pending => {
    const abort = new AbortController();
    const started = deps.now();
    const rejected: string[] = [];
    const log = (outcome: string, tries: number, strategy: ReadStrategy | null): void => {
      logPiece(request, outcome, tries, strategy, deps.now() - started, rejected);
    };
    const entry = { abort, waiting: 0 } as Pending;
    entry.promise = (async () => {
      try {
        const result = await readAloudWithFallback(request.key, request.voice, request.text, deps.read, undefined, {
          signal: abort.signal,
          lenientShort: true,
          raceRetries: request.by === 'click',
          onReject: (why) => { rejected.push(why); },
        });
        if (result.pcm.length === 0) { log('no_audio', rejected.length + 1, result.strategy); throw new NoAudioError(); }
        log('ok', rejected.length + 1, result.strategy);
        const piece: ReadPiece = { wav: asWav(result.pcm), coverage: result.coverage, strategy: result.strategy };
        remember(id, piece);
        if (kept.has(id)) toDisk(id, piece);
        return piece;
      } catch (error) {
        if (abort.signal.aborted) log('aborted', rejected.length, null);
        else if (!(error instanceof NoAudioError)) log(error instanceof SampleIncompleteError ? 'incomplete' : 'failed', rejected.length, null);
        throw error;
      } finally {
        if (pending.get(id) === entry) pending.delete(id);
      }
    })();
    pending.set(id, entry);
    return entry;
  };

  return {
    async get(request) {
      const id = readPieceId(request.voice, request.text);
      if (request.keep) kept.add(id);
      const hit = memory.get(id) ?? fromDisk(id);
      if (hit) {
        remember(id, hit);
        if (kept.has(id)) toDisk(id, hit);
        logPiece(request, 'cached', 0, hit.strategy, 0, []);
        return hit;
      }
      const running = pending.get(id);
      const entry = running ?? make(id, request);
      if (running) logPiece(request, 'joined', 0, null, 0, []);
      entry.waiting += 1;
      const leave = (): void => {
        entry.waiting -= 1;
        if (entry.waiting > 0) return;
        // A later request must not join a session that is ending.
        if (pending.get(id) === entry) pending.delete(id);
        entry.abort.abort();
      };
      request.signal?.addEventListener('abort', leave, { once: true });
      try {
        return await entry.promise;
      } finally {
        request.signal?.removeEventListener('abort', leave);
      }
    },
  };
}

function logPiece(
  request: ReadPieceRequest, outcome: string, tries: number, strategy: ReadStrategy | null, ms: number, rejected: readonly string[],
): void {
  console.log(`[gemini-live] read-aloud piece chars=${request.text.length} by=${request.by} result=${outcome} tries=${tries}`
    + ` strategy=${strategy ?? 'none'} ms=${ms} rejected=${rejected.join(',') || 'none'}`);
}
