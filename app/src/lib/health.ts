/**
 * The state of the install as the daemon reports it (`orchestrator/src/health/types.ts`), for the sign at the top
 * of the cockpit, its list and the morning briefing.
 */
import { daemonMessageText } from '@/lib/api-error';
import { t } from '@/lib/i18n';
import { STEP_LABEL, type WorkdayStepId } from '@/lib/workday-end';

export const HEALTH_STATUSES = ['green', 'yellow', 'red', 'unknown', 'off'] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

export type HealthSentence = { text: string; message?: unknown };
export type HealthCheck = HealthSentence & { id: string; status: HealthStatus; action?: HealthSentence };
export type HealthReport = { at: number; worst: HealthStatus; checks: HealthCheck[] };

const isStatus = (v: unknown): v is HealthStatus => (HEALTH_STATUSES as readonly unknown[]).includes(v);

/** The report in a route's answer; null when there is none yet or it is not one. */
export function healthReportOf(body: unknown): HealthReport | null {
  const report = (body as { report?: Partial<HealthReport> | null } | null)?.report;
  if (!report || typeof report.at !== 'number' || !isStatus(report.worst) || !Array.isArray(report.checks)) return null;
  return { at: report.at, worst: report.worst, checks: report.checks.filter((c) => isStatus(c?.status) && typeof c.text === 'string') };
}

/** A sentence in the reader's language. The daemon names end-of-day steps by id; the reader knows their names. */
export function healthText(sentence: HealthSentence): string {
  const message = sentence.message as { params?: Record<string, unknown> } | null | undefined;
  const steps = message?.params?.steps;
  if (typeof steps !== 'string') return daemonMessageText(sentence.message, sentence.text);
  const names = steps.split(', ').map((id) => {
    const key = Object.prototype.hasOwnProperty.call(STEP_LABEL, id) ? STEP_LABEL[id as WorkdayStepId] : null;
    return key ? t(key) : id;
  });
  return daemonMessageText({ ...message, params: { ...message!.params, steps: names.join(', ') } }, sentence.text);
}

/** The check's sentence and, where there is something to do, that too. */
export function healthCheckLine(check: HealthSentence & { action?: HealthSentence }): string {
  return check.action ? `${healthText(check)} ${healthText(check.action)}` : healthText(check);
}

export function healthSummaryLine(s: { measured: number; wrong: number; unknown: number }): string {
  if (s.wrong > 0) return t('cockpit.briefing.line.healthWrong', { wrong: s.wrong });
  if (s.unknown > 0) return t('cockpit.briefing.line.healthUnknown', { count: s.measured, unknown: s.unknown });
  return t('cockpit.briefing.line.healthOk', { count: s.measured });
}

export const HEALTH_STATE_LABEL: Record<HealthStatus, string> = {
  green: 'cockpit.board.health.green',
  yellow: 'cockpit.board.health.yellow',
  red: 'cockpit.board.health.red',
  unknown: 'cockpit.board.health.unknown',
  off: 'cockpit.board.health.off',
};

const CHECK_LABEL: Readonly<Record<string, string>> = {
  restarts: 'cockpit.board.health.check.restarts',
  stall: 'cockpit.board.health.check.stall',
  disk: 'cockpit.board.health.check.disk',
  memory: 'cockpit.board.health.check.memory',
  backup: 'cockpit.board.health.check.backup',
  workday: 'cockpit.board.health.check.workday',
  signin: 'cockpit.board.health.check.signin',
  dot: 'cockpit.board.health.check.dot',
};

/** A check a newer daemon adds keeps its id as its name. */
export function healthCheckLabel(id: string): string {
  const key = Object.prototype.hasOwnProperty.call(CHECK_LABEL, id) ? CHECK_LABEL[id] : undefined;
  return key ? t(key) : id;
}

const ORDER: Record<HealthStatus, number> = { red: 0, yellow: 1, unknown: 2, green: 3, off: 4 };

/** The list, what matters most first; equal ones keep the daemon's order. */
export function sortedChecks(checks: readonly HealthCheck[]): HealthCheck[] {
  return [...checks].sort((a, b) => ORDER[a.status] - ORDER[b.status]);
}
