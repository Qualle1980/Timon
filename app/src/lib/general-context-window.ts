'use client';

import { useCallback, useEffect, useState } from 'react';
import { parseContextWindow } from './context-window';

/**
 * The General's context limit (`TIMON_GENERAL_CONTEXT_WINDOW_TOKENS`, daemon side
 * `general-context-window.ts`): the Claude CLI compacts there, then the General goes on from its
 * handoff on a fresh session. Set from the context ring of the General's chat.
 */
export const GENERAL_CONTEXT_WINDOW_SETTING = 'TIMON_GENERAL_CONTEXT_WINDOW_TOKENS';
/** What the Claude CLI accepts (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`); the daemon declares the same bounds. */
export const GENERAL_CONTEXT_WINDOW_MIN = 100_000;
export const GENERAL_CONTEXT_WINDOW_MAX = 1_000_000;

/** Whether the chat of `agent` on `backend` is the General's: the install's orchestrator on the Claude CLI. */
export function isGeneralChat(agent: { role?: string | null; project?: string | null }, backend: string): boolean {
  return agent.role === 'orchestrator' && !agent.project && (backend === 'claude' || backend.startsWith('claude@'));
}

/**
 * Tokens for the typed `text`, or `undefined` when it is not a limit the daemon takes. An empty
 * field is refused too: the default comes back through the settings page, not a blank box.
 */
export function parseGeneralContextWindow(text: string): number | undefined {
  const tokens = parseContextWindow(text);
  if (tokens === null || tokens === undefined) return undefined;
  return tokens >= GENERAL_CONTEXT_WINDOW_MIN && tokens <= GENERAL_CONTEXT_WINDOW_MAX ? tokens : undefined;
}

type SettingRow = { key: string; value: unknown };

/** The value of the setting in a `/api/ui/settings` answer, null when absent or not a number. */
export function generalContextWindowOf(body: unknown): number | null {
  const rows = (body as { settings?: unknown } | null)?.settings;
  if (!Array.isArray(rows)) return null;
  const row = (rows as SettingRow[]).find((r) => r && r.key === GENERAL_CONTEXT_WINDOW_SETTING);
  return typeof row?.value === 'number' && Number.isFinite(row.value) ? row.value : null;
}

export type GeneralContextWindow = {
  /** The configured limit; null while loading, when unreadable, or off this chat. */
  tokens: number | null;
  saving: boolean;
  /** Saves `tokens`; resolves false when the daemon refused it. */
  save: (tokens: number) => Promise<boolean>;
};

/** Reads (and writes) the limit, only for the General's chat: other chats ask nothing. */
export function useGeneralContextWindow(enabled: boolean): GeneralContextWindow {
  const [tokens, setTokens] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!enabled) { setTokens(null); return; }
    let live = true;
    void fetch('/api/ui/settings', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: unknown) => { if (live) setTokens(generalContextWindowOf(body)); })
      .catch(() => { if (live) setTokens(null); });
    return () => { live = false; };
  }, [enabled]);
  const save = useCallback(async (value: number) => {
    setSaving(true);
    try {
      const r = await fetch('/api/ui/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: GENERAL_CONTEXT_WINDOW_SETTING, value: String(value) }),
      });
      if (r.ok) setTokens(value);
      return r.ok;
    } catch {
      return false;
    } finally {
      setSaving(false);
    }
  }, []);
  return { tokens, saving, save };
}
