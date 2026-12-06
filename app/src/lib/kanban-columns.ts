/**
 * Which board column a task lands in, as a pure function so the page stays a
 * wiring layer and the tests need no DOM.
 *
 * The status comes from the database at runtime, not from the type system: a
 * row written by an older version or by hand can carry a value the board has
 * no column for (TIM-0101: `CANCELLED`). Indexing the columns with it threw
 * "Cannot read properties of undefined (reading 'push')" and took the whole
 * page down. An unknown status is a task that no longer runs, so it joins DONE
 * — never BLOCKED, which asks for a human.
 *
 * When the daemon sends `chain_stage` (Uhrwerk), a root card is sorted by that
 * stage: finished code with an open review sits in Review, not Done. Without
 * the field the board keeps the status-only layout of older daemons.
 */

export const BOARD_STATUSES = ['PENDING', 'IN_PROGRESS', 'DONE', 'BLOCKED'] as const;
export type BoardStatus = (typeof BOARD_STATUSES)[number];

/** Native columns of the board, including the derived Review lane. */
export const BOARD_COLUMNS = ['PENDING', 'IN_PROGRESS', 'REVIEW', 'DONE', 'BLOCKED'] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export type ChainStage =
  | 'todo'
  | 'in_progress'
  | 'review'
  | 'rework'
  | 'integrate'
  | 'done'
  | 'stuck'
  | 'dropped';

export function columnStatus(status: string): BoardStatus {
  return (BOARD_STATUSES as readonly string[]).includes(status) ? (status as BoardStatus) : 'DONE';
}

/** Map a derived chain stage onto a board column. */
export function columnForStage(stage: ChainStage): BoardColumn {
  switch (stage) {
    case 'todo':
      return 'PENDING';
    case 'in_progress':
    case 'rework':
      return 'IN_PROGRESS';
    case 'review':
    case 'integrate':
      return 'REVIEW';
    case 'stuck':
      return 'BLOCKED';
    case 'done':
    case 'dropped':
      return 'DONE';
  }
}

type BoardTask = {
  status: string;
  chain_stage?: ChainStage | null;
};

/** Prefer `chain_stage` when the daemon sends it; else fall back to `status`. */
export function boardColumnFor(task: BoardTask): BoardColumn {
  const stage = task.chain_stage;
  if (stage) return columnForStage(stage);
  return columnStatus(task.status);
}

export function groupByColumn<T extends BoardTask>(tasks: readonly T[]): Record<BoardColumn, T[]> {
  const byCol: Record<BoardColumn, T[]> = {
    PENDING: [],
    IN_PROGRESS: [],
    REVIEW: [],
    DONE: [],
    BLOCKED: [],
  };
  for (const t of tasks) byCol[boardColumnFor(t)].push(t);
  return byCol;
}
