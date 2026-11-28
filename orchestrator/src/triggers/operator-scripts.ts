/**
 * P16a F1 (§4.2): operator scripts. An approved trigger script runs inside the
 * fence by default. A person may mark one script as an operator script: it
 * then runs on the operator's own account, outside the fence, and only with a
 * one-time approval (`once`) that its next run uses up. The schedule kind of
 * approval (`schedule`, bound to the cadence) comes with P16d.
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
import { db } from '../db.js';

export type OperatorScriptState = 'ready' | 'used' | 'changed';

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
  last_run_id: string | null;
  last_run_at: number | null;
};

type Row = Omit<OperatorScript, 'args'> & { args: string };

export type OperatorRun = { command: string; args?: readonly string[]; cwd: string; content: string };

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS trigger_operator_scripts (
  trigger_id TEXT NOT NULL,
  action_index INTEGER NOT NULL,
  command TEXT NOT NULL,
  args TEXT NOT NULL,
  cwd TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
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
  ready = true;
}

function argsOf(run: OperatorRun): string {
  return JSON.stringify([...(run.args ?? [])]);
}

function fromRow(row: Row): OperatorScript {
  let args: string[] = [];
  try { args = JSON.parse(row.args) as string[]; } catch { /* an unreadable row binds to nothing */ }
  return { ...row, args };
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

/** Whether the mark still matches the action as it is saved now. */
export function operatorMatches(mark: OperatorScript, run: OperatorRun): boolean {
  return mark.command === run.command && mark.cwd === run.cwd && JSON.stringify(mark.args) === argsOf(run)
    && mark.content !== '' && mark.content === run.content;
}

/** What the Triggers page shows for a mark against the saved action. */
export function operatorState(mark: OperatorScript, run: OperatorRun | null): OperatorScriptState {
  if (!run || !operatorMatches(mark, run)) return 'changed';
  return mark.runs_left > 0 ? 'ready' : 'used';
}

/** Marks the script as an operator script and allows exactly one run of it as it is now. */
export function grantOperatorRun(triggerId: string, index: number, run: OperatorRun, userId: string, now: number = Date.now()): OperatorScript {
  ensure();
  db.prepare(`
    INSERT INTO trigger_operator_scripts (trigger_id, action_index, command, args, cwd, content, granted_by, granted_at, runs_left)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT (trigger_id, action_index) DO UPDATE SET
      command = excluded.command, args = excluded.args, cwd = excluded.cwd, content = excluded.content,
      granted_by = excluded.granted_by, granted_at = excluded.granted_at, runs_left = 1
  `).run(triggerId, index, run.command, argsOf(run), run.cwd, run.content, userId, now);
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
 * Uses up the one-time approval for this run, in one statement: true only when
 * an approval was left and it was given for this very program, argv, folder
 * and file contents.
 */
export function consumeOperatorRun(triggerId: string, index: number, run: OperatorRun, runId: string, now: number = Date.now()): boolean {
  ensure();
  return db.prepare(`
    UPDATE trigger_operator_scripts SET runs_left = 0, last_run_id = ?, last_run_at = ?
    WHERE trigger_id = ? AND action_index = ? AND runs_left > 0 AND command = ? AND args = ? AND cwd = ?
      AND content <> '' AND content = ?
  `).run(runId, now, triggerId, index, run.command, argsOf(run), run.cwd, run.content).changes === 1;
}
