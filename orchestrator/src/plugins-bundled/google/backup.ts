/**
 * Copies kept before Google items are changed, under `<TIMON-Home>/google-backups`. A copy that cannot be written or
 * checked stops the change. The oldest of OUR OWN files go first when a folder holds too many.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TIMON_HOME } from '../../paths.js';
import { GoogleError } from './errors.js';

export const BACKUP_ROOT = (): string => join(TIMON_HOME, 'google-backups');
export const DOC_ID = /^[A-Za-z0-9_-]{10,120}$/;
export const DOC_BACKUPS_MAX = 20;
export const CALENDAR_BACKUPS_MAX = 200;
const DOCX_NAME = /^\d{8}T\d{9}Z\.docx$/;
const JSON_NAME = /^\d{8}T\d{9}Z-[A-Za-z0-9_-]{1,120}\.json$/;

/** `20270328T013000123Z`: sorts as time sorts. */
export const stamp = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', '');

function fail(): never { throw new GoogleError('google_backup_failed', 'the copy kept before the change could not be saved, so nothing was changed'); }

/** Written to a temporary name, checked, then renamed: a half file never carries the final name. */
function writeChecked(dir: string, name: string, data: Uint8Array, check: (back: Buffer) => boolean): string {
  const target = join(dir, name);
  const temp = join(dir, `.${name}.part`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, data);
    const back = readFileSync(temp);
    if (back.length !== data.byteLength || back.length === 0 || !check(back)) fail();
    renameSync(temp, target);
    if (statSync(target).size !== data.byteLength) fail();
    return target;
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* nothing to clean */ }
    if (error instanceof GoogleError) throw error;
    return fail();
  }
}

function prune(dir: string, pattern: RegExp, keep: number): void {
  try {
    const own = readdirSync(dir).filter((n) => pattern.test(n)).sort();
    for (const name of own.slice(0, Math.max(0, own.length - keep))) rmSync(join(dir, name), { force: true });
  } catch { /* a folder that cannot be tidied is left as it is */ }
}

/** A document exported as .docx: not empty, and a ZIP (`PK\x03\x04`). Returns the path. */
export function saveDocBackup(docId: string, bytes: Uint8Array, now: number): string {
  if (!DOC_ID.test(docId)) fail();
  const dir = join(BACKUP_ROOT(), docId);
  const path = writeChecked(dir, `${stamp(now)}.docx`, bytes, (b) => b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04);
  prune(dir, DOCX_NAME, DOC_BACKUPS_MAX);
  return path;
}

const safe = (text: string): string => text.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || '_';

/** The old state of a calendar event as JSON. Returns the path. */
export function saveEventBackup(calendarId: string, eventId: string, event: unknown, now: number): string {
  const dir = join(BACKUP_ROOT(), 'calendar', safe(calendarId));
  const path = writeChecked(dir, `${stamp(now)}-${safe(eventId)}.json`, Buffer.from(JSON.stringify(event, null, 2), 'utf8'), (b) => {
    try { JSON.parse(b.toString('utf8')); return true; } catch { return false; }
  });
  prune(dir, JSON_NAME, CALENDAR_BACKUPS_MAX);
  return path;
}
