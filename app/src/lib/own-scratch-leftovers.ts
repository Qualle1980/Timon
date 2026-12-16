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
};
