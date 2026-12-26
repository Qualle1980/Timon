/**
 * P15: a review is run by another provider family than the code it judges.
 *
 * A different role name proves nothing: the reviewer seeded for a pilot inherits the
 * pilot's LLM (TIM-0082), so without this rule Claude reviewed Claude's code. The
 * route is decided at spawn on the FINAL backend (after a quota redirect), against
 * every builder of the chain. Two accounts of one vendor are one family; a router
 * whose real vendor cannot be told (a CLI that routes to any model) proves nothing.
 * No independent route: the review is refused with the reason, never run on the
 * builder's family, never passed.
 *
 * Pure: the dispatcher hands in what it reads (missions, profiles, cooldowns).
 */
import { productModelBrands } from './backends/builtin-declarations.js';

/** Logo keys of the providers (`brand`, `modelBrands`) mapped onto the vendor that runs the model. */
const VENDOR_OF_BRAND: Readonly<Record<string, string>> = Object.freeze({
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  chatgpt: 'openai',
  xai: 'xai',
  grok: 'xai',
  moonshot: 'moonshot',
  deepseek: 'deepseek',
  gemini: 'google',
  google: 'google',
});

/** Families asked first for a replacement reviewer: the cross-review pair the product is built around. */
const PREFERRED_FAMILIES: readonly string[] = ['anthropic', 'xai'];

export function familyOfBrand(brand: string | null | undefined): string | null {
  if (!brand) return null;
  return VENDOR_OF_BRAND[brand.toLowerCase()] ?? null;
}

/** The vendor a model name belongs to, from the fragments the providers declare (`modelBrands`). */
export function familyOfModel(model: string | null | undefined): string | null {
  if (!model) return null;
  const name = model.toLowerCase();
  const hit = productModelBrands().find(({ match }) => name.includes(match.toLowerCase()));
  return hit ? familyOfBrand(hit.brand) : null;
}

export interface LlmRun {
  readonly backend: string;
  readonly model: string | null;
}

export interface ReviewRouteDeps {
  /** The switch (`TIMON_REVIEW_INDEPENDENT_PROVIDER`). */
  enabled(): boolean;
  /** Backend and model of every mission that wrote code in the chain under review. */
  builders(): readonly LlmRun[];
  /** Vendor family of a backend running a model; null when it cannot be told. */
  family(backend: string, model: string | null): string | null;
  /** Backends that could take the review instead, in the product's order. */
  candidates(): readonly string[];
  /** The model a replacement would run (its default): the vendor is judged on it, and it is
   *  named on the launch so the agent's own model never follows the review to another provider. */
  candidateModel(backend: string): string | null;
  /** Installed, enabled, not sidelined, and able to run a review. */
  usable(backend: string): boolean;
  /** The provider every review should run on when it can (`TIMON_REVIEW_PREFERRED_BACKEND`), or null. */
  preferred?(): string | null;
}

export type ReviewRoute =
  | { ok: true; backend: string; model: string | null; switched: boolean }
  | { ok: false; reason: string; builders: string; cause: 'unknown' | 'none' };

export function independentReviewRoute(backend: string, model: string | null, deps: ReviewRouteDeps): ReviewRoute {
  const planned = { ok: true as const, backend, model, switched: false };
  // A named review provider (the maintainer, 04/12/2026: "the review always goes through Codex") comes
  // first, wherever the review was planned, as long as it can run it and, with independence
  // on, is not the vendor that wrote the code. Otherwise the usual route below.
  const preferred = deps.preferred?.() ?? null;
  if (preferred && deps.usable(preferred)) {
    const preferredModel = preferred === backend ? model : deps.candidateModel(preferred);
    const independent = !deps.enabled() || (() => {
      const family = deps.family(preferred, preferredModel);
      return family !== null && deps.builders().every((run) => deps.family(run.backend, run.model) !== family);
    })();
    if (independent) return { ok: true, backend: preferred, model: preferredModel, switched: preferred !== backend };
  }
  if (!deps.enabled()) return planned;
  const builders = deps.builders();
  // Code set DONE by hand has no builder mission: any family is independent of it.
  if (builders.length === 0) return planned;
  const unknown = builders.filter((run) => deps.family(run.backend, run.model) === null);
  if (unknown.length > 0) {
    const names = [...new Set(unknown.map((run) => run.backend))].join(', ');
    return {
      ok: false,
      builders: names,
      cause: 'unknown',
      reason: `No independent review can run: the code was written on ${names}, whose model vendor cannot be told, `
        + 'so no reviewer can be proven to be another one. Review it yourself, or run the code task again on a provider whose vendor is known.',
    };
  }
  const taken = new Set(builders.map((run) => deps.family(run.backend, run.model) as string));
  const own = deps.family(backend, model);
  if (own !== null && !taken.has(own)) return planned;

  // A replacement is judged on the model it would run: a gateway may serve the builder's vendor by default.
  const familyOf = (candidate: string): string | null => {
    const candidateModel = deps.candidateModel(candidate);
    return candidateModel === null ? null : deps.family(candidate, candidateModel);
  };
  const ranked = (candidate: string): number => {
    const index = PREFERRED_FAMILIES.indexOf(familyOf(candidate) ?? '');
    return index === -1 ? PREFERRED_FAMILIES.length : index;
  };
  const replacement = deps.candidates()
    .map((candidate, order) => ({ candidate, order }))
    .sort((a, b) => ranked(a.candidate) - ranked(b.candidate) || a.order - b.order)
    .map(({ candidate }) => candidate)
    .find((candidate) => {
      const family = familyOf(candidate);
      return family !== null && !taken.has(family) && deps.usable(candidate);
    });
  if (replacement) return { ok: true, backend: replacement, model: deps.candidateModel(replacement), switched: true };
  const names = [...taken].join(', ');
  return {
    ok: false,
    builders: names,
    cause: 'none',
    reason: `No independent review can run: the code was written by ${names}, and no provider of another vendor is installed, `
      + 'enabled and available. Activate or sign in to a provider of another vendor (Claude or Grok), then set the review to TODO again.',
  };
}
