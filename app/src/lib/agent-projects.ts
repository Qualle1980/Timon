'use client';

import { useEffect, useRef, useState } from 'react';
import { sharedGet } from '@/lib/shared-read';
import { sseOn } from '@/lib/sse-stream';

/** Agent name → its project slug (null: no project). */
export type AgentProjectMap = ReadonlyMap<string, string | null>;

/**
 * The agents in `names` the map does not know yet. A project's workers are created on the fly
 * by the General: a map read before they existed would filter their missions out of every
 * project view (Livetest 9, 09/12/2026: two running workers, both panels empty).
 */
export function unknownAgents(map: AgentProjectMap, names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const name of names) if (name && !map.has(name)) out.add(name);
  return [...out];
}

async function readAgentProjects(): Promise<Map<string, string | null> | null> {
  const res = await sharedGet('/api/ui/agents');
  if (!res.ok) return null;
  const body = (await res.json()) as { agents?: { name: string; project?: string | null }[] };
  return new Map((body.agents ?? []).map((a) => [a.name, a.project ?? null]));
}

/**
 * The agent → project map, read when `enabled` turns on, again when a mission starts, and again
 * when one of `names` is missing from it. Each missing name asks once: an agent the daemon does
 * not list (a removed one) never starts a request loop.
 */
export function useAgentProjects(enabled: boolean, names: readonly string[]): AgentProjectMap {
  const [map, setMap] = useState<AgentProjectMap>(new Map());
  const asked = useRef(new Set<string>());
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void (async () => {
      try {
        const next = await readAgentProjects();
        if (alive && next) setMap(next);
      } catch { /* keep the last map: the next start or unknown agent reads again */ }
    })();
    return () => { alive = false; };
  }, [enabled, version]);

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bump = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setVersion((v) => v + 1), 400);
    };
    const stops = [sseOn('mission_started', bump), sseOn('mission_child_started', bump)];
    return () => {
      clearTimeout(timer);
      for (const stop of stops) stop();
    };
  }, [enabled]);

  const missing = unknownAgents(map, names).filter((n) => !asked.current.has(n));
  const missingKey = missing.join('\n');
  useEffect(() => {
    if (!enabled || !missingKey) return;
    for (const n of missingKey.split('\n')) asked.current.add(n);
    const timer = setTimeout(() => setVersion((v) => v + 1), 400);
    return () => clearTimeout(timer);
  }, [enabled, missingKey]);

  return map;
}
