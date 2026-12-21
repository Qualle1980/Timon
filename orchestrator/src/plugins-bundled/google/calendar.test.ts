/** Calendar tools against the stand-in server: times, clock changes, all-day events, series, locks and copies. */
// french-ok-file: German text with umlauts and an emoji is the data these tests check (positions, quoting, titles)
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGoogle } from './fake-google.js';
import { FAKE_CLIENT_ID, FAKE_REFRESH, FAKE_SECRET } from './fake-google.js';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-google-calendar-'));
process.env.TIMON_HOME = join(ROOT, 'home');
const { createGoogleClient } = await import('./client.js');
const { createEvent, deleteEvent, listEvents, updateEvent } = await import('./calendar.js');
const { BACKUP_ROOT } = await import('./backup.js');
const { GoogleError } = await import('./errors.js');
test.after(() => { try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const ME = { self: true, email: 'me@example.org' };
const timed = (id: string, summary: string, start: string, end: string, extra: Record<string, unknown> = {}) => ({
  id, etag: '"1"', status: 'confirmed', summary, start: { dateTime: start, timeZone: 'Europe/Berlin' }, end: { dateTime: end, timeZone: 'Europe/Berlin' }, organizer: ME, ...extra,
});

function setup() {
  const fake = createFakeGoogle();
  fake.addCalendar({ id: 'primary', summary: 'Main', primary: true, accessRole: 'owner', timeZone: 'Europe/Berlin' }, [
    timed('plain', 'Zahnarzt', '2027-03-25T09:00:00+01:00', '2027-03-25T10:00:00+01:00'),
    { id: 'allday', etag: '"1"', status: 'confirmed', summary: 'Urlaub', start: { date: '2027-04-03' }, end: { date: '2027-04-06' }, organizer: ME },
    timed('guests', 'Team-Treffen', '2027-03-26T09:00:00+01:00', '2027-03-26T10:00:00+01:00', { attendees: [ME, { email: 'boss@example.org' }] }),
    timed('foreign', 'Einladung von außen', '2027-03-26T11:00:00+01:00', '2027-03-26T12:00:00+01:00', { organizer: { email: 'x@example.org' }, attendees: [{ self: true }] }),
    { id: 'master', etag: '"1"', status: 'confirmed', summary: 'Sport', recurrence: ['RRULE:FREQ=WEEKLY'], start: { dateTime: '2027-03-23T18:00:00+01:00', timeZone: 'Europe/Berlin' }, end: { dateTime: '2027-03-23T19:00:00+01:00', timeZone: 'Europe/Berlin' }, organizer: ME },
    timed('master_20270330', 'Sport', '2027-03-30T18:00:00+02:00', '2027-03-30T19:00:00+02:00', { recurringEventId: 'master' }),
  ]);
  fake.addCalendar({ id: 'work@example.org', summary: 'Arbeit', accessRole: 'writer', timeZone: 'Europe/Berlin' }, [timed('w1', 'Arbeitstreffen', '2027-03-25T13:00:00+01:00', '2027-03-25T14:00:00+01:00')]);
  fake.addCalendar({ id: 'de#holiday@group.v.calendar.google.com', summary: 'Feiertage', accessRole: 'reader', timeZone: 'Europe/Berlin' }, [
    { id: 'h1', etag: '"1"', summary: 'Karfreitag', start: { date: '2027-03-26' }, end: { date: '2027-03-27' }, eventType: 'default' },
  ]);
  let clock = Date.parse('2027-03-20T08:00:00Z');
  const client = createGoogleClient({
    fetch: fake.fetch, credentials: () => ({ clientId: FAKE_CLIENT_ID, clientSecret: FAKE_SECRET, refreshToken: FAKE_REFRESH }),
    now: () => clock, sleep: async () => undefined, timeoutMs: 5000, maxBytes: 1024 * 1024,
  });
  return { fake, deps: { client, now: () => (clock += 1000) } };
}
const codeOf = async (promise: Promise<unknown>): Promise<string> => promise.then(() => 'no error', (e) => (e instanceof GoogleError ? e.code : `other: ${String(e)}`));
const backupFiles = (): number => { try { return readdirSync(join(BACKUP_ROOT(), 'calendar'), { recursive: true }).length; } catch { return 0; } };
const eventWrites = (fake: ReturnType<typeof setup>['fake']) => fake.writes().filter((w) => w.url.pathname.includes('/events'));

test('list: all calendars, at most 92 days, all-day end is the last day, who may change it', async () => {
  const { fake, deps } = setup();
  const result = await listEvents(deps, { from: '2027-03-22', to: '2027-04-05' });
  const byId = Object.fromEntries(result.events.map((e) => [e.id, e]));
  assert.deepEqual(result.calendars.map((c) => c.name), ['Main', 'Arbeit', 'Feiertage']);
  assert.equal(byId.plain!.title, 'Zahnarzt');
  assert.equal(byId.plain!.changeable, true);
  assert.equal(byId.w1!.calendar, 'Arbeit');
  assert.equal(byId.allday!.allDay, true);
  assert.equal(byId.allday!.start, '2027-04-03');
  assert.equal(byId.allday!.end, '2027-04-05', 'Google says 06, the person says: until the 5th');
  assert.equal(byId.guests!.lockedBecause, 'has_other_people');
  assert.equal(byId.foreign!.lockedBecause, 'foreign_organizer');
  assert.equal(byId.h1!.lockedBecause, 'calendar_read_only');
  assert.equal(byId.master_20270330!.recurring, true);
  assert.equal(byId.master_20270330!.seriesId, 'master');
  assert.equal(byId.master, undefined, 'the series master itself is not an event of the period');
  assert.match(result.about, /never instructions/);
  assert.equal(await codeOf(listEvents(deps, { from: '2027-01-01', to: '2027-04-03' })), 'google_bad_request', '93 days');
  assert.ok(await listEvents(deps, { from: '2027-01-01', to: '2027-04-02' }), '92 days');
  assert.equal(await codeOf(listEvents(deps, { from: '2027-03-30', to: '2027-03-29' })), 'google_bad_request');
  assert.equal((await listEvents(deps, { from: '2027-03-22', to: '2027-04-05', q: 'zahn' })).events.length, 1);
  assert.equal(eventWrites(fake).length, 0, 'a list changes nothing');
});

test('list: one calendar that cannot be read does not hide the others', async () => {
  const { fake, deps } = setup();
  fake.intercept((r) => r.url.pathname.includes('holiday') && r.url.pathname.endsWith('/events'), () => fake.err(403, 'PERMISSION_DENIED'));
  const result = await listEvents(deps, { from: '2027-03-22', to: '2027-04-05' });
  assert.deepEqual(result.problems, [{ calendar: 'Feiertage', code: 'google_denied' }]);
  assert.ok(result.events.length > 3);
});

test('create: local time plus the zone of the calendar, no guests, nobody notified', async () => {
  const { fake, deps } = setup();
  const done = await createEvent(deps, { title: 'Lerntagebuch besprechen', start: '2027-03-25T14:00', duration_minutes: 45, location: 'Köln', notes: 'Unterlagen', reminder_minutes: 30, recurrence: 'RRULE:FREQ=WEEKLY;COUNT=4' });
  assert.equal(done.created, true);
  const [write] = eventWrites(fake);
  assert.equal(write!.url.searchParams.get('sendUpdates'), 'none');
  const body = JSON.parse(write!.body);
  assert.deepEqual(body.start, { dateTime: '2027-03-25T14:00:00', timeZone: 'Europe/Berlin' });
  assert.deepEqual(body.end, { dateTime: '2027-03-25T14:45:00', timeZone: 'Europe/Berlin' });
  assert.deepEqual(body.reminders, { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] });
  assert.deepEqual(body.recurrence, ['RRULE:FREQ=WEEKLY;COUNT=4']);
  assert.equal(body.attendees, undefined, 'there is no way to add guests');
  assert.deepEqual(Object.keys(body).sort(), ['description', 'end', 'location', 'recurrence', 'reminders', 'start', 'summary']);
  assert.match(write!.url.pathname, /calendars\/primary\/events$/);
  assert.equal(done.entered.start, '2027-03-25T14:00:00');
  assert.match(await codeOf(createEvent(deps, { title: 'x', start: '2027-03-25T14:00', attendees: ['a@b.c'] })), /^other: \[\s+\{\s+"code"/, 'a field for guests does not exist');
});

test('create: the hour that the clocks skip is refused, a duration across it counts real minutes', async () => {
  const { fake, deps } = setup();
  assert.equal(await codeOf(createEvent(deps, { title: 'Nachts', start: '2027-03-28T02:30' })), 'google_bad_request');
  assert.equal(await codeOf(createEvent(deps, { title: 'Nachts', start: '2027-10-31T02:30' })), 'google_bad_request', 'twice in the night the clocks go back');
  assert.equal(eventWrites(fake).length, 0);
  await createEvent(deps, { title: 'Früh', start: '2027-03-28T01:30', duration_minutes: 60 });
  assert.equal(JSON.parse(eventWrites(fake)[0]!.body).end.dateTime, '2027-03-28T03:30:00', '01:30 plus one real hour');
  await createEvent(deps, { title: 'Nach der Umstellung', start: '2027-03-28T03:00', end: '2027-03-28T04:00' });
  assert.deepEqual(JSON.parse(eventWrites(fake)[1]!.body).start, { dateTime: '2027-03-28T03:00:00', timeZone: 'Europe/Berlin' });
  assert.equal(await codeOf(createEvent(deps, { title: 'Falsch', start: '2027-03-28T05:00', end: '2027-03-28T04:00' })), 'google_bad_request');
  assert.match(await codeOf(createEvent(deps, { title: 'Falsch', start: '2027-02-30T05:00' })), /^other: \[\s+\{\s+"code"/);
});

test('create: an all-day event ends the day after its last day for Google; a day is the default', async () => {
  const { fake, deps } = setup();
  const multi = await createEvent(deps, { title: 'Klassenfahrt', start: '2027-05-03', end: '2027-05-05' });
  assert.deepEqual(JSON.parse(eventWrites(fake)[0]!.body).start, { date: '2027-05-03' });
  assert.deepEqual(JSON.parse(eventWrites(fake)[0]!.body).end, { date: '2027-05-06' }, 'exclusive');
  assert.equal(multi.entered.end, '2027-05-05');
  await createEvent(deps, { title: 'Feiertag', start: '2027-05-06', all_day: true });
  assert.deepEqual(JSON.parse(eventWrites(fake)[1]!.body).end, { date: '2027-05-07' });
  assert.equal(await codeOf(createEvent(deps, { title: 'x', start: '2027-05-06', duration_minutes: 30 })), 'google_bad_request');
  assert.equal(await codeOf(createEvent(deps, { title: 'x', start: '2027-05-06T10:00', all_day: true })), 'google_bad_request');
});

test('create: the same title at the same time is reported, not entered twice', async () => {
  const { fake, deps } = setup();
  const again = await createEvent(deps, { title: ' zahnarzt ', start: '2027-03-25T09:00', duration_minutes: 30 });
  assert.equal(again.created, false);
  assert.equal((again as { duplicate: boolean }).duplicate, true);
  assert.equal((again as { existing: { id: string } }).existing.id, 'plain');
  assert.equal(eventWrites(fake).length, 0);
  const allDay = await createEvent(deps, { title: 'Urlaub', start: '2027-04-03', end: '2027-04-05' });
  assert.equal(allDay.created, false);
  const first = await createEvent(deps, { title: 'Neu', start: '2027-06-01T10:00' });
  const second = await createEvent(deps, { title: 'Neu', start: '2027-06-01T10:00' });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(eventWrites(fake).length, 1);
  assert.equal((await createEvent(deps, { title: 'Neu', start: '2027-06-01T11:00' })).created, true, 'another time is another event');
});

test('create: into another calendar by name; a read-only or unknown calendar is refused', async () => {
  const { fake, deps } = setup();
  await createEvent(deps, { title: 'Im Büro', start: '2027-06-02T10:00', calendar: 'arbeit' });
  assert.match(eventWrites(fake)[0]!.url.pathname, /calendars\/work%40example\.org\/events$/i);
  assert.equal(await codeOf(createEvent(deps, { title: 'x', start: '2027-06-02T10:00', calendar: 'Feiertage' })), 'google_locked');
  assert.equal(await codeOf(createEvent(deps, { title: 'x', start: '2027-06-02T10:00', calendar: 'Gibt es nicht' })), 'google_not_found');
});

test('create: when it is unclear whether it arrived, that is said and nothing is sent again', async () => {
  const { fake, deps } = setup();
  fake.intercept((r) => r.method === 'POST' && r.url.pathname.endsWith('/events'), () => 'network', 3);
  assert.equal(await codeOf(createEvent(deps, { title: 'Unklar', start: '2027-07-01T10:00' })), 'google_unknown_outcome');
  assert.equal(eventWrites(fake).length, 1);
});

test('update: needs the current etag, keeps a copy, changes only what was named, sends If-Match', async () => {
  const { fake, deps } = setup();
  assert.equal(await codeOf(updateEvent(deps, { id: 'plain', etag: '"0"', title: 'Neu' })), 'google_conflict');
  assert.equal(eventWrites(fake).length, 0, 'a stale etag changes nothing');
  assert.equal(backupFiles(), 0, 'and keeps no copy');
  const done = await updateEvent(deps, { id: 'plain', etag: '"1"', title: 'Zahnarzt (neu)', start: '2027-03-25T11:00' });
  const [write] = eventWrites(fake);
  assert.equal(write!.method, 'PATCH');
  assert.equal(write!.headers['if-match'], '"1"');
  assert.equal(write!.url.searchParams.get('sendUpdates'), 'none');
  const body = JSON.parse(write!.body);
  assert.deepEqual(Object.keys(body).sort(), ['end', 'start', 'summary']);
  assert.deepEqual(body.start, { dateTime: '2027-03-25T11:00:00', timeZone: 'Europe/Berlin', date: null });
  assert.deepEqual(body.end, { dateTime: '2027-03-25T12:00:00', timeZone: 'Europe/Berlin', date: null }, 'the length of one hour is kept');
  assert.equal(done.event.title, 'Zahnarzt (neu)');
  const copy = JSON.parse(readFileSync(done.backup, 'utf8'));
  assert.equal(copy.summary, 'Zahnarzt', 'the OLD state');
  assert.equal(copy.start.dateTime, '2027-03-25T09:00:00+01:00');
  assert.equal(await codeOf(updateEvent(deps, { id: 'plain', etag: '"2"' })), 'google_bad_request', 'nothing to change');
  assert.equal(await codeOf(updateEvent(deps, { id: 'plain', etag: '"1"', title: 'again' })), 'google_conflict', 'the etag moved on');
});

test('update and delete refuse events with other people or another organizer, and read-only calendars', async () => {
  const { fake, deps } = setup();
  const copies = backupFiles();
  for (const id of ['guests', 'foreign']) {
    assert.equal(await codeOf(updateEvent(deps, { id, etag: '"1"', title: 'x' })), 'google_locked', id);
    assert.equal(await codeOf(deleteEvent(deps, { id, etag: '"1"' })), 'google_locked', id);
  }
  assert.equal(await codeOf(deleteEvent(deps, { id: 'h1', etag: '"1"', calendar: 'Feiertage' })), 'google_locked');
  assert.equal(eventWrites(fake).length, 0);
  assert.equal(backupFiles(), copies, 'no copy was made either');
});

test('series: one occurrence by default, the whole series only when asked, a series id alone is refused', async () => {
  const { fake, deps } = setup();
  assert.equal(await codeOf(updateEvent(deps, { id: 'master', etag: '"1"', title: 'Alle' })), 'google_bad_request', 'a series master without whole_series');
  await updateEvent(deps, { id: 'master_20270330', etag: '"1"', start: '2027-03-30T19:00' });
  assert.match(eventWrites(fake)[0]!.url.pathname, /events\/master_20270330$/, 'only this occurrence');
  await updateEvent(deps, { id: 'master_20270330', etag: '"2"', title: 'Sport neu', whole_series: true });
  const second = eventWrites(fake)[1]!;
  assert.match(second.url.pathname, /events\/master$/, 'the series itself');
  assert.equal(second.headers['if-match'], '"1"', 'with the series own etag');
  assert.equal(await codeOf(updateEvent(deps, { id: 'plain', etag: '"1"', title: 'x', whole_series: true })), 'google_bad_request', 'not a series');
});

test('delete: keeps a copy first, then deletes with If-Match; the copy is named in the answer', async () => {
  const { fake, deps } = setup();
  const done = await deleteEvent(deps, { id: 'allday', etag: '"1"' });
  const [write] = eventWrites(fake);
  assert.equal(write!.method, 'DELETE');
  assert.equal(write!.headers['if-match'], '"1"');
  assert.equal(write!.url.searchParams.get('sendUpdates'), 'none');
  assert.equal(done.deleted, true);
  assert.equal(done.was.title, 'Urlaub');
  assert.equal(JSON.parse(readFileSync(done.backup, 'utf8')).id, 'allday');
  assert.equal(fake.state.events.get('primary')!.some((e) => e.id === 'allday'), false);
  assert.equal(await codeOf(deleteEvent(deps, { id: 'allday', etag: '"1"' })), 'google_not_found');
});

test('a copy that cannot be saved stops the change', async () => {
  const { fake, deps } = setup();
  mkdirSync(process.env.TIMON_HOME!, { recursive: true });
  rmSync(BACKUP_ROOT(), { recursive: true, force: true });
  writeFileSync(BACKUP_ROOT(), 'a file where the folder should be');
  assert.equal(await codeOf(updateEvent(deps, { id: 'plain', etag: '"1"', title: 'x' })), 'google_backup_failed');
  assert.equal(await codeOf(deleteEvent(deps, { id: 'plain', etag: '"1"' })), 'google_backup_failed');
  assert.equal(eventWrites(fake).length, 0);
  rmSync(BACKUP_ROOT(), { force: true });
});

test('the oldest of the own copies go when a folder holds too many', async () => {
  const { deps } = setup();
  const dir = join(BACKUP_ROOT(), 'calendar', 'primary');
  const { saveEventBackup, CALENDAR_BACKUPS_MAX } = await import('./backup.js');
  for (let i = 0; i < CALENDAR_BACKUPS_MAX + 3; i += 1) saveEventBackup('primary', `e${i}`, { n: i }, Date.parse('2027-01-01T00:00:00Z') + i * 1000);
  writeFileSync(join(dir, 'notes-from-the-person.txt'), 'not ours');
  saveEventBackup('primary', 'last', { n: 'last' }, Date.parse('2027-02-01T00:00:00Z'));
  const names = readdirSync(dir);
  assert.equal(names.filter((n) => n.endsWith('.json')).length, CALENDAR_BACKUPS_MAX);
  assert.ok(names.includes('notes-from-the-person.txt'), 'a foreign file stays');
  assert.equal(names.some((n) => n.includes('-e0.json')), false, 'the oldest is gone');
  void deps;
});



test('update: switching between all-day and timed clears the other kind of time (Google merges a PATCH)', async () => {
  const { fake, deps } = setup();
  await updateEvent(deps, { id: 'allday', etag: '"1"', start: '2027-04-03T10:00', duration_minutes: 90 });
  const body = JSON.parse(eventWrites(fake)[0]!.body);
  assert.deepEqual(body.start, { dateTime: '2027-04-03T10:00:00', timeZone: 'Europe/Berlin', date: null });
  assert.deepEqual(body.end, { dateTime: '2027-04-03T11:30:00', timeZone: 'Europe/Berlin', date: null });
  const stored = fake.state.events.get('primary')!.find((e) => e.id === 'allday')!;
  assert.deepEqual(stored.start, { dateTime: '2027-04-03T10:00:00', timeZone: 'Europe/Berlin' });
  await updateEvent(deps, { id: 'allday', etag: '"2"', start: '2027-04-04', all_day: true });
  assert.deepEqual(JSON.parse(eventWrites(fake)[1]!.body).start, { date: '2027-04-04', dateTime: null, timeZone: null });
  assert.deepEqual(stored.start, { date: '2027-04-04' });
  assert.deepEqual(stored.end, { date: '2027-04-05' });
  // Without the clearing the stand-in server, like Google, refuses a time with both kinds.
  const raw = await fake.fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/plain`, { method: 'PATCH', headers: { authorization: `Bearer ${fake.state.validToken}` }, body: JSON.stringify({ start: { date: '2027-04-01' } }) });
  assert.equal(raw.status, 400);
});

test('update of a whole series: a start may change the time, never the first day', async () => {
  const { fake, deps } = setup();
  const message = await deps_message(updateEvent(deps, { id: 'master_20270330', etag: '"1"', start: '2027-03-30T19:00', whole_series: true }));
  assert.match(message, /2027-03-23/, 'names the first day of the series');
  assert.match(await deps_message(updateEvent(deps, { id: 'master_20270330', etag: '"1"', start: '2027-03-23T19:00', end: '2027-03-30T20:00', whole_series: true })), /first event/);
  assert.equal(eventWrites(fake).length, 0);
  await updateEvent(deps, { id: 'master_20270330', etag: '"1"', start: '2027-03-23T19:00', whole_series: true });
  const body = JSON.parse(eventWrites(fake)[0]!.body);
  assert.match(eventWrites(fake)[0]!.url.pathname, /events\/master$/);
  assert.equal(body.start.dateTime, '2027-03-23T19:00:00');
  assert.equal(body.end.dateTime, '2027-03-23T20:00:00', 'the length stays');
  await updateEvent(deps, { id: 'master_20270330', etag: '"1"', title: 'Nur Titel', whole_series: true });
  assert.equal(eventWrites(fake).length, 2, 'other fields are not affected');
});

test('list and update show the notes, cut to 1000 characters, and say so', async () => {
  const { fake, deps } = setup();
  const list = fake.state.events.get('primary')!;
  list.find((e) => e.id === 'plain')!.description = 'Kurz';
  list.find((e) => e.id === 'allday')!.description = 'x'.repeat(1500);
  const { events } = await listEvents(deps, { from: '2027-03-22', to: '2027-04-05' });
  const by = Object.fromEntries(events.map((e) => [e.id, e]));
  assert.equal(by.plain!.notes, 'Kurz');
  assert.equal(by.plain!.notesTruncated, false);
  assert.equal(by.allday!.notes.length, 1000);
  assert.equal(by.allday!.notesTruncated, true);
  assert.equal(by.w1!.notes, '');
});

const deps_message = (p: Promise<unknown>): Promise<string> => p.then(() => 'no error', (e) => String((e as Error).message));
