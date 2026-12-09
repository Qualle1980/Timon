/**
 * Display-only: after compaction the General sometimes ends an answer with
 * `HANDOFF: <path>`. Hide that trailing line in the bubble; leave stored text alone.
 */

const HANDOFF_LINE = /^HANDOFF:\s*\S+/;

/** True when a line is the daemon handoff marker (path required). */
export function isHandoffMarkerLine(line: string): boolean {
  return HANDOFF_LINE.test(line.trim());
}

/**
 * Drop the last non-empty line when it is `HANDOFF: <path>`.
 * Lines earlier in the text stay, including other HANDOFF mentions.
 */
export function hideTrailingHandoffLine(text: string): string {
  if (!text) return text;
  const lines = text.split('\n');
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i]!.trim() !== '') {
      last = i;
      break;
    }
  }
  if (last < 0 || !isHandoffMarkerLine(lines[last]!)) return text;
  const kept = lines.slice(0, last);
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept.pop();
  return kept.join('\n');
}

/**
 * Apply {@link hideTrailingHandoffLine} to the last prose block of an agent
 * message (blocks are rendered in order; the trailing marker sits in the last one).
 */
export function hideTrailingHandoffBlocks(blocks: readonly string[]): string[] {
  if (blocks.length === 0) return [];
  const last = blocks[blocks.length - 1]!;
  const stripped = hideTrailingHandoffLine(last);
  if (stripped === last) return blocks as string[];
  if (stripped === '') return blocks.slice(0, -1);
  return [...blocks.slice(0, -1), stripped];
}
