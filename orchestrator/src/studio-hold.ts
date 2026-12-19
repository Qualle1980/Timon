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
};

let dotHooks: StudioDotHooks | null = null;

export function setStudioDotHooks(hooks: StudioDotHooks | null): void {
  dotHooks = hooks;
}

export function studioDotPending(): boolean {
  return dotHooks?.pending() ?? false;
}

export async function studioDotPoll(): Promise<void> {
  await dotHooks?.poll();
}
