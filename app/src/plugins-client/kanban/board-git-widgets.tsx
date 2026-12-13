'use client';

/**
 * The repository's Branches and Graph on the General's board. They are the
 * chat rail's panels (`git-panel.tsx`), given no slug: the panel then follows
 * the board's project pick (`useStackProject`), as the Jobs and PR tabs do.
 * The agent that opens a diff is the install's main agent, the one the
 * person talks to on this board.
 */
import { GitBranchesPanel, GitGraphPanel } from '@/plugins-client/git/git-panel';
import { useAgents } from '@/plugins-client/agent-chat/use-agents';
import { mainAgentOf } from '@/lib/main-agent';
import type { WidgetProps } from '@/components/widget-host/widget-props';

function useBoardAgent(): string | null {
  return mainAgentOf(useAgents());
}

export function BoardGitBranchesWidget(_props: WidgetProps) {
  const agentId = useBoardAgent();
  if (!agentId) return null;
  return <GitBranchesPanel agentId={agentId} slug={null} />;
}

export function BoardGitGraphWidget(_props: WidgetProps) {
  const agentId = useBoardAgent();
  if (!agentId) return null;
  return <GitGraphPanel agentId={agentId} slug={null} />;
}
