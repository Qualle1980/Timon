'use client';

/**
 * "Needs you": one inbox for everything that waits on the person, live. The
 * permission cards of running missions first (a row opens the conversation
 * at its card), then the memory rule proposals (Accept or Refuse in place),
 * then the blocked tasks with their reason (a row opens the task on the
 * board), then the evening leftover notice (expand to see paths; ask the
 * General; dismiss). One count in the header, the total of all groups.
 *
 * It replaces looking in three places that contradicted each other: the
 * "Waiting on you" and "Blocked" cards, which stay in the palette, and the
 * briefing's morning snapshot. The reads are those of the two cards
 * (`waiting-reads.ts`, `blocked-tasks-read.ts`); the order and the states are
 * `needsYouView`.
 */

import { ChatLink } from '@/components/chat/chat-link';
import { useChatRail } from '@/components/chat/chat-rails';
import { Button } from '@/components/ui/button';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { boardFilter, boardFilterSlug, useBoardScope } from '@/lib/board-project';
import { chatHref } from '@/lib/chat-island-params';
import { formatBytes } from '@/lib/intl';
import { t } from '@/lib/i18n';
import { needsYouView } from '@/lib/needs-you';
import { publishNeedsYou } from '@/lib/phone-cockpit';
import type { LeftoversNotice } from '@/lib/own-scratch-leftovers';
import { pendingApprovalRows } from '@/lib/pending-approvals';
import { pendingRuleProposalRows } from '@/lib/pending-rule-proposals';
import { useAgentProjects } from '@/lib/use-agent-projects';
import { cn } from '@/lib/utils';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { readBlockerRows, useBlockedTasks } from '../kanban/blocked-tasks-read';
import { BlockerItem } from '../kanban/blockers-widget';
import { ApprovalRow, RuleProposalRow } from './pending-approvals-widget';
import { useLeftoversNotice, usePendingPermissions, useRuleProposals } from './waiting-reads';

export function NeedsYouWidget({ handle, className }: WidgetProps) {
  const permissions = usePendingPermissions();
  const { rules, adviserWaiting, source: rulesSource, decide } = useRuleProposals();
  const blockedTasks = useBlockedTasks();
  const leftovers = useLeftoversNotice();
  const [ticked, setNow] = useState(() => Date.now());
  const now = Math.max(ticked, permissions.readAt, blockedTasks.readAt);

  // In a chat's rail the conversation's project decides, then the board's;
  // anywhere else every project is shown. A board waiting for a new project
  // keeps every permission card and rule proposal (they wait on the person and
  // are never hidden) but lists no blocked task: those belong to other projects.
  const filter = boardFilter(useChatRail()?.slug ?? null, useBoardScope());
  const slug = boardFilterSlug(filter);
  const fresh = filter.kind === 'fresh';
  const agentProjects = useAgentProjects(slug);

  const view = useMemo(() => needsYouView({
    permissions: pendingApprovalRows(permissions.missions, permissions.cards, agentProjects, slug),
    rules: pendingRuleProposalRows(rules, agentProjects, slug),
    blocked: fresh ? [] : readBlockerRows(blockedTasks.tasks, agentProjects, slug),
    leftovers: leftovers.notice,
    sources: [permissions.source, rulesSource, blockedTasks.source, leftovers.source],
  }), [permissions, rules, rulesSource, blockedTasks, agentProjects, slug, fresh, leftovers.notice, leftovers.source]);
  const waiting = view.total > 0;
  // A phone shows this card on its second pane only: the head says that something waits there.
  useEffect(() => { publishNeedsYou(view.total); }, [view.total]);
  useEffect(() => () => publishNeedsYou(0), []);
  // What the evening adviser looks at tonight is no card: one calm line.
  const adviserLines = [
    adviserWaiting > 0 ? t('cockpit.needsYou.adviser.rules', { count: adviserWaiting }) : null,
    (leftovers.adviserWaiting ?? 0) > 0 ? t('cockpit.needsYou.adviser.leftovers', { count: leftovers.adviserWaiting ?? 0 }) : null,
  ].filter((line): line is string => line !== null);

  // The waiting times move while something waits, and only then.
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [waiting]);

  return (
    <Tile
      title={t('cockpit.needsYou.title')}
      subtitle={waiting ? String(view.total) : null}
      actions={handle}
      data-needs-you={String(view.total)}
      className={cn(
        waiting && 'border-[hsl(var(--warning))] bg-[hsl(var(--warning)/0.12)] shadow-[0_0_0_1px_hsl(var(--warning)/0.35)]',
        className,
      )}
      bodyClassName="p-3"
    >
      {waiting ? (
        <ul className="pointer-events-auto flex flex-1 flex-col gap-2 overflow-y-auto pr-1 scrollbar-none">
          {view.items.map((item, i) => {
            const first = i === 0 || view.items[i - 1]?.kind !== item.kind;
            const heading = first ? <GroupHeading kind={item.kind} count={view.counts[GROUP_COUNT[item.kind]]} /> : null;
            switch (item.kind) {
              case 'permission':
                return <GroupItem key={item.key} heading={heading}><ApprovalRow row={item.row} now={now} /></GroupItem>;
              case 'rule':
                return <GroupItem key={item.key} heading={heading}><RuleProposalRow p={item.row} now={now} onDecide={(a) => decide(item.row, a)} /></GroupItem>;
              case 'blocked':
                return <GroupItem key={item.key} heading={heading}><BlockerItem row={item.row} now={now} /></GroupItem>;
              case 'leftovers':
                return (
                  <GroupItem key={item.key} heading={heading}>
                    <LeftoversRow
                      notice={item.row}
                      generalAgent={leftovers.generalAgent}
                      onDismiss={() => leftovers.dismiss()}
                    />
                  </GroupItem>
                );
            }
          })}
        </ul>
      ) : (
        <p className={cn('px-1 py-3 text-center text-[11px]', view.status === 'unreadable' ? 'text-destructive' : 'text-muted-foreground')}>
          {view.status === 'loading'
            ? t('cockpit.needsYou.loading')
            : view.status === 'unreadable' ? t('cockpit.needsYou.unreadable') : t('cockpit.needsYou.none')}
        </p>
      )}
      {adviserLines.length > 0 ? (
        <div className="px-1 pt-1 text-center text-[10.5px] text-muted-foreground" data-testid="needs-you-adviser">
          {adviserLines.map((line) => <p key={line}>{line}</p>)}
        </div>
      ) : null}
    </Tile>
  );
}

const GROUP_COUNT = {
  permission: 'permissions',
  rule: 'rules',
  blocked: 'blocked',
  leftovers: 'leftovers',
} as const;

function GroupHeading({ kind, count }: { kind: keyof typeof GROUP_COUNT; count: number }) {
  const label = kind === 'permission'
    ? t('cockpit.needsYou.group.permissions', { count })
    : kind === 'rule'
      ? t('cockpit.needsYou.group.rules', { count })
      : kind === 'blocked'
        ? t('cockpit.needsYou.group.blocked', { count })
        : t('cockpit.needsYou.group.leftovers', { count });
  return <p className="px-1 pb-1 text-[10.5px] font-medium text-muted-foreground">{label}</p>;
}

/** A row of the list, with its group's heading above the first one. The rows render their own `<li>`. */
function GroupItem({ heading, children }: { heading: ReactNode; children: ReactNode }) {
  if (!heading) return <>{children}</>;
  return (
    <>
      <li className="list-none">{heading}</li>
      {children}
    </>
  );
}

function LeftoversRow({
  notice,
  generalAgent,
  onDismiss,
}: {
  notice: LeftoversNotice;
  generalAgent: string | null;
  onDismiss: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const size = formatBytes(notice.bytes);
  return (
    <li className="rounded-xl border border-border/60 bg-card/70 px-3 py-2" data-leftovers-notice="1">
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="size-1.5 flex-none rounded-full bg-[hsl(var(--warning))]" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
          {t('cockpit.needsYou.leftovers.summary', { count: notice.count, size })}
        </span>
      </button>
      {open && (
        <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto pl-3.5 text-[11px] text-muted-foreground">
          {notice.entries.map((e) => (
            <li key={e.path} className="truncate" title={e.path}>
              {e.name}
              {' · '}
              {e.kind === 'directory' ? t('cockpit.needsYou.leftovers.folder') : t('cockpit.needsYou.leftovers.file')}
              {' · '}
              {e.sizeMeasured === false
                ? t('cockpit.needsYou.leftovers.sizeUnknown')
                : formatBytes(e.bytes)}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {generalAgent && (
          <ChatLink
            href={chatHref(generalAgent)}
            title={t('cockpit.needsYou.leftovers.askGeneral')}
            className="inline-flex h-6 items-center rounded-md border border-border/60 px-2 text-[10.5px] hover:border-primary/60"
          >
            {t('cockpit.needsYou.leftovers.askGeneral')}
          </ChatLink>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-[10.5px] text-muted-foreground"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onDismiss().finally(() => setBusy(false));
          }}
        >
          {t('cockpit.needsYou.leftovers.dismiss')}
        </Button>
      </div>
    </li>
  );
}
