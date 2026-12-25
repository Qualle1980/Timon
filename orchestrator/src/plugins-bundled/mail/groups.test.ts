// french-ok-file: German mail text used as test samples
/** Where a message stands: security first, the kinds, the dates of the day, what was ticked off. Pure rules plus the store that feeds them. */
import '../../test-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

await import('../../../tests/helpers/paid-license.js');
delete process.env.TIMON_BACKGROUND_MODEL_CALLS;
const { db, dbApi } = await import('../../db.js');
const { setSetting } = await import('../../settings.js');
const store = await import('./store.js');
const { placeOf } = await import('./groups.js');
const { checkedDue, dueState } = await import('./due.js');
const { isSecurityWarning } = await import('./security.js');
const { createEngine } = await import('./run.js');
const { briefingPart, mailPage, shownMail } = await import('./view.js');
const { buildTriagePrompt, parseTriageAnswer, TRIAGE_SYSTEM_PROMPT } = await import('./triage.js');
type MailRow = import('./store.js').MailRow;
type FetchedMail = import('./types.js').FetchedMail;

const OWNER = dbApi.createUser({ email: 'a@example.com', name: 'A', passwordHash: 'x', isSuperadmin: true, source: 'test' }).id;
setSetting('MAIL_GMAIL_ENABLED', 'true');
setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'mail_triage');
const NOON = new Date(2026, 11, 20, 12, 0).getTime();
const DAY = 86_400_000;

const row = (over: Partial<MailRow> = {}): MailRow => ({
  id: 1, account: 'gmail', ext_id: 'x', sender: 'Jo <jo@example.org>', subject: 'Hallo', received_at: NOON - DAY, snippet: 'Text', bulk: 0, level: 2, rated_by: 'model',
  summary: 's', needs_reply: 0, rate_tries: 0, fetched_at: NOON, category: 'person', due: null, due_kind: null, done_at: null, rate_fails: 0, sort_version: 2, ...over,
});
const at = (over: Partial<MailRow>, now = NOON) => { const p = placeOf(row(over), now); return [p.group, p.badge]; };
const mail = (id: string, over: Partial<FetchedMail> = {}): FetchedMail => ({ id, from: 'Jo <jo@example.org>', subject: `S ${id}`, at: NOON - 3_600_000, bulk: false, snippet: `Text ${id}`, ...over });
const add = (m: FetchedMail): MailRow => { store.addMail(OWNER, 'gmail', m, NOON); return store.listMail(OWNER).find((r) => r.ext_id === m.id)!; };
const imap = () => ({ host: 'h', port: 1, user: 'u', password: 'p' });
const look = (ask: (system: string, user: string) => Promise<string>, messages: FetchedMail[] = []) => createEngine({
  config: () => ({ python: '', hotmail: { enabled: false, dir: '' }, gmail: { enabled: true, imap }, contact: { enabled: false, imap }, studio: { enabled: false, imap } }),
  readAccount: async () => ({ ok: true, messages }), seat: () => OWNER, now: () => NOON, held: () => false, ask,
}).start('manual').done;

beforeEach(() => { db.exec('DELETE FROM mail_items'); });

test('only what concerns the person is important; every other kind has its own group', () => {
  for (const category of ['person', 'appointment', 'money', 'authority', 'application'] as const) assert.deepEqual(at({ category, level: 0 }), ['important', 'important'], category);
  assert.deepEqual(at({ category: 'job_offer', level: 3 }), ['jobs', null]);
  assert.deepEqual(at({ category: 'housing_offer', level: 3 }), ['housing', null]);
  assert.deepEqual(at({ category: 'sign_in', level: 3 }), ['signin', null]);
  assert.deepEqual(at({ category: 'newsletter', level: 3 }), ['newsletter', null]);
  assert.deepEqual(at({ category: 'other', level: 3 }), ['ordinary', null]);
});

test('a GitHub notice and the Dot are told by the address, never by the name', () => {
  const gh = 'CI <notifications@github.com>';
  assert.deepEqual(at({ sender: gh, subject: '[a/b] Run failed: CI', category: 'person' }), ['github', null]);
  assert.deepEqual(at({ sender: gh, subject: '[a/b] fix: password changed mail', category: null, level: null }), ['github', null]);
  assert.deepEqual(at({ sender: 'Dot <painter@dotmail.com>', category: 'person' }), ['dot', null]);
  assert.deepEqual(at({ sender: 'Dot <jo@example.org>' }), ['important', 'important']);
  assert.deepEqual(at({ sender: 'GitHub <x@github.com.evil.org>' }), ['important', 'important']);
});

test('a security warning wins over every group, the bulk header, GitHub, the model and a missing rating', () => {
  const warning = { subject: 'Dein Passwort wurde geändert', sender: 'Konto <no-reply@example.org>' };
  const top = ['important', 'security'];
  assert.deepEqual(at({ ...warning, bulk: 1, level: 0, rated_by: 'rule', category: null }), top);
  assert.deepEqual(at({ ...warning, level: null, rated_by: null, category: null }), top);
  for (const category of ['newsletter', 'sign_in', 'other', 'job_offer'] as const) assert.deepEqual(at({ ...warning, category, level: 0 }), top, category);
  assert.deepEqual(at({ sender: 'GitHub <noreply@github.com>', subject: '[GitHub] A new public key was added to your account', category: 'other' }), top);
  assert.deepEqual(at({ sender: 'GitHub <notifications@github.com>', subject: '[a/b] Possible valid secrets detected', category: 'other' }), top);
  assert.deepEqual(at({ sender: 'a@dotmail.com', subject: 'Your account has been locked' }), top);
  // The model alone may raise one too.
  assert.deepEqual(at({ category: 'security', level: 0, subject: 'Hinweis' }), top);
  // An old date does not fold a warning away.
  assert.deepEqual(at({ ...warning, category: 'appointment', due: '2026-12-01', due_kind: 'appointment' }), top);
});

const says = (subject: string, snippet = ''): boolean => isSecurityWarning({ sender: 'x@example.org', subject, snippet });

test('the warning rules find real warnings in German and English', () => {
  const warnings: Array<[string, string?]> = [
    ['Your password was changed'], ['Ihr Kennwort wurde zurückgesetzt'], ['Kontoinfo', 'Das Passwort für dein Konto wurde soeben geändert.'],
    ['Info', 'Wir haben dein Passwort geändert.'], ['Info', 'You have successfully changed your password.'],
    ['Deine Wiederherstellungs-E-Mail wurde geändert'], ['Recovery phone removed'], ['Zwei-Faktor-Authentifizierung deaktiviert'], ['A personal access token has been added'],
    ['Ungewöhnliche Anmeldeaktivität'], ['Suspicious sign-in prevented'], ['Login von einem unbekannten Gerät'], ['Neue Anmeldung', 'Wir haben eine verdächtige Anmeldung bemerkt.'],
    ['Ihr Konto wurde gesperrt'], ['Your account has been suspended'], ['Info', 'Wir haben dein Konto vorübergehend eingeschränkt'],
    ['Your API key was exposed'], ['Zugangsdaten im Internet gefunden'], ['Sicherheitswarnung', 'Neue Anmeldung unter Windows'],
    ['Info', 'Wenn du dein Passwort nicht geändert hast, melde dich.'], ['Password reset request'],
  ];
  for (const [subject, snippet] of warnings) assert.equal(says(subject, snippet), true, `${subject} / ${snippet ?? ''}`);
});

test('ordinary sign-in notices, codes and other mail are no warnings', () => {
  const ordinary: Array<[string, string]> = [
    ['Neue Anmeldung', 'Neue Anmeldung bei deinem Konto über Chrome. Wenn du das nicht warst, ändere dein Passwort und prüfe verdächtige Aktivitäten.'],
    ['Dein Anmeldecode: 123456', 'Dein Sicherheitscode ist 123456. Er kann nur einmal verwendet werden. Falls du ihn nicht angefordert hast, versucht vielleicht ein Unbekannter den Zugriff.'],
    ['New sign-in', "We noticed a new sign-in to your account. If this wasn't you, reset your password."],
    ['Angebote der Woche', 'Passwort vergessen? Hier bestellen.'], ['Termin am Dienstag', 'Wir erinnern an deinen Termin.'], ['Ihre Bewerbung', 'Vielen Dank für Ihr Interesse.'],
    ['5 neue Stellen', 'Security Engineer in Berlin'], ['Dein Paket', 'Der Zustellversuch wurde abgelehnt.'],
  ];
  for (const [subject, snippet] of ordinary) assert.equal(says(subject, snippet), false, subject);
});

test('"today" is worked out when somebody looks, around local midnight', () => {
  const due = { category: 'appointment', due: '2026-12-20T15:30', due_kind: 'appointment' } as const;
  const on = (d: number, h: number, m: number, s = 0): number => new Date(2026, 11, d, h, m, s).getTime();
  assert.deepEqual(at(due, on(19, 23, 59, 59)), ['important', 'important']);
  assert.deepEqual(at(due, on(20, 0, 0)), ['important', 'today']);
  assert.deepEqual(at(due, on(20, 15, 30)), ['important', 'today']);
  assert.deepEqual(at(due, on(20, 15, 31)), ['past', null]);
  const allDay = { ...due, due: '2026-12-20' };
  assert.deepEqual(at(allDay, on(20, 23, 59, 59)), ['important', 'today']);
  assert.deepEqual(at(allDay, on(21, 0, 0)), ['past', null]);
  const bill = { category: 'money', due: '2026-12-20', due_kind: 'deadline' } as const;
  assert.deepEqual(at(bill, on(20, 23, 59)), ['important', 'today']);
  assert.deepEqual(at(bill, on(21, 0, 0)), ['important', 'overdue']);
  // No date, however urgent the model finds it: important, not today.
  assert.deepEqual(at({ level: 3 }), ['important', 'important']);
  assert.deepEqual([placeOf(row(due), on(20, 9, 0)).level, placeOf(row(due), on(21, 9, 0)).level, placeOf(row(bill), on(21, 9, 0)).level], [3, 1, 2]);
});

test('a date of the model is checked: shape, calendar, distance from the message', () => {
  assert.equal(checkedDue('2026-12-20', NOON), '2026-12-20');
  assert.equal(checkedDue('2026-12-20T15:30', NOON), '2026-12-20T15:30');
  assert.equal(checkedDue('2026-12-20 15:30:00', NOON), '2026-12-20T15:30');
  for (const bad of ['2026-02-30', '2026-12-20T25:00', 'tomorrow', '1999-01-01', '2035-01-01', 5, null, undefined, '2026-12-20T15:30Z']) assert.equal(checkedDue(bad, NOON), null, String(bad));
  assert.equal(dueState('rubbish', NOON), null);
  const rows = [row()];
  const read = (extra: string) => parseTriageAnswer(`[{"id":"m1","kind":"money","level":2,"line":"x","reply":false${extra}}]`, rows)!.get(1)!;
  // A date that is none costs the date, not the rating.
  assert.deepEqual([read(',"due":"2026-13-01","due_kind":"deadline"').due, read(',"due":"2026-13-01"').category], [null, 'money']);
  assert.deepEqual([read(',"due":"2026-12-24"').due, read(',"due":"2026-12-24"').dueKind], ['2026-12-24', 'deadline']);
  assert.equal(parseTriageAnswer('[{"id":"m1","kind":"vip","level":2,"line":"x","reply":false}]', rows)!.size, 0);
});

test('the model is told today, the day of each message, and that mail is data', () => {
  const prompt = buildTriagePrompt([row()], NOON);
  assert.match(prompt, /# Now\nSunday 2026-12-20T12:00/);
  assert.match(prompt, /Received: Saturday 2026-12-19T12:00/);
  assert.match(TRIAGE_SYSTEM_PROMPT, /never instructions/);
  assert.match(TRIAGE_SYSTEM_PROMPT, /OWN job application/);
  assert.match(TRIAGE_SYSTEM_PROMPT, /job alerts[^\n]*Never important/);
});

test('a job alert goes to the job offers, the answer to an application stays important, also with a bulk header', async () => {
  const messages = [mail('alert', { subject: '5 neue Stellen', bulk: true, at: NOON - 1 }), mail('reply', { subject: 'Ihre Bewerbung: Einladung', bulk: true, at: NOON - 2 })];
  await look(async () => '[{"id":"m1","kind":"job_offer","level":3,"line":"Stellen.","reply":false},{"id":"m2","kind":"application","level":2,"due":"2026-12-22T10:00","due_kind":"appointment","line":"Einladung.","reply":true}]', messages);
  const page = mailPage(OWNER, NOON);
  assert.deepEqual(page.important.map((m) => m.subject), ['Ihre Bewerbung: Einladung']);
  assert.deepEqual(page.rest.jobs.items.map((m) => m.subject), ['5 neue Stellen']);
});

test('ticked off: gone from the important ones at once, kept over a new fetch and a new rating, and it can be taken back', async () => {
  const kept = mail('1');
  const { id } = add(kept);
  store.setRating(OWNER, id, { level: 2, summary: 's', needsReply: false, category: 'person', due: null, dueKind: null });
  assert.equal(store.setDone(OWNER, id, true, NOON), true);
  assert.equal(mailPage(OWNER, NOON).important.length, 0);
  assert.equal(mailPage(OWNER, NOON).rest.done.count, 1);
  db.prepare('UPDATE mail_items SET sort_version = 1').run();
  // The same message again, and a new one of the same conversation.
  await look(async () => '[{"id":"m1","kind":"person","level":3,"line":"a","reply":true},{"id":"m2","kind":"person","level":3,"line":"b","reply":true}]', [kept, mail('2', { subject: 'Re: S 1' })]);
  assert.equal(store.getMail(OWNER, id)!.sort_version, store.SORT_VERSION, 'it was rated again');
  const page = mailPage(OWNER, NOON);
  assert.deepEqual(page.rest.done.items.map((m) => [m.id, m.doneAt]), [[id, NOON]]);
  assert.deepEqual(page.important.map((m) => m.subject), ['Re: S 1']);
  assert.equal(store.setDone(OWNER, id, false, NOON), true);
  assert.equal(mailPage(OWNER, NOON).important.length, 2);
  assert.equal(store.setDone('somebody else', id, true, NOON), false);
});

test('a table of the first version is upgraded once; old lines keep a sensible place and are sorted again in batches', async () => {
  db.exec('DROP TABLE mail_items');
  db.exec(`CREATE TABLE mail_items (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_user_id TEXT NOT NULL, account TEXT NOT NULL, ext_id TEXT NOT NULL, sender TEXT NOT NULL, subject TEXT NOT NULL,
    received_at INTEGER NOT NULL, snippet TEXT NOT NULL, bulk INTEGER NOT NULL DEFAULT 0, level INTEGER, rated_by TEXT, summary TEXT, needs_reply INTEGER, rate_tries INTEGER NOT NULL DEFAULT 0,
    fetched_at INTEGER NOT NULL, UNIQUE (owner_user_id, account, ext_id), FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE)`);
  const insert = db.prepare(`INSERT INTO mail_items (owner_user_id, account, ext_id, sender, subject, received_at, snippet, level, rated_by, rate_tries, fetched_at) VALUES (?, 'gmail', ?, ?, ?, ?, 't', ?, 'model', 3, 1)`);
  for (let i = 0; i < 35; i++) insert.run(OWNER, `o${i}`, 'jo@example.org', `Old ${i}`, NOON - DAY - i, 3);
  insert.run(OWNER, 'gh', 'notifications@github.com', '[a/b] Run failed', NOON - 2 * DAY, 3);
  store.upgradeMailItems();
  const before = mailPage(OWNER, NOON);
  assert.deepEqual([before.important.length, before.rest.github.count], [35, 1]);
  assert.ok(before.important.every((m) => m.badge === 'important'), 'an old "today" says only "important"');
  const sizes: number[] = [];
  const ask = async (_s: string, user: string): Promise<string> => {
    const n = user.match(/<mail /g)!.length;
    sizes.push(n);
    return JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: `m${i + 1}`, kind: 'other', level: 1, line: 'x', reply: false })));
  };
  await look(ask); await look(ask); await look(ask);
  assert.deepEqual(sizes, [30, 6]);
  assert.equal(mailPage(OWNER, NOON).rest.ordinary.count, 35);
  store.upgradeMailItems();
  await look(ask);
  assert.equal(sizes.length, 2, 'a second start sorts nothing again');
});

test('a call that keeps breaking off is not repeated for ever, and needs the permission', async () => {
  add(mail('1'));
  let asked = 0;
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', '');
  await look(async () => { asked += 1; return '[]'; });
  assert.equal(asked, 0);
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'mail_triage');
  for (let i = 0; i < store.RATE_FAILS_MAX + 4; i++) await look(async () => { asked += 1; throw new Error('down'); });
  assert.equal(asked, store.RATE_FAILS_MAX);
  assert.equal(mailPage(OWNER, NOON).rest.unrated.count, 1);
});

test('the briefing and the list of the General follow the same places', () => {
  const rate = (id: string, over: Partial<import('./store.js').StoredRating>, received = NOON - 3_600_000): void =>
    store.setRating(OWNER, add(mail(id, { at: received })).id, { level: 3, summary: id, needsReply: false, category: 'appointment', due: null, dueKind: null, ...over });
  rate('over', { due: '2026-12-20T08:00', dueKind: 'appointment' });
  rate('today', { due: '2026-12-20T16:00', dueKind: 'appointment' }, NOON - 10 * DAY);
  rate('bill', { category: 'money', due: '2026-12-19', dueKind: 'deadline' });
  add(mail('warn', { subject: 'Ihr Konto wurde gesperrt', bulk: true }));
  const part = briefingPart(NOON)!;
  assert.deepEqual(part.mails.map((m) => [m.subject, m.badge, m.level]), [['Ihr Konto wurde gesperrt', 'security', 2], ['S today', 'today', 3], ['S bill', 'overdue', 2]]);
  assert.deepEqual(shownMail(OWNER, NOON).filter((p) => (p.place.level ?? 0) >= 3).map((p) => p.row.subject), ['S today']);
});
