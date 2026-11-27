'use client';

import { useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { t } from '@/lib/i18n';
import { requestJson, triggerApi } from './api';
import { isOperatorScript, type ScriptAction, type TriggerPublic } from './model';
import { TriggerModal, TriggerModalTitle } from './modal';

export type OperatorScriptState = 'ready' | 'used' | 'changed';

type OperatorScripts = { scripts: Array<{ index: number; state: OperatorScriptState }> };

/** What an approval binds to: the program, argv and folder the person saw. */
export function operatorScriptExpect(script: ScriptAction): { command: string; args: string[]; cwd: string } {
  return { command: script.command, args: [...(script.args ?? [])], cwd: script.cwd };
}

/**
 * P16a F1 (§4.2): how one script of a trigger runs. Fenced by default; an
 * operator script runs on the person's own account, once per approval, and
 * the approval asks for the password again. The daemon refuses every caller
 * but a signed-in superadmin; its refusal is said, never swallowed.
 */
export function OperatorScriptDialog({ trigger, index, onClose, onChanged }: {
  trigger: TriggerPublic;
  index: number;
  onClose: () => void;
  onChanged: () => void;
}): React.ReactElement {
  const ids = useId();
  const operator = isOperatorScript(trigger, index);
  const action = trigger.actions?.[index];
  const script = action?.type === 'script' ? action : null;
  const [state, setState] = useState<OperatorScriptState | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!operator) return;
    let alive = true;
    void requestJson<OperatorScripts>('GET', triggerApi(trigger.id, 'operator-scripts')).then((res) => {
      if (!alive) return;
      if (res.ok) setState(res.data.scripts.find((script) => script.index === index)?.state ?? null);
      else toast.error(res.error);
    });
    return () => { alive = false; };
  }, [operator, trigger.id, index]);

  async function allow(event: React.FormEvent) {
    event.preventDefault();
    if (!password || busy || !script) return;
    setBusy(true);
    // The script shown here is the one allowed: the daemon refuses if it changed meanwhile.
    const res = await requestJson<{ state: OperatorScriptState }>('POST', triggerApi(trigger.id, `operator-scripts/${index}`), {
      password, expect: operatorScriptExpect(script),
    });
    setBusy(false);
    setPassword('');
    if (!res.ok) { toast.error(res.error); return; }
    toast.success(t('triggersPage.operatorScript.allowed'));
    onChanged();
    onClose();
  }

  async function makeFenced() {
    setBusy(true);
    const res = await requestJson('DELETE', triggerApi(trigger.id, `operator-scripts/${index}`));
    setBusy(false);
    if (!res.ok) { toast.error(res.error); return; }
    toast.success(t('triggersPage.operatorScript.madeFenced'));
    onChanged();
    onClose();
  }

  return (
    <TriggerModal onClose={onClose}>
      <TriggerModalTitle testId="operator-script-title">{t('triggersPage.operatorScript.title', { name: trigger.name })}</TriggerModalTitle>
      <p className="mt-3 text-[12.5px] text-muted-foreground" data-testid="operator-script-kind">
        {operator ? t('triggersPage.operatorScript.explainOperator') : t('triggersPage.operatorScript.explainFenced')}
      </p>
      {operator && state && (
        <p className="mt-2 text-[12.5px]" data-testid="operator-script-state">{t(`triggersPage.operatorScript.${state}`)}</p>
      )}
      {script && (
        // code-font: the exact program, arguments and folder being approved
        <pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted px-2 py-1.5 font-mono text-[11.5px]" data-testid="operator-script-command">
          {[script.command, ...(script.args ?? [])].join(' ')}{'\n'}{script.cwd}
        </pre>
      )}
      <form onSubmit={allow} className="mt-4 flex flex-col gap-2">
        <label htmlFor={`${ids}-password`} className="text-[12px] font-medium">{t('triggersPage.operatorScript.password')}</label>
        <Input
          id={`${ids}-password`}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="h-9"
        />
        <div className="mt-2 flex flex-wrap justify-end gap-2">
          {operator && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void makeFenced()}>
              {t('triggersPage.operatorScript.makeFenced')}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('triggersPage.operatorScript.close')}</Button>
          <Button type="submit" size="sm" disabled={!password || busy || !script}>{t('triggersPage.operatorScript.allow')}</Button>
        </div>
      </form>
    </TriggerModal>
  );
}
