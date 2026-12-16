/**
 * `GET /api/ui/missions/latest?agent=` — the mission a chat opened without
 * `?mission=` binds. `null`: the agent has none. `undefined`: the lookup
 * failed (an older daemon without the route, a network error) — the caller
 * falls back to the mission list.
 *
 * With `project`, only the last chat linked to that project is looked for: the owner's current
 * conversation does not count, and no other project's chat is ever offered instead.
 */
export type LatestMission = { id: string; agent_name: string; running: boolean };

export async function fetchLatestMission(agent: string, project?: string | null): Promise<LatestMission | null | undefined> {
  try {
    const query = new URLSearchParams(project ? { agent, project } : { agent });
    const r = await fetch(`/api/ui/missions/latest?${query}`, { cache: 'no-store' });
    if (!r.ok) return undefined;
    const body = (await r.json()) as { mission?: unknown };
    if (body.mission === null) return null;
    const m = body.mission as Partial<LatestMission> | undefined;
    return m && typeof m.id === 'string' ? (m as LatestMission) : undefined;
  } catch {
    return undefined;
  }
}
