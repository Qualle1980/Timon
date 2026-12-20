/**
 * The Activity page's project filter: which projects it offers, and which missions one holds.
 */

/** The filter's "no project" value; not a valid slug, so it can never name one. */
export const NO_PROJECT = '__none__';

/**
 * Every project the filter offers: the registered ones, those only an agent still names, and the
 * one in effect, whatever it is. A filter that is not in its own list would filter unseen.
 */
export function missionProjectChoices(
  registered: readonly string[],
  ofAgents: readonly (string | null | undefined)[],
  active: string,
): string[] {
  const all = new Set<string>(registered);
  for (const project of ofAgents) if (project) all.add(project);
  if (active !== 'all' && active !== NO_PROJECT) all.add(active);
  return [...all];
}

/** Whether a mission shows under `filter`: by its agent's project, or by the projects its chat is filed under. */
export function missionInProject(
  filter: string,
  agentProject: string | null | undefined,
  chatProjects: readonly string[],
): boolean {
  if (filter === 'all') return true;
  if (filter === NO_PROJECT) return !agentProject && chatProjects.length === 0;
  return agentProject === filter || chatProjects.includes(filter);
}
