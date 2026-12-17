/**
 * Shape of the evening leftover notice for Needs you (daemon
 * `/api/own-scratch-leftovers`). Pure helpers stay here so the widget and tests
 * share one place.
 */

export type LeftoverEntry = {
  path: string;
  name: string;
  kind: 'file' | 'directory';
  bytes: number;
  /** False when the evening list could not finish measuring; do not treat bytes as a real total. */
  sizeMeasured?: boolean;
  under: string;
  mtimeMs: number;
  files: number;
  dirs: number;
  empty: boolean;
};

export type LeftoversNotice = {
  listedAt: string;
  workDir: string | null;
  count: number;
  bytes: number;
  detail: string;
  entries: LeftoverEntry[];
};

export type LeftoversPayload = {
  notice: LeftoversNotice | null;
  generalAgent: string | null;
  /** Forgotten leftovers the evening adviser still looks at: counted, not listed. 0 or absent without an adviser. */
  adviserWaiting?: number;
};
