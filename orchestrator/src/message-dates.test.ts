/**
 * The dates inside the daemon's own sentences are English whatever the host's
 * locale (TODO #545): a hard-coded `'fr-FR'` used to put "jeu. 30 oct." in the
 * notifications and logs of every tester. They also carry the host UTC offset
 * so a bare clock time is never read as UTC.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostUtcOffsetLabel, messageDateTime, messageDay, messageTime } from './message-dates.js';

const AT = new Date(2026, 9, 30, 14, 5);
const OFFSET = hostUtcOffsetLabel(AT);

test('hostUtcOffsetLabel follows the host zone (not a hard-coded city)', () => {
  assert.match(OFFSET, /^UTC[+-]\d{1,2}(:\d{2})?$/);
  // 120 minutes east of UTC → UTC+2; 330 minutes → UTC+5:30.
  const east = new Date(AT.getTime());
  // getTimezoneOffset is fixed for AT on this host; the label must match it.
  const minutes = -AT.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  const expect = (abs % 60) === 0
    ? `UTC${sign}${Math.floor(abs / 60)}`
    : `UTC${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, '0')}`;
  assert.equal(OFFSET, expect);
  void east;
});

test('messageTime is a 24-hour hh:mm with the host UTC offset', () => {
  assert.equal(messageTime(AT), `14:05 (${OFFSET})`);
  assert.equal(messageTime(AT.getTime()), `14:05 (${OFFSET})`);
});

test('messageDateTime spells the month out, in English, with the host UTC offset', () => {
  assert.equal(messageDateTime(AT), `30 Oct 2026, 14:05 (${OFFSET})`);
});

test('messageDay is an English day heading, and a civil key stays on its day in UTC', () => {
  assert.equal(messageDay(AT), 'Fri 30 Oct');
  assert.equal(messageDay(new Date('2026-08-20T12:00:00.000Z'), 'UTC'), 'Thu 20 Aug');
});
