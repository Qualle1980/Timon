/**
 * Base comparison before a step starts (Kap. 5 "Basisvergleich", §0.1 base-drift.ts).
 * same -> continue; drift_outside -> continue (noted); drift_inside / unknown -> hold with base_drift.
 */

export type BaseDriftVerdict = 'same' | 'drift_outside' | 'drift_inside' | 'unknown';

export interface BaseDriftInput {
  /** baseSha recorded at approval (HEAD the inventory was proven against). */
  readonly approvedSha: string | null;
  /** HEAD of targetBranch now. */
  readonly currentSha: string | null;
  /** Files changed since approvedSha; null = could not be determined. */
  readonly changedPaths: readonly string[] | null;
  /** Step paths (folders / file patterns); empty = whole repo. */
  readonly stepPaths: readonly string[];
}

/**
 * Normalize for comparison: forward slashes, no leading "./" or "/", no trailing "/",
 * lower case. Case-folding is deliberate: on case-insensitive file systems a differently
 * cased path is the same file, and a false overlap only holds (the safe side).
 */
function norm(p: string): string {
  let s = p.trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/^\/+/, '').replace(/\/+$/, '');
  return s.toLowerCase();
}

function globToRegExp(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        // "**/" matches zero or more directories; a bare "**" matches anything.
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** A file overlaps a pattern if it equals it, lies below it, or (glob) it or a parent dir matches. */
function overlaps(file: string, pattern: string): boolean {
  if (pattern === '') return true;
  if (/[*?]/.test(pattern)) {
    const re = globToRegExp(pattern);
    const parts = file.split('/');
    for (let i = parts.length; i >= 1; i--) {
      if (re.test(parts.slice(0, i).join('/'))) return true;
    }
    return false;
  }
  return file === pattern || file.startsWith(`${pattern}/`); // portability: git pathspecs always use "/", compared not opened
}

export function baseDriftVerdict(input: BaseDriftInput): BaseDriftVerdict {
  const { approvedSha, currentSha, changedPaths, stepPaths } = input;
  if (!approvedSha || !currentSha) return 'unknown';
  if (approvedSha === currentSha) return 'same';
  if (changedPaths === null) return 'unknown';

  const patterns = stepPaths.map(norm);
  const wholeRepo = patterns.length === 0 || patterns.some((p) => p === '');
  for (const raw of changedPaths) {
    const file = norm(raw);
    if (file === '') continue;
    if (wholeRepo) return 'drift_inside';
    if (patterns.some((p) => overlaps(file, p))) return 'drift_inside';
  }
  return 'drift_outside';
}
