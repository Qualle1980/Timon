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
