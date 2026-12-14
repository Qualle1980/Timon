/**
 * "Take over the General page's layout": the cards the person arranged on
 * the former `/general` board, copied onto the cockpit `/` on request.
 *
 * Why a gesture and not a migration: the General talks on the cockpit now
 * (the maintainer, 13/12/2026), but a stored layout is never replaced
 * without the person asking (`FORMER_VIEWS` only seeds an EMPTY cockpit).
 * Someone whose cockpit is already stored gets their `/general` cards here,
 * and only here.
 *
 * Order is the safety: the cockpit as it stands is saved as a named layout
 * FIRST, and nothing is written over it unless that save went through. The
 * `/general` row is read, never erased: the page forwards to `/`, and its
 * row stays as it was, for a second look or a second copy.
 */

import { addPreset, type LayoutPreset, type PresetError } from './layout-presets';

/** The row of a view that holds its cards (`WORKSPACE_LAYOUT_ROWS`). */
export const WIDGETS_SUFFIX = 'widgets';

export type TakeoverIo = {
  /** The `/general` cards row: `raw === null` when nothing is stored. */
  readGeneral: () => Promise<{ ok: boolean; raw: unknown }>;
  /** The cockpit as it stands, as a preset holds it; `null` when it could not be read. */
  captureHome: () => Promise<Record<string, unknown> | null>;
  /** Stores the presets list with the backup added (`commitPresets`). */
  commitBackup: (change: (list: readonly LayoutPreset[]) => readonly LayoutPreset[]) => Promise<{ ok: true } | { ok: false; error: PresetError }>;
  /** Writes the cockpit's cards row. */
  writeHome: (raw: unknown) => Promise<boolean>;
};

export type TakeoverResult =
  | { ok: true; backup: LayoutPreset }
  | { ok: false; error: PresetError | 'nothing' | 'capture' | 'take-over' };

/** `YYYY-MM-DD HH:mm`, local time: short enough for a preset name (40 characters). */
export function backupStamp(now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}:${two(now.getMinutes())}`;
}

export async function takeOverGeneralLayout(
  io: TakeoverIo,
  presets: readonly LayoutPreset[],
  backupName: string,
  now: number = Date.now(),
): Promise<TakeoverResult> {
  const general = await io.readGeneral();
  if (!general.ok) return { ok: false, error: 'take-over' };
  if (general.raw === null || general.raw === undefined) return { ok: false, error: 'nothing' };
  const home = await io.captureHome();
  if (!home) return { ok: false, error: 'capture' };
  // Checked on the list on screen first: a full list or a taken name stops
  // here, before anything is written.
  const added = addPreset(presets, backupName, home, now);
  if (!added.ok) return { ok: false, error: added.error };
  const backup = added.preset;
  const saved = await io.commitBackup((list) => (list.some((p) => p.id === backup.id) ? list : [...list, backup]));
  if (!saved.ok) return { ok: false, error: saved.error };
  if (!(await io.writeHome(general.raw))) return { ok: false, error: 'take-over' };
  return { ok: true, backup };
}
