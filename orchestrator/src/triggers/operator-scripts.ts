/**
 * P16a F1 (§4.2): operator scripts. An approved trigger script runs inside the
 * fence by default. A person may mark one script as an operator script: it
 * then runs on the operator's own account, outside the fence, and only with a
 * one-time approval (`once`) that its next run uses up, or with a standing
 * approval (`schedule`, P16d-6) for a schedule trigger: it runs at every tick
 * for as long as the trigger keeps the cadence, time zone, program, argv,
 * folder and file contents it was given for (`scheduleFingerprint`).
 *
 * The mark lives here, not in the trigger definition: saving a trigger is open
 * to API tokens, the mark is not. Only a signed-in person who types the
 * password again sets it or allows a run (`plugins-bundled/triggers/routes.ts`).
 * The approval is bound to the program, argv and folder it was given for, and
 * to the contents of the files they run (`content`, the fingerprint taken when
 * the password was typed): an edited action or a rewritten file no longer
 * matches, even once re-approved as a fenced script, and its operator run
 * waits for a new one.
 * There is no silent switch between the two kinds: an operator script without
 * an approval left waits, it never runs fenced instead, and a fenced script
 * that fails never runs on the operator's account.
 *
 * The table is created on first use, like `launch_deferrals`.
 */
import { createHash } from 'node:crypto';
import { db } from '../db.js';

export type OperatorScriptState = 'ready' | 'used' | 'changed' | 'scheduled';

/** `once`: the next run uses it up. `schedule`: every tick of the schedule it is bound to. */
export type OperatorApprovalKind = 'once' | 'schedule';

export type OperatorScript = {
  trigger_id: string;
  action_index: number;
  command: string;
  args: string[];
  cwd: string;
  /** The fingerprint of the files it runs when it was allowed (`operatorContent`). */
  content: string;
  granted_by: string;
  granted_at: number;
  runs_left: number;
  kind: OperatorApprovalKind;
  /** The schedule a `schedule` approval binds to (`scheduleFingerprint`); '' for `once`. */
  schedule_fp: string;
  last_run_id: string | null;
  last_run_at: number | null;
};

type Row = Omit<OperatorScript, 'args'> & { args: string };

export type OperatorRun = { command: string; args?: readonly string[]; cwd: string; content: string; scheduleFp?: string };

/** JSON with the keys of every object sorted: the same config, the same string. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * What a `schedule` approval binds to beside the script: the trigger and its
 * whole schedule config (cron, time zone). '' for a trigger that is not a
 * schedule: nothing from outside may fire a standing approval.
 */
export function scheduleFingerprint(trigger: { id: string; source: string; config: unknown }): string {
  if (trigger.source !== 'schedule') return '';
  return createHash('sha256').update(`${trigger.id}\0${canonical(trigger.config)}`).digest('hex');
}

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS trigger_operator_scripts (
  trigger_id TEXT NOT NULL,
  action_index INTEGER NOT NULL,
  command TEXT NOT NULL,
  args TEXT NOT NULL,
  cwd TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'once',
  schedule_fp TEXT NOT NULL DEFAULT '',
  granted_by TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  runs_left INTEGER NOT NULL DEFAULT 0,
  last_run_id TEXT,
  last_run_at INTEGER,
  PRIMARY KEY (trigger_id, action_index)
) WITHOUT ROWID;
`;

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(TABLE_SQL);
  // A table from before `content`: its approvals bind to no contents, so none is left to use.
  const columns = db.prepare('PRAGMA table_info(trigger_operator_scripts)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'content')) {
    db.exec("ALTER TABLE trigger_operator_scripts ADD COLUMN content TEXT NOT NULL DEFAULT ''");
  }
  // A table from before P16d-6: every approval in it was a one-time one, and stays so.
  if (!columns.some((column) => column.name === 'kind')) {
    db.exec("ALTER TABLE trigger_operator_scripts ADD COLUMN kind TEXT NOT NULL DEFAULT 'once'");
  }
  if (!columns.some((column) => column.name === 'schedule_fp')) {
    db.exec("ALTER TABLE trigger_operator_scripts ADD COLUMN schedule_fp TEXT NOT NULL DEFAULT ''");
  }
  ready = true;
}

function argsOf(run: OperatorRun): string {
  return JSON.stringify([...(run.args ?? [])]);
}

function fromRow(row: Row): OperatorScript {
  let args: string[] = [];
  try { args = JSON.parse(row.args) as string[]; } catch { /* an unreadable row binds to nothing */ }
  return { ...row, args, kind: row.kind === 'schedule' ? 'schedule' : 'once', schedule_fp: row.schedule_fp ?? '' };
}

/** The operator mark of one script action, or null when it runs fenced. */
export function operatorScriptFor(triggerId: string, index: number): OperatorScript | null {
  ensure();
  const row = db.prepare('SELECT * FROM trigger_operator_scripts WHERE trigger_id = ? AND action_index = ?')
    .get(triggerId, index) as Row | undefined;
  return row ? fromRow(row) : null;
}

/** Every operator mark of a trigger, in action order. */
export function operatorScriptsOf(triggerId: string): OperatorScript[] {
  ensure();
  return (db.prepare('SELECT * FROM trigger_operator_scripts WHERE trigger_id = ? ORDER BY action_index')
    .all(triggerId) as Row[]).map(fromRow);
}

/** Whether the mark still matches the action (and, for `schedule`, the schedule) as it is saved now. */
export function operatorMatches(mark: OperatorScript, run: OperatorRun): boolean {
  return mark.command === run.command && mark.cwd === run.cwd && JSON.stringify(mark.args) === argsOf(run)
    && mark.content !== '' && mark.content === run.content
    && (mark.kind !== 'schedule' || (mark.schedule_fp !== '' && mark.schedule_fp === (run.scheduleFp ?? '')));
}

/** What the Triggers page shows for a mark against the saved action. */
export function operatorState(mark: OperatorScript, run: OperatorRun | null): OperatorScriptState {
  if (!run || !operatorMatches(mark, run)) return 'changed';
  if (mark.kind === 'schedule') return 'scheduled';
  return mark.runs_left > 0 ? 'ready' : 'used';
}

/** Marks the script as an operator script and allows exactly one run of it as it is now. */
export function grantOperatorRun(triggerId: string, index: number, run: OperatorRun, userId: string, now: number = Date.now()): OperatorScript {
  ensure();
  db.prepare(`
    INSERT INTO trigger_operator_scripts (trigger_id, action_index, command, args, cwd, content, kind, schedule_fp, granted_by, granted_at, runs_left)
    VALUES (?, ?, ?, ?, ?, ?, 'once', '', ?, ?, 1)
    ON CONFLICT (trigger_id, action_index) DO UPDATE SET
      command = excluded.command, args = excluded.args, cwd = excluded.cwd, content = excluded.content,
      kind = 'once', schedule_fp = '',
      granted_by = excluded.granted_by, granted_at = excluded.granted_at, runs_left = 1
  `).run(triggerId, index, run.command, argsOf(run), run.cwd, run.content, userId, now);
  return operatorScriptFor(triggerId, index)!;
}

/**
 * Marks the script as an operator script and allows it to run at every tick
 * of its schedule, as long as script and schedule stay as they are now
 * (`run.scheduleFp`, never ''). Any change voids it until a person allows it again.
 */
export function grantOperatorSchedule(triggerId: string, index: number, run: OperatorRun, userId: string, now: number = Date.now()): OperatorScript {
  if (!run.scheduleFp) throw new Error('a standing operator approval needs a schedule to bind to');
  ensure();
  db.prepare(`
    INSERT INTO trigger_operator_scripts (trigger_id, action_index, command, args, cwd, content, kind, schedule_fp, granted_by, granted_at, runs_left)
    VALUES (?, ?, ?, ?, ?, ?, 'schedule', ?, ?, ?, 1)
    ON CONFLICT (trigger_id, action_index) DO UPDATE SET
      command = excluded.command, args = excluded.args, cwd = excluded.cwd, content = excluded.content,
      kind = 'schedule', schedule_fp = excluded.schedule_fp,
      granted_by = excluded.granted_by, granted_at = excluded.granted_at, runs_left = 1
  `).run(triggerId, index, run.command, argsOf(run), run.cwd, run.content, run.scheduleFp, userId, now);
  return operatorScriptFor(triggerId, index)!;
}

/** Back to a fenced script: the mark and any approval left go. */
export function clearOperatorScript(triggerId: string, index: number): boolean {
  ensure();
  return db.prepare('DELETE FROM trigger_operator_scripts WHERE trigger_id = ? AND action_index = ?')
    .run(triggerId, index).changes > 0;
}

/** A deleted trigger takes its marks with it. */
export function forgetOperatorScripts(triggerId: string): void {
  ensure();
  db.prepare('DELETE FROM trigger_operator_scripts WHERE trigger_id = ?').run(triggerId);
}

/**
 * Takes the approval for this run, in one statement: true only when one is
 * left and it was given for this very program, argv, folder and file contents.
 * A `once` approval is used up; a `schedule` one stays, and needs the schedule
 * it was given for besides (`run.scheduleFp`).
 */
export function consumeOperatorRun(triggerId: string, index: number, run: OperatorRun, runId: string, now: number = Date.now()): boolean {
  ensure();
  return db.prepare(`
    UPDATE trigger_operator_scripts
    SET runs_left = CASE WHEN kind = 'schedule' THEN runs_left ELSE 0 END, last_run_id = ?, last_run_at = ?
    WHERE trigger_id = ? AND action_index = ? AND runs_left > 0 AND command = ? AND args = ? AND cwd = ?
      AND content <> '' AND content = ?
      AND (kind <> 'schedule' OR (schedule_fp <> '' AND schedule_fp = ?))
  `).run(runId, now, triggerId, index, run.command, argsOf(run), run.cwd, run.content, run.scheduleFp ?? '').changes === 1;
}

/** Tests: forget that the table was checked, so the next use runs the migration again. */
export function resetOperatorTableForTest(): void {
  ready = false;
}
