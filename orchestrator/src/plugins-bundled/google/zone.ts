/**
 * Local times in a named time zone, without a library. A time of day is given to Google as local time plus the zone of the
 * calendar; the arithmetic here is only used to add a duration (in real minutes, so a clock change counts), to find the end
 * of a day and to refuse a time that does not exist (the hour that is skipped when the clocks go forward) or exists twice.
 */

export type Local = { y: number; mo: number; d: number; h: number; mi: number };

const formats = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formats.set(zone, f);
  }
  return f;
}

export function validZone(zone: string): boolean {
  try { formatter(zone); return true; } catch { return false; }
}

/** The wall clock of an instant in a zone. */
export function localOf(ms: number, zone: string): Local {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(new Date(ms))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return { y: parts.year!, mo: parts.month!, d: parts.day!, h: parts.hour!, mi: parts.minute! };
}

const asUtc = (l: Local): number => Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi);
const same = (a: Local, b: Local): boolean => a.y === b.y && a.mo === b.mo && a.d === b.d && a.h === b.h && a.mi === b.mi;

export type Resolved = { ok: true; ms: number } | { ok: false; why: 'gap' | 'ambiguous' | 'invalid' };

/** The instant of a wall-clock time. `gap`: that time does not exist; `ambiguous`: it happens twice. */
export function instantOf(local: Local, zone: string): Resolved {
  const naive = asUtc(local);
  if (!same(local, localOf(naive, 'UTC'))) return { ok: false, why: 'invalid' };
  const offsetBefore = asUtc(localOf(naive - 36 * 3600_000, zone)) - (naive - 36 * 3600_000);
  const offsetAfter = asUtc(localOf(naive + 36 * 3600_000, zone)) - (naive + 36 * 3600_000);
  const found = new Set<number>();
  for (const offset of new Set([offsetBefore, offsetAfter])) {
    const candidate = naive - offset;
    if (same(localOf(candidate, zone), local)) found.add(candidate);
  }
  if (found.size === 0) return { ok: false, why: 'gap' };
  if (found.size > 1) return { ok: false, why: 'ambiguous' };
  return { ok: true, ms: [...found][0]! };
}

const two = (n: number): string => String(n).padStart(2, '0');
export const dateText = (l: Pick<Local, 'y' | 'mo' | 'd'>): string => `${String(l.y).padStart(4, '0')}-${two(l.mo)}-${two(l.d)}`;
export const localText = (l: Local): string => `${dateText(l)}T${two(l.h)}:${two(l.mi)}:00`;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/;

export function parseDate(text: string): Pick<Local, 'y' | 'mo' | 'd'> | null {
  const m = DATE.exec(text);
  if (!m) return null;
  const l = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) };
  const back = new Date(Date.UTC(l.y, l.mo - 1, l.d));
  return back.getUTCFullYear() === l.y && back.getUTCMonth() === l.mo - 1 && back.getUTCDate() === l.d ? l : null;
}

export function parseLocal(text: string): Local | null {
  const m = DATETIME.exec(text);
  if (!m) return null;
  const l = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), h: Number(m[4]), mi: Number(m[5]) };
  return l.h > 23 || l.mi > 59 || !parseDate(dateText(l)) ? null : l;
}

/** A calendar day moved by whole days (no clock involved). */
export function addDays(date: Pick<Local, 'y' | 'mo' | 'd'>, days: number): Pick<Local, 'y' | 'mo' | 'd'> {
  const t = new Date(Date.UTC(date.y, date.mo - 1, date.d + days));
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

/** Whole days from a to b. */
export const daysBetween = (a: Pick<Local, 'y' | 'mo' | 'd'>, b: Pick<Local, 'y' | 'mo' | 'd'>): number =>
  Math.round((Date.UTC(b.y, b.mo - 1, b.d) - Date.UTC(a.y, a.mo - 1, a.d)) / 86_400_000);
