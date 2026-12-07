/**
 * Dates written into the daemon's own sentences: logs, notifications, the
 * reasons an agent reads.
 *
 * Those sentences are English (AGENTS.md, language rule), so their dates must
 * be too — a hard-coded French locale put "jeu. 30 oct." inside an English line
 * on every tester's machine. The host's own locale is no better: the same line
 * would then read differently from one machine to the next, and a log or a
 * `blocked_reason` is compared across machines. `en-GB` rather than `en-US`:
 * a 24-hour clock and day-before-month, so no "02:05 PM" and no 10/30 vs 30/10
 * ambiguity in a machine-readable reason. The time zone stays the host's, and
 * the UTC offset is always written so an agent never reads a bare clock time as
 * if it were UTC (live 07/12/2026: "OK at 16:01" was UTC, the person meant 17:01).
 */

const TIME_FMT = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

const DATE_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

/**
 * Host offset at `at`, as `UTC+1` or `UTC+5:30` (no leading zero on the hour;
 * minutes only when not whole). Sign follows local = UTC + offset.
 */
export function hostUtcOffsetLabel(at: number | Date = Date.now()): string {
  const d = at instanceof Date ? at : new Date(at);
  const minutes = -d.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return mm === 0 ? `UTC${sign}${hh}` : `UTC${sign}${hh}:${String(mm).padStart(2, '0')}`;
}

/** `14:05 (UTC+1)` — host local time with its offset. */
export function messageTime(at: number | Date): string {
  return `${TIME_FMT.format(at)} (${hostUtcOffsetLabel(at)})`;
}

/** `30 Oct 2026, 14:05 (UTC+1)` — host local time, month spelled out so the
 *  order of day and month never has to be guessed, offset so UTC is never
 *  mistaken for the wall clock. */
export function messageDateTime(at: number | Date): string {
  return `${DATE_TIME_FMT.format(at)} (${hostUtcOffsetLabel(at)})`;
}

/** `Fri 30 Oct` — a day heading. Pass `timeZone: 'UTC'` for a civil-day key
 *  (`YYYY-MM-DD` parsed at noon UTC), which a local zone would shift. */
export function messageDay(at: number | Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', ...(timeZone ? { timeZone } : {}),
  }).format(at);
}
