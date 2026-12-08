'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { openChat } from '@/lib/chat-navigation';
import { fetchLatestMission } from '@/lib/latest-mission';
import { openCurrentConversation } from '@/lib/conversation-moved';

/**
 * Takes the composer's place in a General conversation Timon closed and moved to a new one (owner
 * decision 2026-12-08): the thread stays readable, nothing more is sent here, and the button opens
 * the owner's current conversation, asked at click time. `bind` shows it in this same chat
 * (`openCurrentConversation`); without it the button navigates.
 */
export function ConversationMovedBar({ agent, successor, bind }: { agent: string; successor: string; bind?: (missionId: string) => void }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const open = async () => {
    setBusy(true);
    try {
      await openCurrentConversation(agent, successor, {
        latest: fetchLatestMission,
        ...(bind ? { bind } : {}),
        navigate: (href) => openChat(href, router),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="status" className="mx-3 mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-muted px-3 py-2 text-sm">
      <span className="min-w-0 flex-1">{t('chatPage.conversationMoved.notice')}</span>
      <Button size="sm" disabled={busy} onClick={() => { void open(); }}>{t('chatPage.conversationMoved.openCurrent')}</Button>
    </div>
  );
}
