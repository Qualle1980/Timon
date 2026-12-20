/**
 * Whether a studio upload is running right now. Tiny and free of heavy imports so the end-of-workday
 * run can read it without cycles. A job that already computes at Kaggle holds nothing: only the part
 * that needs this PC (preparing and uploading a submit) may delay the power-off.
 */

let uploading = false;

export function studioUploadRunning(): boolean {
  return uploading;
}

export function setStudioUploadRunning(value: boolean): void {
  uploading = value;
}

/**
 * The picture order sent to the Dot by mail: while one is open, the end-of-workday run may wait for the pictures
 * within its own limit. The studio registers the two functions; the end-of-workday run only asks.
 */
export type StudioDotHooks = {
  /** A picture order is open: sent, not all pictures there yet, nothing that ended the wait. */
  pending: () => boolean;
  /** Collects the mailbox now (and moves the job on when all pictures are there). Never throws. */
  poll: () => Promise<void>;
  /** For the health list: whether the mailbox is read while an order is open. */
  health: () => StudioDotHealth;
};

export type StudioDotHealth = {
  /** The person switched the mail link on. */
  enabled: boolean;
  /** Addresses and password are there. */
  ready: boolean;
  /** When the mailbox was last read for an order that is open now; null: none is open. */
  lastOkAt: number | null;
  /** Recent orders that are no longer collected because the sign-in or the program failed. */
  stopped: number;
};

let dotHooks: StudioDotHooks | null = null;

export function setStudioDotHooks(hooks: StudioDotHooks | null): void {
  dotHooks = hooks;
}

export function studioDotPending(): boolean {
  return dotHooks?.pending() ?? false;
}

/** Null: the video studio is not running. */
export function studioDotHealth(): StudioDotHealth | null {
  return dotHooks?.health() ?? null;
}

export async function studioDotPoll(): Promise<void> {
  await dotHooks?.poll();
}
