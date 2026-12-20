'use client';

/** The search profile: what is searched, what is left out, and the facts the points are given against. */

import { useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/lib/i18n';
import { languageDisplayName } from '@/lib/intl';
import { parseTerms, type JobProfile } from '@/lib/jobs';
import { cn } from '@/lib/utils';

function Field({ label, hint, children }: { label: string; hint: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[13px] font-medium">{label}</label>
      {children(id)}
      <p className="text-[12px] text-muted-foreground">{hint}</p>
    </div>
  );
}

function Toggle({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      <div className="min-w-0">
        <label htmlFor={id} className="text-[13px] font-medium">{label}</label>
        <p className="text-[12px] text-muted-foreground">{hint}</p>
      </div>
    </div>
  );
}

export function ProfileForm({ profile, busy, onSave, onCancel }: {
  profile: JobProfile;
  busy: boolean;
  onSave: (profile: JobProfile) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(profile);
  const [terms, setTerms] = useState(profile.searchTerms.join('\n'));
  const [exclude, setExclude] = useState(profile.excludeTerms.join('\n'));
  const [countries, setCountries] = useState(profile.countries.join(', '));
  const set = (change: Partial<JobProfile>): void => setDraft((d) => ({ ...d, ...change }));

  return (
    <form
      className="flex flex-col gap-5 rounded-xl bg-card px-4 py-4"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave({ ...draft, searchTerms: parseTerms(terms), excludeTerms: parseTerms(exclude), countries: parseTerms(countries) });
      }}
    >
      <Toggle label={t('jobsPage.profile.enabled')} hint={t('jobsPage.profile.enabledHint')} checked={draft.enabled} onChange={(enabled) => set({ enabled })} />
      <Field label={t('jobsPage.profile.about')} hint={t('jobsPage.profile.aboutHint')}>
        {(id) => <Textarea id={id} rows={8} maxLength={6000} value={draft.about} onChange={(e) => set({ about: e.target.value })} />}
      </Field>
      <Field label={t('jobsPage.profile.terms')} hint={t('jobsPage.profile.termsHint')}>
        {(id) => <Textarea id={id} rows={8} value={terms} onChange={(e) => setTerms(e.target.value)} />}
      </Field>
      <Field label={t('jobsPage.profile.exclude')} hint={t('jobsPage.profile.excludeHint')}>
        {(id) => <Textarea id={id} rows={3} value={exclude} onChange={(e) => setExclude(e.target.value)} />}
      </Field>
      <Toggle label={t('jobsPage.profile.remoteOnly')} hint={t('jobsPage.profile.remoteOnlyHint')} checked={draft.remoteOnly} onChange={(remoteOnly) => set({ remoteOnly })} />
      <fieldset className="flex flex-col gap-1">
        <legend className="text-[13px] font-medium">{t('jobsPage.profile.workTime')}</legend>
        <div className="flex flex-wrap gap-1">
          {(['any', 'full', 'part'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={draft.workTime === value}
              onClick={() => set({ workTime: value })}
              className={cn('rounded-md px-3 py-1.5 text-[12px] font-medium', draft.workTime === value ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground hover:text-foreground')}
            >
              {t(`jobsPage.workTime.${value}`)}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1">
        <legend className="text-[13px] font-medium">{t('jobsPage.profile.languages')}</legend>
        <div className="flex flex-wrap gap-4">
          {(['de', 'en'] as const).map((code) => (
            <label key={code} className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                checked={draft.languages.includes(code)}
                onChange={(e) => set({ languages: e.target.checked ? [...draft.languages, code] : draft.languages.filter((l) => l !== code) })}
              />
              {languageDisplayName(code) ?? code}
            </label>
          ))}
        </div>
        <p className="text-[12px] text-muted-foreground">{t('jobsPage.profile.languagesHint')}</p>
      </fieldset>
      <Field label={t('jobsPage.profile.countries')} hint={t('jobsPage.profile.countriesHint')}>
        {(id) => <Input id={id} className="max-w-40" value={countries} onChange={(e) => setCountries(e.target.value)} />}
      </Field>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy}>{t('common.save')}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}
