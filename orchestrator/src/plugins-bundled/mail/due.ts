/**
 * The date a message names, as the model returns it and as the store keeps it: local wall time without a zone,
 * `2026-12-20` or `2026-12-20T15:30`. Whether that is today, past or still to come is worked out at the moment somebody
 * looks, never stored.
 */
export type DueKind = 'appointment' | 'deadline';

const DUE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;
const DAY = 86_400_000;

type Parsed = { start: Date; timed: boolean };

function parse(due: string): Parsed | null {
  const m = DUE.exec(due);
  if (!m) return null;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4] ?? '0', m[5] ?? '0'].map(Number) as [number, number, number, number, number];
  if (hour > 23 || minute > 59) return null;
  const start = new Date(year, month - 1, day, hour, minute);
  // A day that does not exist rolls over into the next month: refused, not corrected.
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return null;
  return { start, timed: m[4] !== undefined };
}

/** The checked date, or null: an impossible one, or one more than a year before or two years after the message, is no date. */
export function checkedDue(raw: unknown, receivedAt: number): string | null {
  if (typeof raw !== 'string') return null;
  const due = raw.trim().replace(/^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}):00$/, '$1').replace(' ', 'T');
  const parsed = parse(due);
  if (!parsed) return null;
  const away = parsed.start.getTime() - receivedAt;
  return away < -366 * DAY || away > 731 * DAY ? null : due;
}

/** Where `now` stands to the date, in the local time zone. A date without a time lasts until the end of its day. */
export function dueState(due: string, now: number): 'past' | 'today' | 'later' | null {
  const parsed = parse(due);
  if (!parsed) return null;
  const { start, timed } = parsed;
  const end = timed ? start.getTime() : new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getTime() - 1;
  if (end < now) return 'past';
  const today = new Date(now);
  return start.getFullYear() === today.getFullYear() && start.getMonth() === today.getMonth() && start.getDate() === today.getDate() ? 'today' : 'later';
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** A moment as the model is told it: weekday and local wall time. */
export function localStamp(at: number): string {
  const d = new Date(at);
  const weekday = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getDay()]!;
  return `${weekday} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
