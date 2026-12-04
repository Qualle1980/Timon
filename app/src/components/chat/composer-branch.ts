/**
 * Whether the composer's Git branch line is shown for this agent.
 *
 * Hidden when the agent's cwd is not a repository of a project: the General
 * (and any other project-less agent) otherwise shows a meaningless
 * "detached HEAD · home" under the chat.
 */

/** True when the composer may show the branch strip for this conversation. */
export function composerShowsBranch(projectSlug: string | null | undefined): boolean {
  return !!projectSlug;
}
