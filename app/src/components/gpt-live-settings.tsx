'use client';

import { useRef, useState, type ReactElement, type ReactNode } from 'react';
import { AudioLines, KeyRound, Volume2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { t } from '@/lib/i18n';
import {
  notifyGptLiveChanged, useGeminiLiveStatus, useGptLiveStatus, type GeminiLiveStatus, type GptLiveStatus,
} from '@/lib/gpt-live/status';

const GPT_LIVE_SETTING = 'TIMON_GPT_LIVE_ENABLED';
const GEMINI_LIVE_SETTING = 'TIMON_GEMINI_LIVE_ENABLED';
const USE_GPT_LIVE_SETTING = 'TIMON_VOICE_USE_GPT_LIVE';
const GEMINI_VOICE_SETTING = 'TIMON_GEMINI_LIVE_VOICE';

type PublicSecretRow = { id: string; name: string };

/** The sentences that differ between the two voices; the rest is shared. */
type VoiceCopy = { title: string; description: string; enable: string; enableDescription: string; key: string; placeholder: string; note: string };

async function putSetting(key: string, value: boolean | string): Promise<void> {
  const res = await fetch('/api/ui/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, value: typeof value === 'string' ? value : value ? '1' : '0' }),
  });
  if (!res.ok) throw new Error(String(res.status));
}

/**
 * One voice in the Voice pane: its on/off switch and the API key it uses.
 *
 * The key is written to the secrets vault with no grant, so no agent ever
 * receives it in its environment — only the daemon reads it to open a
 * session. Like every vault value, it is never shown again once stored.
 */
function LiveVoiceSettings({ status, refresh, settingKey, copy, children }: {
  status: GptLiveStatus | GeminiLiveStatus;
  refresh: () => Promise<void>;
  settingKey: string;
  copy: VoiceCopy;
  children?: ReactNode;
}): ReactElement {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  const toggle = async (enabled: boolean) => {
    setBusy(true); setError(''); setSaved('');
    try {
      await putSetting(settingKey, enabled);
      await refresh();
      notifyGptLiveChanged();
    } catch {
      setError(t('gptLiveSettings.toggleFailed'));
    } finally {
      setBusy(false);
    }
  };

  const saveKey = async () => {
    const value = draft.trim();
    if (!value) return;
    setBusy(true); setError(''); setSaved('');
    try {
      const list = await fetch('/api/ui/secrets', { cache: 'no-store' });
      if (!list.ok) throw new Error(String(list.status));
      const { secrets = [] } = (await list.json()) as { secrets?: PublicSecretRow[] };
      const existing = secrets.find((row) => row.name === status.secretName);
      const res = existing
        ? await fetch(`/api/ui/secrets/${encodeURIComponent(existing.id)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ value }),
        })
        : await fetch('/api/ui/secrets', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: status.secretName, value, grants: [], note: copy.note }),
        });
      if (!res.ok) throw new Error(String(res.status));
      setDraft('');
      setSaved(t('gptLiveSettings.keySaved'));
      await refresh();
      notifyGptLiveChanged();
    } catch (e) {
      setError((e as Error).message === '403' ? t('gptLiveSettings.keyForbidden') : t('gptLiveSettings.keyFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-8 max-w-2xl space-y-5">
      <div>
        <h3 className="flex items-center gap-2 text-[13px] font-semibold tracking-[-0.01em]">
          <AudioLines className="size-4" aria-hidden />
          {copy.title}
        </h3>
        <p className="mt-1 max-w-[65ch] text-[12px] leading-snug text-muted-foreground">
          {copy.description}
        </p>
      </div>

      <label className="flex cursor-pointer items-start justify-between gap-6 rounded-lg border border-border p-4">
        <span>
          <span className="block text-[13px] font-medium leading-snug">{copy.enable}</span>
          <span className="mt-0.5 block max-w-[65ch] text-[12px] leading-snug text-muted-foreground">
            {copy.enableDescription}
          </span>
        </span>
        <input
          type="checkbox"
          checked={status.enabled}
          disabled={busy}
          onChange={(event) => { void toggle(event.target.checked); }}
          className="mt-1 size-4 shrink-0 accent-primary"
          aria-label={copy.enable}
        />
      </label>

      {children}

      <div className="rounded-lg border border-border p-4">
        <p className="flex items-center gap-2 text-[13px] font-medium leading-snug">
          <KeyRound className="size-3.5" aria-hidden />
          {copy.key}
          <span className={status.hasKey ? 'text-[12px] font-normal text-emerald-600' : 'text-[12px] font-normal text-muted-foreground'}>
            {status.hasKey ? t('gptLiveSettings.keyPresent') : t('gptLiveSettings.keyMissing')}
          </span>
        </p>
        <p className="mt-0.5 max-w-[65ch] text-[12px] leading-snug text-muted-foreground">
          {t('gptLiveSettings.keyDescription', { name: status.secretName })}
        </p>
        <form
          className="mt-3 flex flex-wrap items-center gap-2"
          onSubmit={(event) => { event.preventDefault(); void saveKey(); }}
        >
          <Input
            type="password"
            autoComplete="off"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={status.hasKey ? t('gptLiveSettings.keyReplacePlaceholder') : copy.placeholder}
            aria-label={copy.key}
            className="h-7 max-w-xs text-[12px]"
          />
          <Button type="submit" variant="outline" size="sm" className="h-7 text-[12px]" disabled={busy || !draft.trim()}>
            {status.hasKey ? t('gptLiveSettings.replaceKey') : t('gptLiveSettings.saveKey')}
          </Button>
        </form>
        {saved && <p role="status" className="mt-2 text-[12px] text-emerald-600">{saved}</p>}
        {error && <p role="alert" className="mt-2 text-[12px] text-destructive">{error}</p>}
        {status.enabled && !status.hasKey && (
          <p className="mt-2 text-[12px] text-amber-600">{t('gptLiveSettings.needsKey')}</p>
        )}
      </div>
    </section>
  );
}

/** Gemini Live, the default voice of the conversation (key in the vault as GEMINI_API_KEY). */
export function GeminiLiveSettings(): ReactElement | null {
  const { status, refresh } = useGeminiLiveStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [listening, setListening] = useState(false);
  const playing = useRef<HTMLAudioElement | null>(null);
  // Module disabled, or a caller without access: the section simply isn't there.
  if (!status) return null;

  // A short sample of the chosen voice, spoken by Google with the vault key.
  const listen = async (voice: string) => {
    setListening(true); setError('');
    playing.current?.pause();
    try {
      const res = await fetch('/api/ui/gemini-live/voice-sample', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ voice, text: t('geminiLiveSettings.sample', { voice }) }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const url = URL.createObjectURL(await res.blob());
      const audio = new Audio(url);
      audio.addEventListener('ended', () => URL.revokeObjectURL(url), { once: true });
      playing.current = audio;
      await audio.play();
    } catch {
      setError(t('geminiLiveSettings.sampleFailed'));
    } finally {
      setListening(false);
    }
  };

  // Empty restores Google's default voice. Takes effect from the next conversation.
  const chooseVoice = async (voice: string) => {
    setBusy(true); setError('');
    try {
      await putSetting(GEMINI_VOICE_SETTING, voice);
      await refresh();
      notifyGptLiveChanged();
    } catch {
      setError(t('geminiLiveSettings.voiceFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <LiveVoiceSettings
      status={status}
      refresh={refresh}
      settingKey={GEMINI_LIVE_SETTING}
      copy={{
        title: t('geminiLiveSettings.title'),
        description: t('geminiLiveSettings.description'),
        enable: t('geminiLiveSettings.enable'),
        enableDescription: t('geminiLiveSettings.enableDescription'),
        key: t('geminiLiveSettings.key'),
        placeholder: 'AIza…',
        note: 'Gemini Live voice (daemon only)',
      }}
    >
      {/* A div, not a label: the label would hand the Listen button's click to the list. */}
      <div className="flex items-start justify-between gap-6 rounded-lg border border-border p-4">
        <span>
          <span className="block text-[13px] font-medium leading-snug">{t('geminiLiveSettings.voice')}</span>
          <span className="mt-0.5 block max-w-[65ch] text-[12px] leading-snug text-muted-foreground">
            {t('geminiLiveSettings.voiceDescription')}
          </span>
          {error && <span role="alert" className="mt-1 block text-[12px] text-destructive">{error}</span>}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <select
            aria-label={t('geminiLiveSettings.voice')}
            value={status.voice ?? ''}
            disabled={busy}
            onChange={(event) => { void chooseVoice(event.target.value); }}
            className="h-8 w-44 rounded-md border border-input bg-background px-2 text-[12px]"
          >
            <option value="">{t('geminiLiveSettings.voiceDefault')}</option>
            {(status.voices ?? []).map((voice) => <option key={voice} value={voice}>{voice}</option>)}
          </select>
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-[12px]"
            title={t('geminiLiveSettings.listenTitle')}
            disabled={!status.voice || listening || !status.hasKey}
            onClick={() => { if (status.voice) void listen(status.voice); }}
          >
            <Volume2 className="size-3.5" aria-hidden />
            {t('geminiLiveSettings.listen')}
          </Button>
        </span>
      </div>
    </LiveVoiceSettings>
  );
}

/** GPT-Live: kept, used only when its own switch selects it over Gemini Live. */
export function GptLiveSettings(): ReactElement | null {
  const { status, refresh } = useGptLiveStatus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!status) return null;

  const choose = async (on: boolean) => {
    setBusy(true); setError('');
    try {
      await putSetting(USE_GPT_LIVE_SETTING, on);
      await refresh();
      notifyGptLiveChanged();
    } catch {
      setError(t('gptLiveSettings.toggleFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <LiveVoiceSettings
      status={status}
      refresh={refresh}
      settingKey={GPT_LIVE_SETTING}
      copy={{
        title: t('gptLiveSettings.title'),
        description: t('gptLiveSettings.description'),
        enable: t('gptLiveSettings.enable'),
        enableDescription: t('gptLiveSettings.enableDescription'),
        key: t('gptLiveSettings.key'),
        placeholder: 'sk-…',
        note: 'GPT-Live voice (daemon only)',
      }}
    >
      <label className="flex cursor-pointer items-start justify-between gap-6 rounded-lg border border-border p-4">
        <span>
          <span className="block text-[13px] font-medium leading-snug">{t('gptLiveSettings.preferred')}</span>
          <span className="mt-0.5 block max-w-[65ch] text-[12px] leading-snug text-muted-foreground">
            {t('gptLiveSettings.preferredDescription')}
          </span>
          {error && <span role="alert" className="mt-1 block text-[12px] text-destructive">{error}</span>}
        </span>
        <input
          type="checkbox"
          checked={!!status.preferred}
          disabled={busy}
          onChange={(event) => { void choose(event.target.checked); }}
          className="mt-1 size-4 shrink-0 accent-primary"
          aria-label={t('gptLiveSettings.preferred')}
        />
      </label>
    </LiveVoiceSettings>
  );
}
