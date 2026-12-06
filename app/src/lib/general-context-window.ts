'use client';

import { useCallback, useEffect, useState } from 'react';
import { parseContextWindow } from './context-window';
import { onSettingsChanged, announceSettingsChanged } from './settings-changed';

/**
 * The General's context limit (`TIMON_GENERAL_CONTEXT_WINDOW_TOKENS`, daemon side
 * `general-context-window.ts`): from its handoff threshold the General writes its handoff and goes on
 * on a fresh session; the Claude CLI's compaction is only the safety net above the limit. Set from
 * the context ring of the General's chat.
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

/**
 * Where the General is asked for its handoff, in percent of its limit
 * (`TIMON_GENERAL_HANDOFF_THRESHOLD_PCT`); the CLI's compaction only steps in above the limit.
 */
export const GENERAL_HANDOFF_THRESHOLD_SETTING = 'TIMON_GENERAL_HANDOFF_THRESHOLD_PCT';
/** The daemon's default, used while the settings answer is not there. */
export const GENERAL_HANDOFF_THRESHOLD_DEFAULT_PCT = 80;

/** Keys the General's ring re-reads when they change. */
const GENERAL_RING_SETTINGS = new Set([
  GENERAL_CONTEXT_WINDOW_SETTING,
  GENERAL_HANDOFF_THRESHOLD_SETTING,
]);

/** Below this, coming back to the window does not ask the daemon again. */
const RETURN_REFRESH_MIN_MS = 2_000;

type SettingRow = { key: string; value: unknown };

function settingNumberOf(body: unknown, key: string): number | null {
  const rows = (body as { settings?: unknown } | null)?.settings;
  if (!Array.isArray(rows)) return null;
  const row = (rows as SettingRow[]).find((r) => r && r.key === key);
  return typeof row?.value === 'number' && Number.isFinite(row.value) ? row.value : null;
}

/** The value of the setting in a `/api/ui/settings` answer, null when absent or not a number. */
export function generalContextWindowOf(body: unknown): number | null {
  return settingNumberOf(body, GENERAL_CONTEXT_WINDOW_SETTING);
}

/** The handoff threshold in a `/api/ui/settings` answer, null when absent or outside 50-95. */
export function generalHandoffThresholdOf(body: unknown): number | null {
  const pct = settingNumberOf(body, GENERAL_HANDOFF_THRESHOLD_SETTING);
  return pct !== null && pct >= 50 && pct <= 95 ? pct : null;
}

/** Where the General's handoff stands, as its ring shows it. */
export type GeneralHandoffStatus = 'coming' | 'running' | 'failed' | null;

/**
 * What the General's ring shows for its handoff. Only the General's chat; a
 * status the daemon already reported wins; otherwise "coming" from the
 * threshold (inclusive) of the configured limit.
 */
export function generalHandoffStatusOf(input: {
  general: boolean;
  used: number;
  limit: number | null;
  thresholdPct: number;
  reported?: GeneralHandoffStatus;
}): GeneralHandoffStatus {
  if (!input.general) return null;
  if (input.reported) return input.reported;
  if (!input.limit || input.limit <= 0) return null;
  const share = Math.round((input.used / input.limit) * 100);
  return share >= input.thresholdPct ? 'coming' : null;
}

export type GeneralContextWindow = {
  /** The configured limit; null while loading, when unreadable, or off this chat. */
  tokens: number | null;
  /** The handoff threshold in percent of the limit; the daemon's default until the answer comes. */
  thresholdPct: number;
  saving: boolean;
  /** Saves `tokens`; resolves false when the daemon refused it. */
  save: (tokens: number) => Promise<boolean>;
};

/** Reads (and writes) the limit, only for the General's chat: other chats ask nothing. */
export function useGeneralContextWindow(enabled: boolean): GeneralContextWindow {
  const [tokens, setTokens] = useState<number | null>(null);
  const [thresholdPct, setThresholdPct] = useState(GENERAL_HANDOFF_THRESHOLD_DEFAULT_PCT);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!enabled) { setTokens(null); return; }
    let live = true;
    let lastRefreshAt = 0;

    const apply = (body: unknown) => {
      if (!live) return;
      setTokens(generalContextWindowOf(body));
      setThresholdPct(generalHandoffThresholdOf(body) ?? GENERAL_HANDOFF_THRESHOLD_DEFAULT_PCT);
    };

    const refresh = () => {
      lastRefreshAt = Date.now();
      void fetch('/api/ui/settings', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((body: unknown) => { apply(body); })
        .catch(() => { if (live) setTokens(null); });
    };

    refresh();

    const stopSettings = onSettingsChanged((key) => {
      if (key !== null && !GENERAL_RING_SETTINGS.has(key)) return;
      refresh();
    });

    // Another tab or the daemon may have changed the limit: re-read when the
    // user looks again. No polling under 30 s; focus/visibility only.
    const onReturn = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (Date.now() - lastRefreshAt < RETURN_REFRESH_MIN_MS) return;
      refresh();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);

    return () => {
      live = false;
      stopSettings();
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [enabled]);
  const save = useCallback(async (value: number) => {
    setSaving(true);
    try {
      const r = await fetch('/api/ui/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: GENERAL_CONTEXT_WINDOW_SETTING, value: String(value) }),
      });
      if (r.ok) {
        setTokens(value);
        announceSettingsChanged(GENERAL_CONTEXT_WINDOW_SETTING);
      }
      return r.ok;
    } catch {
      return false;
    } finally {
      setSaving(false);
    }
  }, []);
  return { tokens, thresholdPct, saving, save };
}
