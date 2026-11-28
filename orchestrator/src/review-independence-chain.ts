/**
 * P15, the daemon side of `review-independence.ts`: who wrote the code a review judges, and
 * whether a backend may run (or keep running) that review. Kept apart from the dispatcher so
 * every path that moves a review mission to another backend (spawn, quota fallback on a
 * follow-up, wake, the chat's backend picker through `switchMissionBackend`) asks the same rule.
 */
import { dbApi, type TaskRow } from './db.js';
import { installedProfiles } from './backends/registry.js';
import { baseBackendId } from './backends/instance-id.js';
import { familyOfBrand, familyOfModel, type LlmRun } from './review-independence.js';
import { settingBool } from './settings.js';

/** Vendor family of a backend running a model: the model's declared vendor, else the provider's own. */
export function providerFamily(backend: string, model: string | null): string | null {
  const base = baseBackendId(backend);
  // Raw profiles, not the overlay: a logo the user picked is no proof of who runs the model.
  const brand = installedProfiles().find((profile) => profile.id === base)?.brand;
  return familyOfModel(model) ?? familyOfBrand(brand);
}

/** Backend and model of every mission that wrote code in the chain `review` judges (all iterations). */
export function chainBuilders(review: TaskRow): LlmRun[] {
  const deps = (() => { try { return JSON.parse(review.deps) as string[]; } catch { return []; } })();
  const codes = new Map<string, TaskRow>();
  const rootId = review.verification_root_id
    ?? deps.map((id) => dbApi.getTask(id)).find((t) => t?.type === 'code')?.verification_root_id
    ?? null;
  if (rootId) {
    for (const t of dbApi.listTasksByVerificationRoot(rootId)) if (t.type === 'code') codes.set(t.id, t);
    const root = dbApi.getTask(rootId);
    if (root?.type === 'code') codes.set(root.id, root);
  }
  for (const id of deps) {
    const t = dbApi.getTask(id);
    if (t?.type === 'code') codes.set(t.id, t);
  }
  return [...codes.values()].flatMap((code) => dbApi.listMissionsByTask(code.id).flatMap((mission): LlmRun[] => {
    // What the mission actually ran on, as its finished turns recorded it: the agent's
    // config may have been repointed since, so it is no evidence of who wrote the code.
    const turns = dbApi.listTurnUsage(mission.id).filter((row) => row.backend);
    if (turns.length > 0) {
      return turns.map((row) => ({ backend: row.backend as string, model: row.used_model ?? row.requested_model ?? null }));
    }
    if (mission.backend_override) return [{ backend: mission.backend_override, model: mission.model_override ?? null }];
    // No recorded turn and no frozen backend: the vendor cannot be told (fail closed).
    return [{ backend: `${mission.agent_name} (no recorded turn)`, model: null }];
  }));
}

/** Families of the builders of `review`'s chain, or null when one of them cannot be told. */
function builderFamilies(review: TaskRow): Set<string> | null {
  const families = new Set<string>();
  for (const run of chainBuilders(review)) {
    const family = providerFamily(run.backend, run.model);
    if (family === null) return null;
    families.add(family);
  }
  return families;
}

/**
 * Why `review` may not continue on `backend` running `model`, or null when it may. For the paths
 * that move a live review mission without the dispatcher: they may keep or move it within the
 * rule, never onto a builder's vendor.
 */
export function reviewIndependenceRefusal(review: TaskRow, backend: string, model: string | null): string | null {
  if (review.type !== 'review' || !settingBool('TIMON_REVIEW_INDEPENDENT_PROVIDER')) return null;
  if (chainBuilders(review).length === 0) return null;
  const families = builderFamilies(review);
  const target = providerFamily(backend, model);
  if (families !== null && target !== null && !families.has(target)) return null;
  return `This mission is the review of code written by ${families ? [...families].join(', ') : 'a provider whose vendor cannot be told'}: `
    + `moving it to ${backend} would not keep the review independent. Send again once the review's own provider is back.`;
}

/**
 * `reviewIndependenceRefusal` for the task a live mission serves, read by the system: a route must
 * not narrow this read to its viewer, or a task hidden from that viewer would lift the rule.
 */
export function missionReviewIndependenceRefusal(taskId: string | null | undefined, backend: string, model: string | null): string | null {
  const review = taskId ? dbApi.getTask(taskId) : undefined;
  return review ? reviewIndependenceRefusal(review, backend, model) : null;
}
