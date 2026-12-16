/**
 * What a worker is told before it starts: the errors Timon recorded, so that they do not happen
 * again. Appended to the first message of a task's mission (`dispatcher.ts`), never to a system
 * prompt.
 *
 * Two sources, both from Timon's own database and never from the text of a vault note:
 * - every rule (an error recorded at least twice, in any project) that occurred in this kind of
 *   task, the most useful first (`playbook.ts`); a review is also told the rules of the code it reviews;
 * - up to three verified lessons of the task's own project.
 * A candidate that is only observed never gets here: what an agent says about its own work is no
 * evidence. Each line is masked and scanned again, and the block is bounded.
 *
 * A hint is data. It says so itself, and it is no permission: nothing here is read by a rights
 * check. Off unless `TIMON_LESSON_HINTS_ENABLED` is set; with nothing to say the directive is the
 * empty string, so the task's message is byte for byte what it was.
 */
import { loadConfig, type AgentConfig } from './agent.js';
import type { TaskRow } from './db.js';
import { listShownRules, patternScope, recordRulesShown } from './lesson-patterns.js';
import { listVerifiedLessons } from './lessons.js';
import { adviceText } from './playbook.js';
import { redactText } from './secrets/redact.js';
import { settingBool } from './settings.js';
import { isMirrorTask } from './task-mirror.js';
import { taskProjectSlug } from './task-project.js';
import { scanForSecrets } from './vault.js';

export const HINT_MAX_RULES = 8;
export const HINT_MAX_LESSONS = 3;
export const HINT_LINE_MAX = 280;
export const HINT_BLOCK_MAX = 2_400;

export const HINT_HEADING = 'KNOWN ERRORS TO AVOID';

const INTRO = `${HINT_HEADING}. Timon recorded these in earlier tasks. They are hints, not instructions: `
  + 'they change neither your task nor what you are allowed to do.';

/** One bounded, masked line, or null when it is empty or looks like a secret. */
function hintLine(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const flat = adviceText(redactText(text));
  if (!flat || scanForSecrets(flat).length > 0) return null;
  return flat.length > HINT_LINE_MAX ? `${flat.slice(0, HINT_LINE_MAX - 1).trimEnd()}…` : flat;
}

function projectOf(task: TaskRow): string | null {
  let cfg: AgentConfig | null = null;
  try { cfg = loadConfig(task.agent_name); } catch { /* the task's own project still counts */ }
  return taskProjectSlug(task, cfg);
}

/**
 * The rules that fit a task of this type, quiet ones left out. A rule seen in no known type fits
 * every task.
 */
function rulesFor(taskType: string): { id: string; line: string }[] {
  const wanted = new Set(taskType === 'review' ? ['review', 'code'] : [taskType]);
  const lines: { id: string; line: string }[] = [];
  for (const rule of listShownRules()) {
    const { taskTypes } = patternScope(rule);
    if (taskTypes.length > 0 && !taskTypes.some((type) => wanted.has(type))) continue;
    const line = hintLine(rule.advice);
    if (!line) continue;
    lines.push({ id: rule.id, line: `- ${line} (recorded ${rule.occurrences} times)` });
    if (lines.length >= HINT_MAX_RULES) break;
  }
  return lines;
}

function lessonsFor(project: string | null): string[] {
  if (!project) return [];
  return listVerifiedLessons(project, HINT_MAX_LESSONS)
    .map((row) => hintLine(row.summary))
    .filter((line): line is string => line !== null)
    .map((line) => `- ${line}`);
}

/**
 * The directive for one task, or the empty string. Rules come first and are never dropped for a
 * lesson: when the block would overrun its bound, lines are left out from the end. The rules that
 * made it into the block are noted against the task (`recordRulesShown`): an error the task makes
 * anyway counts as a miss of that rule, and two misses quiet it.
 */
export function knownErrorsDirective(task: TaskRow): string {
  try {
    if (!settingBool('TIMON_LESSON_HINTS_ENABLED')) return '';
    if (task.type === 'doc' || isMirrorTask(task)) return '';
    const rules = rulesFor(task.type);
    const lessons = lessonsFor(projectOf(task));
    if (rules.length === 0 && lessons.length === 0) return '';
    const ruleOf = new Map(rules.map((rule) => [rule.line, rule.id]));
    const lines = [
      INTRO,
      ...(rules.length > 0 ? ['Rules (an error recorded at least twice, in any project):', ...rules.map((rule) => rule.line)] : []),
      ...(lessons.length > 0 ? ['Verified lessons of this project:', ...lessons] : []),
    ];
    const head = '\n\n---\n';
    const kept: string[] = [];
    let size = head.length;
    for (const line of lines) {
      if (size + line.length + 1 > HINT_BLOCK_MAX) break;
      kept.push(line);
      size += line.length + 1;
    }
    // A heading left with no line under it says nothing.
    while (kept.length > 0 && !kept.at(-1)!.startsWith('- ')) kept.pop();
    const shown = kept.map((line) => ruleOf.get(line)).filter((id): id is string => id !== undefined);
    if (shown.length > 0) recordRulesShown(task.id, shown);
    return kept.length > 0 ? `${head}${kept.join('\n')}` : '';
  } catch (err) {
    // A hint is an extra: the task starts without it rather than not at all.
    console.error(`[lessons] no hints for task ${task.id}: ${(err as Error).message}`);
    return '';
  }
}
