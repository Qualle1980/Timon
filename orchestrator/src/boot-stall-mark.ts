/**
 * The live event-loop stall monitor, so deferred warm-ups (vault, purge) can
 * name their stretch without threading the monitor through every plugin.
 */

type Marker = { mark(step: string | null): void };

let active: Marker | null = null;

export function setBootStallMarker(marker: Marker | null): void {
  active = marker;
}

export function bootStallMark(step: string | null): void {
  active?.mark(step);
}
