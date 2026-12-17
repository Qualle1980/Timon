/**
 * Short status word under an agent chip: helpers still running after the
 * parent's turn say so, instead of "idle" or a generic "thinking".
 */

export function activeAgentLabelKey(agent: {
  state: string;
  helpers?: number | null;
  liveness?: string | null;
}): string {
  if (
    (agent.helpers ?? 0) > 0
    && (agent.state === 'thinking' || agent.state === 'idle')
    && agent.liveness !== 'working'
  ) {
    return 'chatSurface.activeState.helpersWorking';
  }
  return `chatSurface.activeState.${agent.state}`;
}
