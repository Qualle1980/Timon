/** The pure helpers of the mail page, and its lines in the briefing. */
import '@/lib/i18n-test-locales';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allOff, stateTone, unratedNotice, type MailReply } from './mail.js';
import { structuredLine } from './briefing-lines.js';

const group = { count: 0, items: [] };
function reply(over: Partial<MailReply> = {}): MailReply {
  return {
    accounts: [{ id: 'gmail', enabled: true, sendEnabled: false, state: 'ok', checkedAt: 1, readCount: 2, count: 2, important: 0 }],
    drafts: [], important: [], rest: { newsletter: group, ordinary: group, unrated: group }, running: false, lastLook: null, ratingAllowed: true, ...over,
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
  const waiting = reply({ rest: { newsletter: group, ordinary: group, unrated: { count: 2, items: [] } } });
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
