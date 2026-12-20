/**
 * The health list's part of the daily briefing. The module `@timon/health` sets the source while it runs, so the
 * briefing names it without importing a plugin, and a switched-off module leaves no section behind.
 */
import type { HealthReport } from './health/types.js';

let source: (() => Promise<HealthReport>) | null = null;

export function setHealthBriefingSource(next: (() => Promise<HealthReport>) | null): void {
  source = next;
}

/** Null when the module is off. */
export async function healthBriefing(): Promise<HealthReport | null> {
  return source ? source() : null;
}

/** The one line when nothing is wrong, and the first line otherwise. */
export function healthSummary(report: HealthReport): { text: string; measured: number; wrong: number; unknown: number } {
  const count = (...states: string[]): number => report.checks.filter((c) => states.includes(c.status)).length;
  const wrong = count('red', 'yellow');
  const unknown = count('unknown');
  const measured = wrong + count('green');
  const text = wrong > 0 ? `${wrong} of ${measured} checks need a look`
    : unknown > 0 ? `nothing wrong found (${measured} checks), ${unknown} could not be measured`
    : `everything is fine (${measured} checks)`;
  return { text, measured, wrong, unknown };
}
