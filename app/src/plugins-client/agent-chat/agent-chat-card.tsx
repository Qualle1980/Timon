'use client';

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';

import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import { openAgentEditor } from '@/components/agent-editor/agent-editor-modal';
import { Tile } from '@/components/tile';
import type { WidgetProps } from '@/components/widget-host/widget-props';
import { apiErrorMessage } from '@/lib/api-error';
import { onFreshGeneralChat, onOpenProjectChat, takeQueuedFreshGeneralChat, takeQueuedOpenProjectChat } from '@/lib/fresh-general-chat';
import {
  BOARD_VIEW, boardFocus, boardIsNew, newProjectChatIsBlank, readBoardFocus, readBoardNewProjectBase, useBoardScope, writeBoardNewProjectBase,
} from '@/lib/board-project';
import { fetchLatestMission } from '@/lib/latest-mission';
import { usePublishedConversation } from '@/lib/browser-panel-bus';
import { machineScopedStorage } from '@/lib/machines/machine-storage';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { AgentAdd } from './agent-add';
import { AgentShortcuts } from './agent-shortcuts';
import { ChatProjectChip } from './chat-project-chip';
import { AgentContextMenu, useChangeAvatar, type AgentMenuTarget } from './agent-context-menu';
import { DuplicateAgentDialog } from '@/components/duplicate-agent-dialog';
import { CustomizeAgentDialog } from './customize-agent-dialog';
import {
  shownAgent,
  instanceModes,
  customizationOf,
  customizeAgent,
  findMainAgent,
  removeAgent,
  type AgentChatInstance,
} from './instances';
import { useAgents, useProjects, agentFace } from './use-agents';
import { confirmAction } from '@/components/confirm-dialog/confirm-dialog-context';

// Loaded on demand: statically imported, it weighed on every page of the app.
const ChatClient = dynamic(() => import('@/app/chat/chat-client').then((m) => m.ChatClient), { ssr: false });

type StopReport = { missions: unknown[]; messages: unknown[]; tasks: unknown[]; triggers: unknown[]; workflow_runs?: unknown[]; workflows?: unknown[] };

/** How long the card waits for the list of agents before it opens its chat without it. */
const INITIAL_HOLD_MS = 3_000;

/** The project the board stands on as the page loads, null for "All projects" and "New project". */
function readInitialBoardProject(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    if (window.location.pathname !== BOARD_VIEW || boardIsNew(params)) return null;
    // The bare cockpit goes back to the pick remembered last (`useRestoreBoardFocus`).
    return boardFocus(BOARD_VIEW, params) ?? readBoardFocus(machineScopedStorage(window.localStorage));
  } catch {
    return null;
  }
}

/** Whether the page loads on the cockpit's "New project" state. */
function readInitialBoardIsNew(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.location.pathname === BOARD_VIEW && boardIsNew(new URLSearchParams(window.location.search));
  } catch {
    return false;
  }
}

/** Technical stop of one agent (`POST /api/stop`), confirmed first: it kills
 *  missions and blocks tasks, which a mis-click must not do. */
async function arreterAgent(nom: string): Promise<void> {
  if (!(await confirmAction({ title: t('agentChat.menu.stopConfirm', { name: nom }), confirmLabel: t('confirmDialog.stop'), destructive: true }))) return;
  try {
    const res = await fetch('/api/ui/stop', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: nom }),
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const error = apiErrorMessage(data, { status: res.status });
      toast.error(t('agentChat.menu.stopFailed', { name: nom, error }));
      return;
    }
    const report = data as StopReport;
    toast.success(t('agentChat.menu.stopped', {
      name: nom,
      missions: report.missions.length,
      messages: report.messages.length,
      tasks: report.tasks.length,
      triggers: report.triggers.length,
      runs: report.workflow_runs?.length ?? 0,
      workflows: report.workflows?.length ?? 0,
    }));
  } catch (err) {
    toast.error(t('agentChat.menu.stopFailed', { name: nom, error: (err as Error).message }));
  }
}

/** Seats an orchestrator as the one every wake recap and notification is
 *  addressed to (`PUT /api/agents/main`); the daemon refuses an agent that is
 *  not a cross-project orchestrator. */
async function definirOrchestratrice(nom: string): Promise<void> {
  try {
    const res = await fetch('/api/ui/agents/main', {
      method: 'PUT',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: nom }),
    });
    const data: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const error = apiErrorMessage(data, { status: res.status });
      toast.error(t('agentChat.menu.makeMainFailed', { name: nom, error }));
      return;
    }
    toast.success(t('agentChat.menu.makeMainDone', { name: nom }));
  } catch (err) {
    toast.error(t('agentChat.menu.makeMainFailed', { name: nom, error: (err as Error).message }));
  }
}

/**
 * One agent's thread, as a card.
 *
 * This is what the cockpit's hard-coded medallion became once made generic: a
 * row of agent avatars on top — the current one larger, standing for the
 * medallion — and the same `ChatClient` below. Nothing of the thread is
 * reimplemented — resuming the last conversation, the model picker, the context
 * gauge, the tools in flight all come from `/chat` itself, and a second chat
 * kept in parallel would be an endless rewrite of what it already does.
 *
 * What that tile knew in its code — one agent, one sub-agent under it — is now
 * the instance's config: the card renders any agent, with any ordered list of
 * sub-agents as avatar shortcuts on top. The tile itself is gone.
 */
export function AgentChatCard({
  instance,
  onSave,
  onDelete,
  handle,
  editing = false,
  className,
}: WidgetProps & {
  instance: AgentChatInstance;
  onSave: (instance: AgentChatInstance) => void;
  onDelete: () => void;
}) {
  // Selected agent: the instance's own, or one of its sub-agents. Kept as a
  // name rather than an index so reordering the config doesn't switch thread.
  const [selection, setSelection] = useState(instance.agent);
  // Right-click menu of an avatar, and the agent being customised.
  const [menu, setMenu] = useState<AgentMenuTarget | null>(null);
  // The agent's face is its config: only an account that may edit agents gets the entry.
  const changeAvatar = useChangeAvatar();
  const [personnalise, setPersonnalise] = useState<string | null>(null);
  const [duplique, setDuplique] = useState<string | null>(null);
  const agents = useAgents();
  const projets = useProjects();

  const modes = useMemo(() => instanceModes(instance), [instance]);
  const onCard = useMemo(() => new Set(modes.map((m) => m.value.toLowerCase())), [modes]);
  const agent = shownAgent(instance, selection);

  // "New project" in the cockpit's picker: the General's card remounts blank on its own
  // agent, like New conversation. A running mission is not stopped, only no longer shown.
  // Matched by agent, not by card id: a card the user added has a UUID for an id.
  // `project`: the existing project the blank chat is for (one created by hand), told to the
  // General with the first message. A "New project" chat has none: the project does not exist yet.
  // `open`: the project whose last chat the card shows (a pick of the cockpit's menu or of the
  // Projects page); none yet means a blank chat for it. Not set by a board focus that merely
  // changes (the General created a project): the chat on screen is never reloaded for that.
  const [blank, setBlank] = useState<{ turn: number; active: boolean; project: string | null; open: string | null }>({ turn: 0, active: false, project: null, open: null });
  const isMainCard = findMainAgent(agents)?.toLowerCase() === instance.agent.toLowerCase();
  // The board stands on a project when the page loads (`?focus=` or the remembered pick): the
  // card opens that project's chat at once, so a reload shows the same thing. Read once.
  const [initialProject] = useState(readInitialBoardProject);
  // "New project" on load: the blank chat is stored nowhere, so the card starts blank again as
  // long as the General's current chat is the one from before "New project" was opened.
  const [initialNew] = useState(readInitialBoardIsNew);
  const [held, setHeld] = useState(initialProject !== null || initialNew);
  useEffect(() => {
    if (!held) return;
    if (agents.length > 0) {
      if (!initialNew || !isMainCard) { setHeld(false); return; }
      let cancelled = false;
      void (async () => {
        const storage = machineScopedStorage(window.localStorage);
        const latest = await fetchLatestMission(instance.agent);
        if (cancelled) return;
        const base = readBoardNewProjectBase(storage);
        if (base === null && latest !== undefined) writeBoardNewProjectBase(storage, latest?.id ?? null);
        if (newProjectChatIsBlank(base, latest === undefined ? undefined : latest?.id ?? null)) {
          setBlank((b) => ({ ...b, active: true, project: null, open: null }));
        }
        setHeld(false);
      })();
      return () => { cancelled = true; };
    }
    // Without a list of agents the card cannot tell whether it is the General's: do not wait for good.
    const timer = setTimeout(() => setHeld(false), INITIAL_HOLD_MS);
    return () => clearTimeout(timer);
  }, [held, agents.length, initialNew, isMainCard, instance.agent]);
  const showsMainAgent = findMainAgent(agents)?.toLowerCase() === agent.toLowerCase();
  const openProject = blank.open ?? (blank.turn === 0 && !blank.active && showsMainAgent ? initialProject : null);
  // A conversation opened on the board belongs to the board's project, unless "New project" is
  // the state (the project does not exist yet).
  const board = useBoardScope();
  const boardProject = board.kind === 'one' ? board.project : null;
  const startProject = showsMainAgent ? boardProject ?? (blank.active ? blank.project : null) : null;
  // The chat on screen, for its project chip. Kept with the mount it came from: after a remount
  // (New project, another project's chat) the chat shown before is no longer the one on screen.
  const chatKey = `${agent}:${blank.turn}`;
  const [onScreen, setOnScreen] = useState<{ key: string; missionId: string | null } | null>(null);
  // The browser button of the cockpit opens the browser of this conversation. One card speaks: the
  // General's. The chat page publishes its own.
  const pathname = usePathname();
  usePublishedConversation(isMainCard && !held && pathname !== '/chat' && !pathname?.startsWith('/chat/')
    ? { agent, missionId: onScreen?.key === chatKey ? onScreen.missionId : null } : null);
  useEffect(() => {
    if (!isMainCard) return;
    const open = (project: string | null) => {
      setSelection(instance.agent);
      setBlank((b) => ({ turn: b.turn + 1, active: true, project, open: null }));
      // "New project": note which chat is current now, to tell after a reload that nothing was written.
      if (!project) {
        void fetchLatestMission(instance.agent).then((latest) => {
          if (latest !== undefined) writeBoardNewProjectBase(machineScopedStorage(window.localStorage), latest?.id ?? null);
        });
      }
    };
    const openProjectChat = (project: string) => {
      setSelection(instance.agent);
      setBlank((b) => ({ turn: b.turn + 1, active: false, project: null, open: project }));
    };
    // A request made on another page (the Projects page) waits for this card to exist.
    const queued = takeQueuedFreshGeneralChat();
    if (queued) open(queued.project);
    const queuedProject = takeQueuedOpenProjectChat();
    if (queuedProject) openProjectChat(queuedProject.project);
    const offFresh = onFreshGeneralChat(window, open);
    const offProject = onOpenProjectChat(window, openProjectChat);
    return () => { offFresh(); offProject(); };
  }, [isMainCard, instance.agent]);

  const changerAgent = useCallback((nom: string) => {
    if (nom === agent) return;
    setSelection(nom);
    // The blank view was asked for once; another thread resumes as usual.
    setBlank((b) => ({ ...b, turn: b.turn + 1, active: false, open: null }));
  }, [agent]);

  const retirer = useCallback((nom: string) => {
    const suivante = removeAgent(instance, nom);
    if (suivante) onSave(suivante);
    else onDelete();
  }, [instance, onSave, onDelete]);

  return (
    <Tile
      // The header row only exists while editing the layout, for the drag
      // handle. Everything else about the card is on the avatars' right-click
      // menu; new conversation and voice live in the composer.
      // Always the full height given: a short conversation must not leave the composer in mid-air.
      className={cn('flex-1', className)}
      bodyClassName="p-0"
      actions={editing ? handle : undefined}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {/* The one picture of the card: one avatar per agent, the current
            one larger. Right-click on one opens its menu. Hidden while a
            phone's keyboard is open: the conversation needs the height. */}
        <div
          data-agent-faces=""
          className={cn(
            'flex shrink-0 items-center justify-center pr-2',
            // One face on a phone chooses nothing and only takes room.
            modes.length < 2 ? 'max-md:hidden' : '[@media(max-width:767px)_and_(max-height:600px)]:hidden',
          )}
        >
          <AgentShortcuts
            modes={modes}
            active={agent}
            agents={agents}
            projets={projets}
            onSelect={changerAgent}
            onContextMenu={(nom, e) => setMenu({ agent: nom, x: e.clientX, y: e.clientY })}
          />
          <AgentAdd
            agents={agents}
            projets={projets}
            excluded={onCard}
            onAdd={(nom) => onSave({ ...instance, subAgents: [...instance.subAgents, { agent: nom }] })}
          />
        </div>

        {showsMainAgent && !held && (
          <ChatProjectChip missionId={onScreen?.key === chatKey ? onScreen.missionId : null} startProject={startProject} />
        )}

        {/* `key` forces a full remount on agent change: without it the
            internal state (mission, messages, stream) would leak from one
            agent to the next. */}
        <div className="min-h-0 flex-1">
          <Suspense fallback={<p role="status" className="p-4 text-sm text-muted-foreground">{t('common.loading')}</p>}>
            {held ? (
              <p role="status" data-chat-holding="" className="p-4 text-sm text-muted-foreground">{t('common.loading')}</p>
            ) : (
              <ChatClient
                key={chatKey}
                forcedAgent={agent}
                initialFresh={blank.active}
                openProject={openProject}
                startProject={startProject}
                onMissionChange={(missionId) => setOnScreen({ key: chatKey, missionId })}
                compact
                chromeComplet
              />
            )}
          </Suspense>
        </div>
      </div>

      {menu && (
        <AgentContextMenu
          target={menu}
          onClose={() => setMenu(null)}
          onCustomize={() => setPersonnalise(menu.agent)}
          onChangeAvatar={changeAvatar ? () => changeAvatar(menu.agent) : undefined}
          onEdit={() => openAgentEditor({ agent: menu.agent })}
          onDuplicate={() => setDuplique(menu.agent)}
          onRemove={() => retirer(menu.agent)}
          onStop={() => { void arreterAgent(menu.agent); }}
          onMakeMain={() => { void definirOrchestratrice(menu.agent); }}
        />
      )}
      {duplique && <DuplicateAgentDialog source={duplique} onClose={() => setDuplique(null)} />}
      {personnalise && (
        <CustomizeAgentDialog
          agent={personnalise}
          initial={customizationOf(instance, personnalise)}
          visage={agentFace(personnalise, agents, projets)}
          onClose={() => setPersonnalise(null)}
          onSave={(valeur) => {
            onSave(customizeAgent(instance, personnalise, valeur));
            setPersonnalise(null);
          }}
        />
      )}
    </Tile>
  );
}
