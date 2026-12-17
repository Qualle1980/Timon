/**
 * Model alias shown in the composer. Empty until the agent's details have
 * landed: the chat mounts with a placeholder agent whose model is unknown,
 * and a catalog default (often "sonnet") must not flash before the real one.
 */
export function composerModelAlias(opts: {
  missionModel: string | null;
  pendingOverride: string | null;
  agentModel: string | undefined;
  detailsReady: boolean;
  catalogDefault: string;
  hasMission: boolean;
}): string {
  const picked = opts.hasMission ? opts.missionModel : opts.pendingOverride;
  if (picked) return picked;
  if (!opts.detailsReady) return '';
  return opts.agentModel || opts.catalogDefault || '';
}
