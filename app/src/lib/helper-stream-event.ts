/**
 * True when a global SSE `event` may have changed a mission's helper list
 * (Claude Code sub-agents). Shared by the Jobs panel, the board activity line
 * and the active-agents strip.
 */
export function helperStreamEvent(data: {
  type?: string;
  payload?: { subtype?: string; message?: { content?: unknown } };
}): boolean {
  const type = data.type;
  if (type === 'system') {
    const sub = data.payload?.subtype;
    return sub === 'background_tasks_changed'
      || sub === 'task_started'
      || sub === 'task_progress'
      || sub === 'task_updated'
      || sub === 'task_notification';
  }
  if (type === 'tool_progress') return true;
  if (type === 'assistant' || type === 'user') {
    const content = data.payload?.message?.content;
    if (!Array.isArray(content)) return false;
    return content.some((b) => {
      const block = b && typeof b === 'object' ? b as { type?: string; name?: string } : null;
      return block?.type === 'tool_use' && block.name === 'Agent'
        || block?.type === 'tool_result';
    });
  }
  return false;
}
