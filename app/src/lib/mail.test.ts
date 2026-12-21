/** The pure helpers of the mail page, and its lines in the briefing. */
import '@/lib/i18n-test-locales';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allOff, ATTACHMENT_MAX_BYTES, badgeText, canPreview, dueText, REST_KINDS, stateTone, tooLarge, unratedNotice, withDone, withDraft, type DraftItem, type MailAttachment, type MailGroup, type MailItem, type MailReply, type RestKind } from './mail.js';
import { structuredLine } from './briefing-lines.js';

const rest = (over: Partial<Record<RestKind, MailGroup>> = {}): MailReply['rest'] =>
  ({ ...Object.fromEntries(REST_KINDS.map((kind) => [kind, { count: 0, items: [] }])), ...over }) as MailReply['rest'];
const mail: MailItem = {
  id: 7, account: 'gmail', from: 'Jo <jo@example.org>', subject: 'Interview', at: 1, snippet: 's', level: 3, group: 'important', badge: 'today', due: '2026-12-20T15:30', dueKind: 'appointment',
  summary: null, needsReply: false, newsletter: false, ratedBy: 'model', doneAt: null,
};
const draft: DraftItem = {
  id: 3, account: 'gmail', to: 'jo@example.org', originalFrom: 'Jo', replyToDiffers: false, fromAddress: 'jo@example.org', subject: 'Re: x', text: 'Yes', excerpt: '', version: 1,
  status: 'draft', reason: null, createdAt: 1, sentAt: null,
};
function reply(over: Partial<MailReply> = {}): MailReply {
  return {
    accounts: [{ id: 'gmail', enabled: true, sendEnabled: false, state: 'ok', checkedAt: 1, readCount: 2, count: 2, important: 0 }],
    drafts: [], sent: [], important: [], rest: rest(), running: false, lastLook: null, ratingAllowed: true, ...over,
  };
}

test('states are quiet, fine or a problem', () => {
  assert.equal(stateTone('ok'), 'ok');
  assert.equal(stateTone('off'), 'quiet');
  assert.equal(stateTone('pending'), 'quiet');
  assert.equal(stateTone('not_signed_in'), 'problem');
});

test('the page says why lines are not rated, and when every mailbox is off', () => {
  assert.equal(unratedNotice(reply()), null);
  const waiting = reply({ rest: rest({ unrated: { count: 2, items: [] } }) });
  assert.equal(unratedNotice(waiting), 'waiting');
  assert.equal(unratedNotice({ ...waiting, ratingAllowed: false }), 'notAllowed');
  assert.equal(allOff(reply()), false);
  assert.equal(allOff(reply({ accounts: [{ id: 'gmail', enabled: false, sendEnabled: false, state: 'off', checkedAt: null, readCount: 0, count: 0, important: 0 }] })), true);
});

test('the briefing shows the mailbox, an important mail and a mailbox that cannot be read', () => {
  const account = structuredLine({ type: 'mail_account', account: 'gmail', state: 'ok', recent: 3, importantCount: 1 });
  assert.match(account.text, /Gmail/);
  const problem = structuredLine({ type: 'mail_account', account: 'hotmail', state: 'not_signed_in', recent: 0, importantCount: 0 });
  assert.match(problem.text, /Hotmail-anmelden\.cmd/);
  const mail = structuredLine({ type: 'mail_important', account: 'contact', from: 'Jo <jo@example.org>', subject: 'Interview', summary: 'Invitation', level: 3, needsReply: true });
  assert.match(mail.text, /Interview/);
  assert.equal(mail.important, true);
  assert.ok(!structuredLine({ type: 'mail_unrated', count: 2 }).text.includes('cockpit.'));
});

test('the page shows a draft with its mailbox and says nothing is sent until the person presses Send', async () => {
  const { t } = await import('./i18n.js');
  assert.match(t('mailPage.rules'), /Send/);
  assert.match(t('mailPage.drafts.hint'), /until you press Send/);
  assert.match(t('mailPage.drafts.reason.send_not_allowed'), /sign in once more/i);
});

test('the chip names the time of today, and a date without a time is no midnight', () => {
  assert.match(badgeText(mail), /^Today .*3:30/);
  assert.equal(badgeText({ badge: 'today', due: '2026-12-20' }), 'Today');
  assert.equal(badgeText({ badge: 'overdue', due: '2026-12-19T10:00' }), 'Overdue');
  assert.equal(badgeText({ badge: null, due: null }), '');
  assert.match(dueText('2026-12-20'), /20/);
  assert.doesNotMatch(dueText('2026-12-20'), /12:00/);
  assert.equal(dueText(null), '');
});

test('an answer leaves the waiting ones the moment it was sent; one that was not sent stays there', () => {
  const before = reply({ drafts: [draft, { ...draft, id: 4 }] });
  const sent = withDraft(before, { ...draft, status: 'sent', sentAt: 5 });
  assert.deepEqual([sent.drafts.map((d) => d.id), sent.sent.map((d) => d.id)], [[4], [3]]);
  const failed = withDraft(before, { ...draft, status: 'failed', reason: 'refused' });
  assert.deepEqual([failed.drafts.map((d) => d.status), failed.sent.length], [['failed', 'draft'], 0]);
});

test('a ticked-off mail goes to "done" at once and can be taken back', () => {
  const done = withDone(reply({ important: [mail] }), mail, true, 9);
  assert.deepEqual([done.important.length, done.rest.done.count, done.rest.done.items[0]!.doneAt, done.rest.done.items[0]!.badge], [0, 1, 9, null]);
  assert.equal(withDone(done, mail, true, 10).rest.done.count, 1, 'twice is once');
  assert.equal(withDone(done, mail, false, 11).rest.done.count, 0);
});

test('every group, every chip and every reason has its words', async () => {
  const { t } = await import('./i18n.js');
  for (const key of [...REST_KINDS.map((k) => `kind.${k}`), ...['security', 'today', 'overdue', 'important'].map((b) => `badge.${b}`), 'full.gone', 'full.cut', 'full.security', 'full.retry', 'done.mark', 'done.back']) {
    assert.ok(!t(`mailPage.${key}`).startsWith('mailPage.'), key);
  }
});

test('the briefing highlights a warning and what is overdue, not every important mail', () => {
  const line = (badge: 'security' | 'today' | 'overdue' | 'important', level: number) =>
    structuredLine({ type: 'mail_important', account: 'gmail', from: 'x', subject: 's', summary: '', level, needsReply: false, badge }).important;
  assert.deepEqual([line('security', 2), line('today', 3), line('overdue', 2), line('important', 2)], [true, true, true, false]);
});

test('the sent line adds no period of its own, so a relative time ending in one is not doubled', async () => {
  const { readFileSync } = await import('node:fs');
  for (const lang of ['de', 'en']) {
    const json = JSON.parse(readFileSync(new URL(`../locales/${lang}/mail.json`, import.meta.url), 'utf8')) as { mailPage: { drafts: { sentAt: string } } };
    assert.ok(!json.mailPage.drafts.sentAt.endsWith('.'), lang);
  }
});

const file = (over: Partial<MailAttachment> = {}): MailAttachment =>
  ({ id: '0', name: 'a.png', size: 1000, type: 'image/png', inline: false, downloadable: true, risky: false, ...over });

test('only a small raster picture is previewed; SVG, web pages, risky and big files are only saved', () => {
  assert.equal(canPreview(file()), true);
  assert.equal(canPreview(file({ type: 'IMAGE/JPEG' })), true);
  assert.equal(canPreview(file({ type: 'image/svg+xml', name: 'a.svg', risky: true })), false);
  assert.equal(canPreview(file({ type: 'text/html' })), false);
  assert.equal(canPreview(file({ type: 'application/pdf' })), false);
  assert.equal(canPreview(file({ downloadable: false })), false);
  assert.equal(canPreview(file({ size: 9 * 1024 * 1024 })), false);
  assert.equal(tooLarge(file({ size: ATTACHMENT_MAX_BYTES + 1 })), true);
  assert.equal(tooLarge(file({ size: ATTACHMENT_MAX_BYTES })), false);
  assert.equal(tooLarge(file({ size: null })), false);
});

test('the attachment words exist in both languages with the same placeholders', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (lang: string) => (JSON.parse(readFileSync(new URL(`../locales/${lang}/mail.json`, import.meta.url), 'utf8')) as { mailPage: { attachments: Record<string, string> } }).mailPage.attachments;
  const [en, de] = [read('en'), read('de')];
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
  for (const key of Object.keys(en)) assert.deepEqual(en[key]!.match(/\{\w+\}/g)?.sort(), de[key]!.match(/\{\w+\}/g)?.sort(), key);
});
