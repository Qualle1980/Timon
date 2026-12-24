/**
 * Pictures handed to the assistant: the browser cannot put a screenshot into a
 * terminal, so the daemon keeps it as a file and the terminal types its path,
 * which the program running there reads.
 *
 *   POST /api/terminal/web/assistant/images   raw bytes → { path }
 *
 * The client chooses nothing: not the folder, not the name, not the extension.
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express, { type Router } from 'express';
import { apiError } from '../../api-error.js';
import { TIMON_HOME } from '../../paths.js';
import { sniffImageType } from '../../plugins/public-image.js';
import { auditRequest } from '../../users/audit-actor.js';
import { decideAccess, denialBody, denialStatus } from './access.js';
import { assistantScript } from './assistant.js';

export const ASSISTANT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const ASSISTANT_IMAGE_KEEP_MS = 14 * 24 * 60 * 60 * 1000;

const EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
};

/** The names this module gives: the only files it ever removes. */
const OWN_NAME = /^paste-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/;

/**
 * Outside `uploads/`, which fenced agents may read: a screenshot can show
 * anything.
 */
export function assistantImageDir(): string {
  return join(TIMON_HOME, 'assistant-images');
}

/** Removes our own pictures past their age; anything else in the folder stays. */
export function pruneAssistantImages(dir: string, now: number = Date.now()): void {
  for (const name of readdirSync(dir)) {
    if (!OWN_NAME.test(name)) continue;
    const path = join(dir, name);
    try {
      // lstat: a link wearing our name is not followed, and stays.
      const stat = lstatSync(path);
      if (stat.isFile() && now - stat.mtimeMs > ASSISTANT_IMAGE_KEEP_MS) unlinkSync(path);
    } catch { /* held open or gone: the next picture tries again */ }
  }
}

export function registerAssistantImageRoute(router: Router, dir: string = assistantImageDir()): void {
  const raw = express.raw({ type: () => true, limit: ASSISTANT_IMAGE_MAX_BYTES, inflate: false });
  const unsupported = () => apiError('terminal_image_unsupported', 'only PNG, JPEG, WebP and GIF images are accepted');

  router.post('/api/terminal/web/assistant/images', (req, res) => {
    // Every check that needs no body comes first: a refused upload is never read.
    const access = decideAccess(req.auth);
    if ('denied' in access) { res.status(denialStatus(access.denied)).json(denialBody(access.denied)); return; }
    if (!assistantScript()) { res.status(409).json(apiError('terminal_assistant_unset', 'no assistant program is configured')); return; }
    if (!req.is('application/octet-stream')) { res.status(415).json(unsupported()); return; }
    raw(req, res, (err?: unknown) => {
      if (err) {
        if ((err as { status?: number }).status === 413) {
          res.status(413).json(apiError('terminal_image_too_large', 'the image is larger than 10 MB'));
        } else res.status(400).json(apiError('invalid_request', 'could not read the image'));
        return;
      }
      const body: unknown = req.body;
      const type = Buffer.isBuffer(body) ? sniffImageType(body) : undefined;
      const extension = type ? EXTENSIONS[type] : undefined;
      if (!extension || !Buffer.isBuffer(body)) { res.status(415).json(unsupported()); return; }
      const name = `paste-${randomUUID()}.${extension}`;
      const path = join(dir, name);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(path, body, { mode: 0o600, flag: 'wx' });
      } catch (e) {
        console.warn('[terminal-web] could not keep a pasted image:', (e as NodeJS.ErrnoException).code ?? 'unknown error');
        res.status(500).json(apiError('terminal_image_store_failed', 'the image could not be stored'));
        return;
      }
      try { pruneAssistantImages(dir); } catch { /* the new picture is kept either way */ }
      auditRequest(req, 'terminal.image', name);
      res.status(201).json({ path });
    });
  });
}
