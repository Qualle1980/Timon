'use client';

import { Fragment, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { t } from '@/lib/i18n';
import { requestJson, triggerApi } from './api';
import { isOperatorScript, type ScriptAction, type TriggerPublic } from './model';
import { TriggerModal, TriggerModalTitle } from './modal';

export type OperatorScriptState = 'ready' | 'used' | 'changed' | 'scheduled';

/** `once`: its next run. `schedule` (P16d-6, schedule triggers only): every run of its schedule. */
export type OperatorApprovalKind = 'once' | 'schedule';

type OperatorScripts = { scripts: Array<{ index: number; state: OperatorScriptState }> };

/** What an approval binds to: the program, argv and folder the person saw. */
export function operatorScriptExpect(script: ScriptAction): { command: string; args: string[]; cwd: string } {
  return { command: script.command, args: [...(script.args ?? [])], cwd: script.cwd };
}

/** One value as JSON quotes it: spaces, quotes and line breaks stay visible. */
function quoted(value: string): string {
  return JSON.stringify(value);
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
    // Which button sent the form: the password asked once serves either kind.
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLElement | null;
    const kind: OperatorApprovalKind = submitter?.dataset.kind === 'schedule' && trigger.source === 'schedule' ? 'schedule' : 'once';
    setBusy(true);
    // The script shown here is the one allowed: the daemon refuses if it changed meanwhile.
    const res = await requestJson<{ state: OperatorScriptState }>('POST', triggerApi(trigger.id, `operator-scripts/${index}`), {
      // `once` is the server's default: only a standing approval names its kind.
      password, expect: operatorScriptExpect(script), ...(kind === 'schedule' ? { kind } : {}),
    });
    setBusy(false);
    setPassword('');
    if (!res.ok) { toast.error(res.error); return; }
    toast.success(t(kind === 'schedule' ? 'triggersPage.operatorScript.allowedSchedule' : 'triggersPage.operatorScript.allowed'));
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
        // Program, each argument and folder on a line of their own, quoted:
        // "/opt/tools/backup daily" must never read like "/opt/tools/backup" + "daily".
        <dl
          /* code-font: the exact program, arguments and folder being approved */
          className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 overflow-x-auto rounded bg-muted px-2 py-1.5 font-mono text-[11.5px]"
          data-testid="operator-script-command"
        >
          <dt className="text-muted-foreground">{t('triggersPage.operatorScript.program')}</dt>
          <dd className="break-all" data-testid="operator-script-program">{quoted(script.command)}</dd>
          {(script.args ?? []).length === 0 ? (
            <>
              <dt className="text-muted-foreground">{t('triggersPage.operatorScript.arguments')}</dt>
              <dd className="text-muted-foreground">{t('triggersPage.operatorScript.noArguments')}</dd>
            </>
          ) : (script.args ?? []).map((arg, i) => (
            <Fragment key={i}>
              <dt className="text-muted-foreground">{t('triggersPage.operatorScript.argument', { n: i + 1 })}</dt>
              <dd className="break-all" data-testid="operator-script-arg">{quoted(arg)}</dd>
            </Fragment>
          ))}
          <dt className="text-muted-foreground">{t('triggersPage.operatorScript.folder')}</dt>
          <dd className="break-all" data-testid="operator-script-cwd">{quoted(script.cwd)}</dd>
        </dl>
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
          {trigger.source === 'schedule' && (
            // A standing approval only for a schedule: nothing from outside fires it.
            <Button type="submit" variant="outline" size="sm" disabled={!password || busy || !script} data-kind="schedule" data-testid="operator-script-allow-schedule">
              {t('triggersPage.operatorScript.allowSchedule')}
            </Button>
          )}
          <Button type="submit" size="sm" disabled={!password || busy || !script} data-kind="once">{t('triggersPage.operatorScript.allow')}</Button>
        </div>
      </form>
    </TriggerModal>
  );
}
