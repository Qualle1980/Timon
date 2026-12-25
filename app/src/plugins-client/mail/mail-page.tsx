'use client';

/**
 * The mail page: the important lines first, then the answers waiting for the person, the rest folded by kind with
 * numbers, and the state of each mailbox. A click on a line opens the whole mail, fetched from the mailbox for that view.
 * Nothing here deletes, moves or marks mail; "done" is remembered in Timon only. An answer is sent only by the Send
 * button, with the version of the text that is on the screen. Senders, subjects, texts and drafts are foreign or
 * model-written and are only ever painted as text: no HTML, no picture, no link. The one exception is a small picture
 * the person asks to see from the attachments; a file is otherwise only saved, never opened.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Download, Image as ImageIcon, Paperclip } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { responseErrorMessage } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { formatBytes, formatDateTime, formatRelativeTime } from '@/lib/intl';
import {
  allOff, badgeText, canPreview, dueText, PREVIEW_TYPES, REST_KINDS, stateText, stateTone, tooLarge, unratedNotice, withDone, withDraft,
  type AttachmentList, type DraftItem, type FullMail, type MailAccountView, type MailBadge, type MailAttachment, type MailItem, type MailReply, type RestKind,
} from '@/lib/mail';
import { cn } from '@/lib/utils';

const POLL_MS = 4_000;
/** "Today" and "over" change while the page stands open: it looks again this often, and when it comes back into view. */
const CLOCK_MS = 60_000;
const JSON_HEADERS = { 'content-type': 'application/json' };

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

const BADGE_STYLE: Readonly<Record<MailBadge, string>> = {
  security: 'bg-red-500/20 text-red-700 dark:text-red-300',
  today: 'bg-primary/15 text-primary',
  overdue: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  important: 'bg-muted text-muted-foreground',
};

/** The whole mail. Mounted only while its line is open, so closing it forgets the text. */
function FullText({ mail }: { mail: MailItem }) {
  const [full, setFull] = useState<FullMail | 'unreachable' | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const stop = new AbortController();
    setFull(null);
    fetch(`/api/ui/mail/items/${mail.id}/text`, { cache: 'no-store', signal: stop.signal })
      .then(async (res): Promise<FullMail | 'unreachable'> => {
        if (res.ok) return (await res.json()) as FullMail;
        return res.status === 404 ? { ok: false, problem: 'message_gone' } : 'unreachable';
      })
      .catch((): 'unreachable' => 'unreachable')
      .then((answer) => { if (!stop.signal.aborted) setFull(answer); });
    return () => stop.abort();
  }, [mail.id, attempt]);

  const due = dueText(mail.due);
  const from = full !== null && full !== 'unreachable' && full.ok ? full.from : mail.from;
  const to = full !== null && full !== 'unreachable' && full.ok ? full.to : [];
  return (
    <div className="flex flex-col gap-3 px-4 pb-4 pt-1">
      <div className="flex flex-col gap-0.5 break-words text-[12px] text-muted-foreground">
        <span>{t('mailPage.full.from', { from: from || t('mailPage.noSender') })}</span>
        {to.length > 0 ? <span>{t('mailPage.full.to', { to: to.join(', ') })}</span> : null}
        <span>{t('mailPage.full.at', { when: formatDateTime(mail.at, { dateStyle: 'medium', timeStyle: 'short' }) })}</span>
        {due ? <span>{t('mailPage.full.due', { when: due })}</span> : null}
      </div>
      <div aria-live="polite" aria-busy={full === null} className="flex flex-col gap-3">
        <FullBody mail={mail} full={full} onRetry={() => setAttempt((n) => n + 1)} />
      </div>
      <Attachments mail={mail} />
    </div>
  );
}

type FileState = { phase: 'idle' | 'confirm' | 'busy'; error: string | null; preview: string | 'none' | null };

/** One file. Saving fetches it from the mailbox for this click only; nothing is opened or run, and a risky kind asks first. */
function AttachmentRow({ mail, file }: { mail: MailItem; file: MailAttachment }) {
  const [state, setState] = useState<FileState>({ phase: 'idle', error: null, preview: null });
  const url = `/api/ui/mail/items/${mail.id}/attachments/${encodeURIComponent(file.id)}`;
  const warning = file.risky ? t('mailPage.attachments.warnRisky', { name: file.name }) : mail.badge === 'security' ? t('mailPage.attachments.warnSecurity') : null;
  const previewUrl = state.preview !== null && state.preview !== 'none' ? state.preview : null;
  // A picture's object URL is only a handle on bytes held by this page: let it go when the picture or the mail is closed.
  useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

  const fetchBlob = async (): Promise<{ blob: Blob; type: string } | string> => {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return await responseErrorMessage(res);
      return { blob: await res.blob(), type: (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase() };
    } catch {
      return t('mailPage.unreachable');
    }
  };

  const save = async () => {
    setState((s) => ({ ...s, phase: 'busy', error: null }));
    const got = await fetchBlob();
    if (typeof got === 'string') { setState((s) => ({ ...s, phase: 'idle', error: got })); return; }
    // The browser or the desktop app's own save step takes it from here; the link is gone a moment later.
    const link = document.createElement('a');
    const href = URL.createObjectURL(got.blob);
    link.href = href;
    link.download = file.name;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
    setState((s) => ({ ...s, phase: 'idle' }));
  };

  const showPreview = async () => {
    setState((s) => ({ ...s, phase: 'busy', error: null }));
    const got = await fetchBlob();
    if (typeof got === 'string') { setState((s) => ({ ...s, phase: 'idle', error: got })); return; }
    // The daemon gives a picture type only for bytes it recognised; anything else is saved, never shown.
    const ok = (PREVIEW_TYPES as readonly string[]).includes(got.type);
    setState((s) => ({ ...s, phase: 'idle', preview: ok ? URL.createObjectURL(got.blob) : 'none' }));
  };

  const busy = state.phase === 'busy';
  return (
    <li className="flex flex-col gap-2 rounded-lg bg-background px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-medium [overflow-wrap:anywhere]">{file.name}</p>
          <p className="text-[12px] text-muted-foreground">
            {[file.type || null, file.size === null ? t('mailPage.attachments.unknownSize') : formatBytes(file.size), file.inline ? t('mailPage.attachments.inline') : null]
              .filter(Boolean).join(' \u00b7 ')}
          </p>
        </div>
        {file.downloadable && !tooLarge(file) ? (
          <div className="flex flex-wrap gap-2">
            {canPreview(file) && !previewUrl ? (
              <Button size="sm" variant="secondary" className="max-sm:min-h-11" disabled={busy} aria-label={t('mailPage.attachments.previewFile', { name: file.name })} onClick={() => { void showPreview(); }}>
                <ImageIcon aria-hidden className="size-4" />{t('mailPage.attachments.preview')}
              </Button>
            ) : null}
            <Button
              size="sm" variant="secondary" className="max-sm:min-h-11" disabled={busy || state.phase === 'confirm'} aria-label={t('mailPage.attachments.saveFile', { name: file.name })}
              onClick={() => { if (warning) setState((s) => ({ ...s, phase: 'confirm' })); else void save(); }}
            >
              <Download aria-hidden className="size-4" />{busy ? t('mailPage.attachments.saving') : t('mailPage.attachments.save')}
            </Button>
          </div>
        ) : null}
      </div>
      {!file.downloadable ? <p className="text-[12px] text-muted-foreground">{t('mailPage.attachments.noContent')}</p> : null}
      {file.downloadable && tooLarge(file) ? <p className="rounded-lg bg-amber-500/15 px-3 py-2 text-[12px]">{t('mailPage.attachments.tooLarge')}</p> : null}
      {state.phase === 'confirm' && warning ? (
        <div role="alert" className="flex flex-col items-start gap-2 rounded-lg bg-red-500/15 px-3 py-2">
          <p className="text-[13px] font-medium [overflow-wrap:anywhere]">{warning}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="max-sm:min-h-11" onClick={() => { void save(); }}>{t('mailPage.attachments.confirm')}</Button>
            <Button size="sm" variant="ghost" className="max-sm:min-h-11" onClick={() => setState((s) => ({ ...s, phase: 'idle' }))}>{t('mailPage.attachments.cancel')}</Button>
          </div>
        </div>
      ) : null}
      {state.error ? <p role="status" className="rounded-lg bg-amber-500/15 px-3 py-2 text-[12px] [overflow-wrap:anywhere]">{state.error}</p> : null}
      {state.preview === 'none' ? <p role="status" className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t('mailPage.attachments.previewNone')}</p> : null}
      {previewUrl ? (
        <div className="flex flex-col items-start gap-2">
          {/* eslint-disable-next-line @next/next/no-img-element -- bytes the person asked for, held in this page only */}
          <img src={previewUrl} alt={file.name} className="max-h-80 max-w-full rounded-lg bg-muted object-contain" />
          <Button size="sm" variant="ghost" className="max-sm:min-h-11" onClick={() => setState((s) => ({ ...s, preview: null }))}>{t('mailPage.attachments.previewClose')}</Button>
        </div>
      ) : null}
    </li>
  );
}

/** The files of the open mail, asked for when the mail is opened and forgotten when it is closed. */
function Attachments({ mail }: { mail: MailItem }) {
  const [list, setList] = useState<AttachmentList | 'unreachable' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    setList(null);
    fetch(`/api/ui/mail/items/${mail.id}/attachments`, { cache: 'no-store', signal: stop.signal })
      .then(async (res): Promise<AttachmentList | 'unreachable'> => (res.ok ? ((await res.json()) as AttachmentList) : res.status === 404 ? { ok: false, problem: 'message_gone' } : 'unreachable'))
      .catch((): 'unreachable' => 'unreachable')
      .then((answer) => { if (!stop.signal.aborted) setList(answer); });
    return () => stop.abort();
  }, [mail.id, attempt]);

  if (list === null) return <p aria-live="polite" className="text-[12px] text-muted-foreground">{t('mailPage.attachments.loading')}</p>;
  if (list !== 'unreachable' && list.ok) {
    if (list.attachments.length === 0) return null;
    return (
      <section aria-label={t('mailPage.attachments.title', { count: list.attachments.length })} className="flex flex-col gap-2">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold"><Paperclip aria-hidden className="size-4" />{t('mailPage.attachments.title', { count: list.attachments.length })}</h3>
        <ul className="flex flex-col gap-2">{list.attachments.map((file) => <AttachmentRow key={file.id} mail={mail} file={file} />)}</ul>
      </section>
    );
  }
  // A mail that is gone already says so above; the text is the place for that.
  if (list !== 'unreachable' && list.problem === 'message_gone') return null;
  const reason = list === 'unreachable' ? t('mailPage.unreachable') : list.problem === 'too_large' ? t('mailPage.attachments.mailTooLarge') : t(`mailPage.state.${list.problem}`, { when: '', count: 0 });
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="rounded-lg bg-amber-500/15 px-3 py-2 text-[13px]">{t('mailPage.attachments.failed')} {reason}</p>
      <Button size="sm" className="max-sm:min-h-11" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>{t('mailPage.full.retry')}</Button>
    </div>
  );
}

function FullBody({ mail, full, onRetry }: { mail: MailItem; full: FullMail | 'unreachable' | null; onRetry: () => void }) {
  if (full === null) return <p className="text-[13px] text-muted-foreground">{t('mailPage.full.loading')}</p>;
  if (full !== 'unreachable' && full.ok) {
    return (
      <>
        {full.text
          ? <p className="whitespace-pre-wrap text-[14px] leading-relaxed [overflow-wrap:anywhere]">{full.text}</p>
          : <p className="text-[13px] text-muted-foreground">{t('mailPage.full.empty')}</p>}
        {full.truncated ? <p className="rounded-lg bg-amber-500/15 px-3 py-2 text-[12px]">{t('mailPage.full.cut')}</p> : null}
      </>
    );
  }
  if (full !== 'unreachable' && full.problem === 'message_gone') {
    return (
      <>
        <p className="rounded-lg bg-muted px-3 py-2 text-[13px]">{t('mailPage.full.gone')}</p>
        {mail.snippet ? <p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{mail.snippet}</p> : null}
      </>
    );
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <p className="rounded-lg bg-amber-500/15 px-3 py-2 text-[13px]">
        {t('mailPage.full.failed')} {full === 'unreachable' ? t('mailPage.unreachable') : t(`mailPage.state.${full.problem}`, { when: '', count: 0 })}
      </p>
      <Button size="sm" className="max-sm:min-h-11" variant="secondary" onClick={onRetry}>{t('mailPage.full.retry')}</Button>
    </div>
  );
}

type SetDone = (mail: MailItem, done: boolean) => Promise<void>;

/** One mail. The whole head is a button, so a click anywhere on it or the keyboard opens the text below. */
function Line({ mail, onDone }: { mail: MailItem; onDone: SetDone }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const panel = useId();
  const important = mail.group === 'important';
  const tick = async (done: boolean) => { setBusy(true); try { await onDone(mail, done); } finally { setBusy(false); } };
  return (
    <li className={cn('overflow-hidden rounded-xl', important ? 'bg-card' : 'bg-muted/40', mail.badge === 'security' && 'border-l-4 border-l-red-500')}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-col gap-1 px-4 py-3 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex w-full items-start gap-3">
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-medium [overflow-wrap:anywhere]">{mail.subject || t('mailPage.noSubject')}</span>
            <span className="block text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
              {[t(`mailPage.account.${mail.account}`), mail.from || t('mailPage.noSender'), formatRelativeTime(mail.at)].join(' \u00b7 ')}
            </span>
          </span>
          {mail.badge ? <span className={cn('flex-none rounded-full px-2.5 py-0.5 text-[12px] font-semibold', BADGE_STYLE[mail.badge])}>{badgeText(mail)}</span> : null}
          <ChevronDown aria-hidden className={cn('mt-0.5 size-4 flex-none text-muted-foreground transition-transform', open && 'rotate-180')} />
        </span>
        {mail.summary ? <span className="text-[13px] [overflow-wrap:anywhere]">{mail.summary}</span> : null}
        {mail.badge === 'security' ? <span className="block rounded-lg bg-red-500/15 px-3 py-2 text-[13px] font-medium">{t('mailPage.full.security')}</span> : null}
        {important && mail.needsReply ? <span className="text-[12px] font-medium text-primary">{t('mailPage.needsReply')}</span> : null}
        {!open && !mail.summary && mail.snippet ? <span className="line-clamp-2 text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{mail.snippet}</span> : null}
      </button>
      <div id={panel}>{open ? <FullText mail={mail} /> : null}</div>
      {important ? (
        <div className="px-4 pb-3"><Button size="sm" className="max-sm:min-h-11" variant="secondary" disabled={busy} title={t('mailPage.done.hint')} onClick={() => { void tick(true); }}>{t('mailPage.done.mark')}</Button></div>
      ) : null}
      {mail.group === 'done' ? (
        <div className="px-4 pb-3"><Button size="sm" className="max-sm:min-h-11" variant="secondary" disabled={busy} onClick={() => { void tick(false); }}>{t('mailPage.done.back')}</Button></div>
      ) : null}
    </li>
  );
}

/** A folded group with its number. */
function Group({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return (
    <details className="group rounded-xl bg-card">
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-xl px-4 py-3 text-[14px] font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">{title}</span>
        <span className="rounded-full bg-muted px-2.5 py-0.5 text-[12px] tabular-nums text-muted-foreground">{count}</span>
        <ChevronDown aria-hidden className="size-4 flex-none text-muted-foreground transition-transform group-open:rotate-180" />
      </summary>
      <div className="flex flex-col gap-2 px-2 pb-2">{children}</div>
    </details>
  );
}

function SentAnswer({ draft }: { draft: DraftItem }) {
  return (
    <li className="flex flex-col gap-1 rounded-xl bg-muted/40 px-4 py-3 [overflow-wrap:anywhere]">
      <p className="text-[13px] font-medium">{t('mailPage.drafts.answerTo', { from: draft.originalFrom || t('mailPage.noSender') })}</p>
      <p className="text-[12px] text-muted-foreground">{draft.sentAt ? t('mailPage.drafts.sentAt', { when: formatRelativeTime(draft.sentAt) }) : null}</p>
      <p className="text-[12px] text-muted-foreground">{t('mailPage.drafts.to', { to: draft.to })}</p>
      <p className="text-[12px] text-muted-foreground">{t('mailPage.drafts.subject', { subject: draft.subject })}</p>
      <p className="whitespace-pre-wrap text-[13px]">{draft.text}</p>
    </li>
  );
}

function Draft({ draft, sendEnabled, onChanged, onSent }: { draft: DraftItem; sendEnabled: boolean; onChanged: () => Promise<void>; onSent: (draft: DraftItem) => void }) {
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

  const url = `/api/ui/mail/drafts/${draft.id}`;
  const send = () => {
    void run(async () => {
      const res = await fetch(`${url}/send`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ version: draft.version }) });
      const answer = res.ok ? ((await res.clone().json()) as { draft: DraftItem | null }) : null;
      if (answer?.draft) onSent(answer.draft);
      return res;
    });
  };
  const discard = () => { void run(() => fetch(url, { method: 'DELETE' })); };
  const save = async () => {
    const res = await run(() => fetch(url, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ version: draft.version, text }) }));
    if (res?.ok) setEditing(false);
  };

  return (
    <li className="flex flex-col gap-2 rounded-xl bg-card px-4 py-3">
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
      {waiting && !sendEnabled ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t('mailPage.drafts.sendOff')}</p> : null}
      <div className="flex flex-wrap gap-2">
        {waiting && editing ? (
          <>
            <Button size="sm" className="max-sm:min-h-11" disabled={busy || !text.trim()} onClick={() => { void save(); }}>{t('mailPage.drafts.save')}</Button>
            <Button size="sm" className="max-sm:min-h-11" variant="ghost" disabled={busy} onClick={() => { setEditing(false); setText(draft.text); }}>{t('mailPage.drafts.cancel')}</Button>
          </>
        ) : null}
        {waiting && !editing ? (
          <>
            <Button size="sm" className="max-sm:min-h-11" disabled={busy} onClick={send}>{busy ? t('mailPage.drafts.sending') : t('mailPage.drafts.send')}</Button>
            <Button size="sm" className="max-sm:min-h-11" variant="secondary" disabled={busy} onClick={() => { setText(draft.text); setEditing(true); }}>{t('mailPage.drafts.change')}</Button>
          </>
        ) : null}
        {draft.status !== 'sending' && !editing ? <Button size="sm" className="max-sm:min-h-11" variant="ghost" disabled={busy} onClick={discard}>{t('mailPage.drafts.discard')}</Button> : null}
      </div>
    </li>
  );
}

export function MailPage() {
  const [reply, setReply] = useState<MailReply | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  // Counts what the person changed here: an answer that was asked for before a change must not paint the old state again.
  const changes = useRef(0);
  const load = useCallback(async () => {
    const before = changes.current;
    try {
      const res = await fetch('/api/ui/mail', { cache: 'no-store' });
      if (!res.ok) { setFailed(true); return; }
      const next = (await res.json()) as MailReply;
      if (before === changes.current) setReply(next);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);

  useEffect(() => { void load(); }, [load]);
  const running = reply?.running ?? false;
  const moving = running || (reply?.drafts.some((d) => d.status === 'sending') ?? false);
  useEffect(() => {
    const look = () => { if (document.visibilityState === 'visible') void load(); };
    const timer = setInterval(look, moving ? POLL_MS : CLOCK_MS);
    document.addEventListener('visibilitychange', look);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', look); };
  }, [moving, load]);

  const onSent = useCallback((draft: DraftItem) => {
    changes.current += 1;
    setReply((now) => (now ? withDraft(now, draft) : now));
  }, []);

  const onDone = useCallback<SetDone>(async (mail, done) => {
    try {
      const res = await fetch(`/api/ui/mail/items/${mail.id}/done`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ done }) });
      if (!res.ok) { toast.error(await responseErrorMessage(res)); return; }
      changes.current += 1;
      setReply((now) => (now ? withDone(now, mail, done, Date.now()) : now));
      await load();
    } catch {
      toast.error(t('mailPage.unreachable'));
    }
  }, [load]);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/ui/mail/refresh', { method: 'POST', headers: JSON_HEADERS, body: '{}' });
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
  // An empty group is left out: it would only be one more line to read past.
  const restGroup = (kind: RestKind) => {
    const { count, items } = reply.rest[kind];
    if (count === 0) return null;
    return (
      <Group key={kind} title={t(`mailPage.kind.${kind}`)} count={count}>
        {kind === 'unrated' && notice ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t(`mailPage.unratedWhy.${notice}`)}</p> : null}
        <ul className="flex flex-col gap-2">{items.map((mail) => <Line key={mail.id} mail={mail} onDone={onDone} />)}</ul>
        {count > items.length ? <p className="px-2 text-[12px] text-muted-foreground">{t('mailPage.newest', { shown: items.length, count })}</p> : null}
      </Group>
    );
  };
  return (
    <div className="h-full min-h-0 overflow-auto bg-background">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-5">
        <header className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="mr-auto text-base font-semibold">{t('mailPage.title')}</h1>
            <Button size="sm" className="max-sm:min-h-11" disabled={busy || running || allOff(reply)} onClick={() => { void refresh(); }}>
              {running ? t('mailPage.refreshing') : t('mailPage.refresh')}
            </Button>
          </div>
          <p className="text-[12px] text-muted-foreground">{t('mailPage.rules')}</p>
          {failed ? <p className="text-[12px] text-destructive">{t('mailPage.unreachable')}</p> : null}
          {allOff(reply) ? <p className="rounded-lg bg-muted px-3 py-2 text-[12px]">{t('mailPage.allOff')}</p> : null}
        </header>

        <section aria-labelledby="mail-important" className="flex flex-col gap-2">
          <h2 id="mail-important" className="text-sm font-semibold">{t('mailPage.important')}</h2>
          {reply.important.length === 0 ? <p className="rounded-xl bg-card px-4 py-3 text-[13px] text-muted-foreground">{t('mailPage.noImportant')}</p> : null}
          <ul className="flex flex-col gap-2">
            {reply.important.map((mail) => <Line key={mail.id} mail={mail} onDone={onDone} />)}
          </ul>
        </section>

        {reply.drafts.length > 0 ? (
          <section aria-labelledby="mail-drafts" className="flex flex-col gap-2">
            <h2 id="mail-drafts" className="text-sm font-semibold">{t('mailPage.drafts.title')}</h2>
            <p className="text-[12px] text-muted-foreground">{t('mailPage.drafts.hint')}</p>
            <ul className="flex flex-col gap-2">
              {reply.drafts.map((draft) => (
                <Draft
                  key={`${draft.id}-${draft.version}-${draft.status}`} draft={draft} onChanged={load} onSent={onSent}
                  sendEnabled={reply.accounts.find((a) => a.id === draft.account)?.sendEnabled ?? false}
                />
              ))}
            </ul>
          </section>
        ) : null}

        <section aria-labelledby="mail-rest" className="flex flex-col gap-2">
          <h2 id="mail-rest" className="text-sm font-semibold">{t('mailPage.rest')}</h2>
          {REST_KINDS.filter((kind) => kind !== 'done').map((kind) => restGroup(kind))}
          {reply.sent.length > 0 ? (
            <Group title={t('mailPage.drafts.sentTitle')} count={reply.sent.length}>
              <ul className="flex flex-col gap-2">{reply.sent.map((draft) => <SentAnswer key={draft.id} draft={draft} />)}</ul>
            </Group>
          ) : null}
          {restGroup('done')}
          <p className="text-[12px] text-muted-foreground">{t('mailPage.foreign')}</p>
        </section>

        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {reply.accounts.map((account) => <Account key={account.id} account={account} />)}
        </ul>
      </div>
    </div>
  );
}
