/**
 * Deterministic jitter for retry waits (P22 S0, VISION-024).
 *
 * Every retry wait in Timon used to be an exact number: tasks that died in the
 * same minute were replayed in the same minute, and every task a quota stopped
 * left on the same second once it reopened. A herd hits the provider again
 * all at once, and fails all at once.
 *
 * The spread is a hash of a seed (task or mission id plus attempt), never a
 * random draw: a task's requeue backoff is recomputed in five places (planning,
 * log line, due check, agent requeue, boot requeue) and they must all see the
 * same number. Tests need no mocked `Math.random` either.
 *
 * The jitter only STRETCHES a wait (factor 1 to 1 + spread), never shortens
 * it: every existing guarantee of the form "waits at least N" stays true.
 *
 * Off by default (`TIMON_RETRY_JITTER`): until it is switched on, every
 * caller gets the bare number it always had. `settings.ts` installs the gate;
 * a process that never loads the settings keeps the jitter off.
 *
 * Pure apart from that gate: no clock, no other state.
 */

let jitterGate: () => boolean = () => false;

/** Installs what decides whether the jitter applies (`settings.ts`; tests). */
export function setRetryJitterGate(gate: () => boolean): void {
  jitterGate = gate;
}

/** Whether seeded waits are stretched at all. A gate that throws (no database yet) = off. */
export function retryJitterEnabled(): boolean {
  try {
    return jitterGate() === true;
  } catch {
    return false;
  }
}

/** Spread used when the caller names none: up to +20 % of the nominal wait. */
export const DEFAULT_JITTER_SPREAD = 0.2;

/** FNV-1a, 32 bits, over the UTF-16 code units of `text`. */
function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** A number in [0, 1), the same for the same seed, every time. */
export function jitterUnit(seed: string): number {
  // One avalanche round (murmur3 finaliser): FNV-1a alone keeps nearby seeds
  // ("task:1", "task:2") close in the low bits.
  let h = fnv1a32(seed);
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 0x1_0000_0000;
}

/** `nominalMs` stretched by a factor in [1, 1 + spread], chosen by `seed`. */
export function jitteredMs(nominalMs: number, seed: string, spread: number = DEFAULT_JITTER_SPREAD): number {
  if (!(nominalMs > 0)) return Math.max(0, nominalMs || 0);
  const s = Math.max(0, spread);
  return Math.round(nominalMs * (1 + s * jitterUnit(seed)));
}
