/**
 * A count that has not been read yet must not look like a real zero.
 * Returns the formatted count once the daemon answered; otherwise the
 * neutral loading mark the surface shows in its place.
 */
export function honestCount(
  loaded: boolean,
  count: number,
  format: (n: number) => string,
  loadingMark: string,
): string {
  return loaded ? format(count) : loadingMark;
}
