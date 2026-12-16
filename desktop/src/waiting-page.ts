import { themeFor } from './data-update.js';
import { FIRST_RUN_THEME } from './first-run-theme.js';
import { shellText } from './shell-i18n.js';
import { bootFraction, type BootStep } from './boot-progress.js';

/** Where startup stands: the service is coming up, then the interface, then the first view, or none made it. */
export type WaitingStep = 'service' | 'interface' | 'workspace' | 'failed';
/** What a page can show: the release check (TODO #439) comes before the window of the startup view. */
export type PageStep = WaitingStep | 'verifying';

const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function waitingCopy(locale: string) {
  const t = shellText(locale);
  const steps = (own: 'service' | 'interface' | 'workspace') => ({
    active: t(`waiting.${own}.active`),
    done: t(`waiting.${own}.done`),
    pending: t(`waiting.${own}.pending`),
  });
  return {
    title: t('waiting.title'),
    hint: t('waiting.hint'),
    restartTitle: t('waiting.restartTitle'),
    restartHint: t('waiting.restartHint'),
    verifying: t('waiting.verifying'),
    verifyingHint: t('waiting.verifyingHint'),
    stillLoading: t('waiting.stillLoading'),
    recovering: t('waiting.recovering'),
    service: steps('service'),
    interface: steps('interface'),
    workspace: steps('workspace'),
    failedTitle: t('waiting.failedTitle'),
    failedDetail: t('waiting.failedDetail'),
    phase: (step: BootStep) => step.phase === 'modules' && step.total
      ? t('waiting.phase.modules', { done: step.done ?? 0, total: step.total })
      : t(`waiting.phase.${step.phase}`),
  };
}

/**
 * Local page shown in the window until the interface answers; no remote document, no script.
 * `restart`: the end of a first setup, where the embedded daemon hands over to the service.
 * `firstRun`: no configuration yet, the onboarding comes next: the page takes
 * its look (Timon theme, its halo).
 *
 * The steps (release check, service, interface) sit in a small card in the
 * bottom-right corner, as the onboarding's "Preparing Timon" card does: a
 * slow computer used to stare at a full-window list of spinners. The centre
 * stays empty, except for the restart's sentence and a failure's explanation.
 */
export function waitingPage(
  locale: string,
  scheme: 'light' | 'dark',
  step: PageStep,
  restart = false,
  firstRun = false,
  progress: BootStep | null = null,
  stillLoading = false,
  recovering = false,
): string {
  const THEME = firstRun ? FIRST_RUN_THEME[scheme] : themeFor(scheme);
  const copy = waitingCopy(locale);
  const state = (own: 'service' | 'interface' | 'workspace'): 'done' | 'active' | 'pending' => {
    if (step === 'verifying') return 'pending';
    if (step === 'workspace') return own === 'workspace' ? 'active' : 'done';
    if (step === 'interface') {
      if (own === 'service') return 'done';
      if (own === 'interface') return 'active';
      return 'pending';
    }
    return own === 'service' ? 'active' : 'pending';
  };
  const row = (own: 'service' | 'interface' | 'workspace') => {
    const s = state(own);
    const line = `<li class="${s}"><span class="mark" aria-hidden="true"></span>${escape(copy[own][s])}</li>`;
    // What the daemon is loading, while it boots or readies the first view.
    const detailFor = (own === 'service' && s === 'active') || (own === 'workspace' && s === 'active');
    if (!detailFor || !progress) return line;
    const percent = Math.round(bootFraction(progress) * 100);
    return line + `<li class="detail"><span>${escape(copy.phase(progress))}</span>`
      + `<span class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width:${percent}%"></span></span></li>`;
  };
  const verifying = step === 'verifying' ? `<li class="active"><span class="mark" aria-hidden="true"></span>${escape(copy.verifying)}</li>` : '';
  const hint = recovering ? copy.recovering
    : stillLoading ? copy.stillLoading
      : step === 'verifying' ? copy.verifyingHint
        : restart ? null
          : copy.hint;
  const card = `<aside class="card" role="status" aria-live="polite"><p class="card-title">${escape(restart ? copy.restartTitle : copy.title)}</p>`
    + `<ul>${verifying}${row('service')}${row('interface')}${row('workspace')}</ul>${hint ? `<p class="muted">${escape(hint)}</p>` : ''}</aside>`;
  const body = step === 'failed'
    ? `<main><h1>${escape(copy.failedTitle)}</h1><p class="muted">${escape(copy.failedDetail)}</p></main>`
    : (restart ? `<main><h1>${escape(copy.restartTitle)}</h1><p class="muted">${escape(copy.restartHint)}</p></main>` : '') + card;
  // The onboarding's halo (`onboarding-shell.tsx`): the primary at 10 %, high on the page.
  const halo = firstRun ? `;background-image:radial-gradient(ellipse 55% 45% at 50% 15%,${THEME.primary}1a,transparent 70%)` : '';
  const { tag, dir } = shellText(locale);
  return `<!doctype html><html lang="${tag}" dir="${dir}"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<title>Timon</title><style>
:root{color-scheme:${scheme}}*{box-sizing:border-box}html,body{height:100%}body{margin:0;background:${THEME.background}${halo};color:${THEME.foreground};font:15px/1.6 system-ui,sans-serif;display:flex;align-items:center;justify-content:center}main{padding:32px;min-width:280px;text-align:center}h1{font-size:24px;line-height:1.3;margin:0 0 12px}.muted{color:${THEME.muted};font-size:13px;margin:0}`
    + `.card{position:fixed;bottom:16px;inset-inline-end:16px;width:min(260px,calc(100vw - 32px));padding:12px 14px;border-radius:14px;background:${THEME.chip};box-shadow:0 10px 30px rgba(0,0,0,.25);font-size:12.5px;line-height:1.4}.card-title{margin:0 0 8px;font-size:13px;font-weight:600}.card .muted{font-size:12px;margin-top:8px}`
    + `ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:7px}li{display:flex;align-items:center;gap:9px;color:${THEME.muted}}li.active,li.done{color:${THEME.foreground}}.mark{width:13px;height:13px;border-radius:50%;border:1.5px solid ${THEME.border};flex:none}li.done .mark{background:${THEME.primary};border-color:${THEME.primary}}li.active .mark{border-color:${THEME.border};border-top-color:${THEME.primary};animation:spin 1s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}li.detail{flex-direction:column;align-items:stretch;gap:5px;padding-inline-start:22px;font-size:12px}.bar{display:block;height:4px;border-radius:2px;background:${THEME.border};overflow:hidden}.bar>span{display:block;height:100%;border-radius:2px;background:${THEME.primary}}@media (prefers-reduced-motion:reduce){li.active .mark{animation:none;border-color:${THEME.primary}}}
</style>${body}</html>`;
}

export const waitingUrl = (
  locale: string,
  scheme: 'light' | 'dark',
  step: PageStep,
  restart = false,
  firstRun = false,
  progress: BootStep | null = null,
  stillLoading = false,
  recovering = false,
): string =>
  `data:text/html;charset=utf-8,${encodeURIComponent(waitingPage(locale, scheme, step, restart, firstRun, progress, stillLoading, recovering))}`;
