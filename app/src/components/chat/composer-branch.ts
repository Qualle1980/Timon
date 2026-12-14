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

/**
 * True when the strip above the composer has nothing of its own to show: no
 * project and no branch. A folder alone does not keep it: the General always
 * has one, and the strip was then an empty band holding a terminal and a
 * pencil. A wide composer drops the strip and carries those two in its foot
 * row beside the attachments; a narrow or dense one keeps the strip, its
 * mission list may be out of sight.
 */
export function composerHeaderBare(s: {
  project: string | null;
  branch: boolean;
  compact: boolean;
  narrow: boolean;
}): boolean {
  return !s.compact && !s.narrow && !s.project && !s.branch;
}
