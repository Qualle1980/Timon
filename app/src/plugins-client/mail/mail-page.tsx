'use client';

/**
 * The mail page: the answers waiting for the person first, then the state of each mailbox, the important lines and the
 * rest folded by kind with numbers. Nothing here deletes, moves or marks mail; an answer is sent only by the Send button,
 * with the version of the text that is on the screen. Senders, subjects, lines and drafts are foreign or model-written
 * text and are only ever painted as text.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { responseErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { formatRelativeTime } from '@/lib/intl';
import { allOff, REST_KINDS, stateText, stateTone, unratedNotice, type DraftItem, type MailAccountView, type MailItem, type MailReply } from '@/lib/mail';
import { cn } from '@/lib/utils';

const POLL_MS = 4_000;

function Account({ account }: { account: MailAccountView }) {
  const tone = stateTone(account.state);
  return (
    <li className="flex flex-col gap-0.5 rounded-xl bg-card px-4 py-3">
      <span className="text-[13px] font-medium">{t(`mailPage.account.${account.id}`)}</span>
      <span className={cn('text-[12px]', tone === 'problem' ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground')}>
        {stateText(account, account.checkedAt ? formatRelativeTime(account.checkedAt) : '')}
      </span>
      {account.enabled ? (
        <span className="text-[12px] text-muted-foreground">{t('mailPage.counts', { count: account.count, important: account.important })}</span>
      ) : null}
    </li>
  );
}

function Line({ mail, highlighted = false }: { mail: MailItem; highlighted?: boolean }) {
  return (
    <li className={cn('flex flex-col gap-1 rounded-xl px-4 py-3', highlighted ? 'bg-primary/5' : 'bg-card')}>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="break-words text-[14px] font-medium">{mail.subject || t('mailPage.noSubject')}</p>
          <p className="break-words text-[12px] text-muted-foreground">
            {[t(`mailPage.account.${mail.account}`), mail.from || t('mailPage.noSender'), formatRelativeTime(mail.at)].join(' · ')}
          </p>
        </div>
        {mail.level !== null ? (
          <span className="flex-none rounded-md bg-muted px-2 py-0.5 text-[12px] font-semibold">{t(`mailPage.level.${mail.level}`)}</span>
        ) : null}
      </div>
      {mail.summary ? <p className="break-words text-[13px]">{mail.summary}</p> : null}
      {mail.needsReply ? <p className="text-[12px] font-medium text-primary">{t('mailPage.needsReply')}</p> : null}
      {mail.snippet ? <p className="line-clamp-2 break-words text-[12px] text-muted-foreground">{mail.snippet}</p> : null}
    </li>
  );
}

function Draft({ draft, sendEnabled, onChanged }: { draft: DraftItem; sendEnabled: boolean; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(draft.text);
  const [busy, setBusy] = useState(false);
  const waiting = draft.status === 'draft' || draft.status === 'failed';

  const run = useCallback(async (request: () => Promise<Response>) => {
    setBusy(true);
    try {
      const res = await request();
      if (!res.ok) toast.error(await responseErrorMessage(res));
      return res;
    } catch {
      toast.error(t('mailPage.unreachable'));
      return null;
    } finally {
      setBusy(false);
      await onChanged();
    }
  }, [onChanged]);

  const json = { 'content-type': 'application/json' };
  const url = `/api/ui/mail/drafts/${draft.id}`;
  const send = () => { void run(() => fetch(`${url}/send`, { method: 'POST', headers: json, body: JSON.stringify({ version: draft.version }) })); };
  const discard = () => { void run(() => fetch(url, { method: 'DELETE' })); };
  const save = async () => {
    const res = await run(() => fetch(url, { method: 'PATCH', headers: json, body: JSON.stringify({ version: draft.version, text }) }));
    if (res?.ok) setEditing(false);
  };

  return (
    <li className="flex flex-col gap-2 rounded-xl bg-primary/5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto break-words text-[13px] font-medium">{t('mailPage.drafts.answerTo', { from: draft.originalFrom || t('mailPage.noSender') })}</p>
        <span className="flex-none rounded-md bg-muted px-2 py-0.5 text-[12px] font-semibold">{t(`mailPage.drafts.status.${draft.status}`)}</span>
      </div>
      <p className="text-[12px] text-muted-foreground">{t('mailPage.drafts.mailbox', { account: t(`mailPage.account.${draft.account}`) })}</p>
      <p className="break-words text-[13px]">{t('mailPage.drafts.to', { to: draft.to })}</p>
      <p className="break-words text-[13px]">{t('mailPage.drafts.subject', { subject: draft.subject })}</p>
      {draft.replyToDiffers ? (
        <p className="rounded-lg bg-amber-500/15 px-3 py-2 text-[12px] font-medium">{t('mailPage.drafts.replyToDiffers', { to: draft.to, from: draft.fromAddress })}</p>
      ) : null}
      {editing ? (
        <textarea
          className="min-h-32 w-full rounded-lg bg-background px-3 py-2 text-[13px]"
          value={text}
          maxLength={5000}
          onChange={(event) => setText(event.target.value)}
          aria-label={t('mailPage.drafts.change')}
        />
      ) : (
        <p className="whitespace-pre-wrap break-words rounded-lg bg-background px-3 py-2 text-[13px]">{draft.text}</p>
      )}
      {draft.excerpt ? (
        <p className="line-clamp-2 break-words text-[12px] text-muted-foreground">{t('mailPage.drafts.original')}: {draft.excerpt}</p>
      ) : null}
      {draft.status === 'unclear' ? <p className="rounded-lg bg-amber-500/15 px-3 py-2 text-[12px]">{t('mailPage.drafts.unclear')}</p> : null}
      {draft.status === 'failed' && draft.reason ? (
        <p className="rounded-lg bg-amber-500/15 px-3 py-2 text-[12px]">{t('mailPage.drafts.failedNote', { reason: t(`mailPage.drafts.reason.${draft.reason}`) })}</p>
      ) : null}
      {draft.status === 'sent' && draft.sentAt ? <p className="text-[12px] text-muted-foreground">{t('mailPage.drafts.sentAt', { when: formatRelativeTime(draft.sentAt) })}</p> : null}
      {waiting && !sendEnabled ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t('mailPage.drafts.sendOff')}</p> : null}
      <div className="flex flex-wrap gap-2">
        {waiting && editing ? (
          <>
            <Button size="sm" disabled={busy || !text.trim()} onClick={() => { void save(); }}>{t('mailPage.drafts.save')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setText(draft.text); }}>{t('mailPage.drafts.cancel')}</Button>
          </>
        ) : null}
        {waiting && !editing ? (
          <>
            <Button size="sm" disabled={busy} onClick={send}>{busy ? t('mailPage.drafts.sending') : t('mailPage.drafts.send')}</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => { setText(draft.text); setEditing(true); }}>{t('mailPage.drafts.change')}</Button>
          </>
        ) : null}
        {draft.status !== 'sending' && !editing ? <Button size="sm" variant="ghost" disabled={busy} onClick={discard}>{t('mailPage.drafts.discard')}</Button> : null}
      </div>
    </li>
  );
}

export function MailPage() {
  const [reply, setReply] = useState<MailReply | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/ui/mail', { cache: 'no-store' });
      if (!res.ok) { setFailed(true); return; }
      setReply((await res.json()) as MailReply);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);

  useEffect(() => { void load(); }, [load]);
  const running = reply?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/ui/mail/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!res.ok) { toast.error(await responseErrorMessage(res)); return; }
      await load();
    } catch {
      toast.error(t('mailPage.unreachable'));
    } finally { setBusy(false); }
  }, [load]);

  if (!reply) {
    return <p className="p-6 text-center text-[13px] text-muted-foreground">{failed ? t('mailPage.unreachable') : t('common.loading')}</p>;
  }

  const notice = unratedNotice(reply);
  return (
    <div className="h-full min-h-0 overflow-auto bg-background">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-5">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="mr-auto text-base font-semibold">{t('mailPage.title')}</h1>
            <Button size="sm" disabled={busy || running || allOff(reply)} onClick={() => { void refresh(); }}>
              {running ? t('mailPage.refreshing') : t('mailPage.refresh')}
            </Button>
          </div>
          <p className="text-[12px] text-muted-foreground">{t('mailPage.rules')}</p>
          {failed ? <p className="text-[12px] text-destructive">{t('mailPage.unreachable')}</p> : null}
          {allOff(reply) ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t('mailPage.allOff')}</p> : null}
        </header>

        {reply.drafts.length > 0 ? (
          <section aria-labelledby="mail-drafts" className="flex flex-col gap-3">
            <h2 id="mail-drafts" className="text-sm font-semibold">{t('mailPage.drafts.title')}</h2>
            <p className="text-[12px] text-muted-foreground">{t('mailPage.drafts.hint')}</p>
            <ul className="flex flex-col gap-3">
              {reply.drafts.map((draft) => (
                <Draft key={`${draft.id}-${draft.version}-${draft.status}`} draft={draft} sendEnabled={reply.accounts.find((a) => a.id === draft.account)?.sendEnabled ?? false} onChanged={load} />
              ))}
            </ul>
          </section>
        ) : null}

        <ul className="grid gap-3 sm:grid-cols-3">
          {reply.accounts.map((account) => <Account key={account.id} account={account} />)}
        </ul>

        <section aria-labelledby="mail-important" className="flex flex-col gap-3">
          <h2 id="mail-important" className="text-sm font-semibold">{t('mailPage.important')}</h2>
          {reply.important.length === 0 ? <p className="rounded-xl bg-card px-4 py-3 text-[13px] text-muted-foreground">{t('mailPage.noImportant')}</p> : null}
          <ul className="flex flex-col gap-3">
            {reply.important.map((mail) => <Line key={mail.id} mail={mail} highlighted />)}
          </ul>
        </section>

        <section aria-labelledby="mail-rest" className="flex flex-col gap-3">
          <h2 id="mail-rest" className="text-sm font-semibold">{t('mailPage.rest')}</h2>
          {notice ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t(`mailPage.unratedWhy.${notice}`)}</p> : null}
          {REST_KINDS.map((kind) => (
            <details key={kind} className="rounded-xl bg-card px-4 py-3">
              <summary className="cursor-pointer text-[13px] font-medium">
                {t(`mailPage.kind.${kind}`)} <span className="tabular-nums text-muted-foreground">{reply.rest[kind].count}</span>
              </summary>
              <ul className="mt-3 flex flex-col gap-2">
                {reply.rest[kind].items.map((mail) => <Line key={mail.id} mail={mail} />)}
              </ul>
            </details>
          ))}
          <p className="text-[12px] text-muted-foreground">{t('mailPage.foreign')}</p>
        </section>
      </div>
    </div>
  );
}
