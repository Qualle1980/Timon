/**
 * Parsing of the verdict of a `review` task (done_comment → pass / changes_requested
 * / unknown).
 *
 * A separate module WITHOUT runtime imports: this parser is consumed both by
 * the verification-loop (which decides on a code respawn or a merge) and by the
 * dispatcher (dispatch gate of pre-created merge tasks). Moving it out of
 * `verification-loop.ts` avoids creating an import cycle there and allows
 * testing it without opening the SQLite database.
 */

export type Verdict = 'pass' | 'changes_requested' | 'cannot_review' | 'unknown';
/** One acceptance criterion the reviewer judged (phase 3 plans): its number from 1, met or not. */
export type CriterionVerdict = { n: number; met: boolean };
/**
 * `criteria`: present only when the review judged the package's acceptance criteria.
 * `notes`: on a `pass` that stands over a `changes_requested` (every criterion met, a check
 * green, nothing blocking; or the General's acceptance), the findings the reviewer wrote: they
 * travel with the merge as notes, they block nothing.
 * `settledBy`: why a `pass` stands over the reviewer's own word.
 */
export type ParsedReview = {
  verdict: Verdict;
  feedback: string | null;
  criteria?: CriterionVerdict[];
  notes?: string | null;
  settledBy?: 'criteria_met' | 'general';
};

/** Normalises a verdict token, tolerating the common synonyms a
 *  reviewer may produce despite the contract (approved/lgtm = pass;
 *  request(s)_changes / needs_changes / changes_needed = changes_requested).
 *  Reduces the number of `unknown` verdicts (which stall the chain). */
function normalizeVerdict(raw: unknown): Verdict {
  const v = String(raw ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (v === 'pass' || v === 'approved' || v === 'approve' || v === 'lgtm' || v === 'ok') return 'pass';
  if (
    v === 'changes_requested' || v === 'request_changes' || v === 'requests_changes' ||
    v === 'needs_changes' || v === 'changes_needed' || v === 'rejected' || v === 'reject'
  ) {
    return 'changes_requested';
  }
  if (v === 'cannot_review' || v === 'not_reviewable' || v === 'could_not_review') return 'cannot_review';
  return 'unknown';
}

const FINDING_FIELD = /"([A-Za-z_]+)"\s*:\s*(?:"((?:[^"\\]|\\.)*)|(-?\d+(?:\.\d+)?))/g;
const FINDING_WHERE = ['file', 'path', 'location', 'line'];
const FINDING_WHAT = ['title', 'issue', 'problem', 'finding', 'message', 'description', 'evidence'];
const FINDING_FIX = ['fix', 'suggested_fix', 'suggestion', 'recommendation'];

/**
 * One finding as a sentence: `src/a.js:12 (medium): what is wrong. Fix: what to do`. A reviewer
 * writes it as a JSON object; the coder and the rule book read words. `raw` may be the object's
 * text cut short (a stored rule). Null when no known field holds a word.
 */
export function findingText(raw: unknown): string | null {
  const fields = new Map<string, string>();
  const put = (key: string, value: unknown): void => {
    const text = typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s+/g, ' ').trim() : '';
    if (text) fields.set(key.toLowerCase(), text);
  };
  if (typeof raw === 'string') {
    for (const m of raw.matchAll(FINDING_FIELD)) {
      let value = m[2] ?? m[3] ?? '';
      try { value = JSON.parse(`"${value}"`) as string; } catch { /* cut inside an escape: as it stands */ }
      put(m[1]!, value);
    }
  } else if (typeof raw === 'object' && raw !== null) {
    for (const [key, value] of Object.entries(raw)) put(key, value);
  }
  const of = (keys: readonly string[]): string[] => keys.map((k) => fields.get(k)).filter((v): v is string => v !== undefined);
  const what = of(FINDING_WHAT).join(' ');
  const fix = of(FINDING_FIX).join(' ');
  if (!what && !fix) return null;
  const where = [of(FINDING_WHERE).join(':'), fields.has('severity') ? `(${fields.get('severity')!})` : ''].filter(Boolean).join(' ');
  return [where ? `${where}:` : '', what, fix ? `Fix: ${fix}` : ''].filter(Boolean).join(' ');
}

/** Tries to extract structured feedback (`suggested_fixes`/`findings`) from a
 *  JSON block present in the comment, even if the JSON is truncated: first a
 *  strict parse, then a minimal repair (closing the open
 *  braces/brackets). Returns null if nothing usable. */
function extractJsonFeedback(comment: string): string | null {
  const start = comment.indexOf('{');
  if (start < 0) return null;
  const candidate = comment.slice(start);
  for (const text of [candidate, repairTruncatedJson(candidate)]) {
    if (!text) continue;
    try {
      const j = JSON.parse(text) as { suggested_fixes?: unknown; findings?: unknown };
      const fix = typeof j.suggested_fixes === 'string' && j.suggested_fixes.trim()
        ? j.suggested_fixes.trim() : null;
      const find = Array.isArray(j.findings)
        ? j.findings.map((f) => `- ${typeof f === 'string' ? f : findingText(f) ?? JSON.stringify(f)}`).join('\n')
        : null;
      if (fix ?? find) return fix ?? find;
    } catch { /* try the repaired variant, then give up */ }
  }
  return null;
}

/** Closes the strings/arrays/objects left open by a truncation, to
 *  make a partial JSON parsable "best effort". Ignores braces
 *  inside strings. Returns null if there is nothing to repair (already balanced). */
function repairTruncatedJson(text: string): string | null {
  const stack: string[] = [];
  let inStr = false;
  let escaped = false;
  for (const ch of text) {
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (!inStr && stack.length === 0) return null;
  let out = text;
  if (inStr) out += '"';
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i];
  return out;
}

/**
 * Extracts the verdict from a review done_comment. Robust to truncation
 * (broken shell arg, the model's max_tokens, etc.): the contract now requires
 * a plain 1st line `verdict: pass|changes_requested`, which survives
 * any cut of the optional JSON that follows. Order of attempts:
 *   1. a `verdict:` token anywhere in the text (tolerant regex) — covers
 *      the plain 1st line AND a verdict inline in the JSON;
 *   2. strict JSON if the comment starts with `{` (legacy / rich feedback);
 *   3. otherwise `unknown` → the chain escalates (BLOCKED + notify).
 * The `changes_requested` feedback is taken from the JSON (repaired if truncated) then,
 * failing that, from the raw text.
 */
export function parseReviewVerdict(comment: string | null): ParsedReview {
  if (!comment) return { verdict: 'unknown', feedback: null };
  const trimmed = comment.trim();

  // 1. Plain verdict token, anywhere (1st line of the new contract, or
  //    inline in a JSON, even truncated, as long as the key survives).
  // `"?` before the separator tolerates the JSON key form `"verdict":` (closing
  // quote between the word and the `:`) as much as the free form `verdict:`.
  const m = /verdict\s*"?\s*[:=]\s*"?(pass|approved?|lgtm|ok|changes[ _-]?requested|requests?[ _-]?changes|needs[ _-]?changes|changes[ _-]?needed|rejected?|cannot[ _-]?review|not[ _-]?reviewable|could[ _-]?not[ _-]?review)"?/i.exec(comment);
  if (m) {
    const v = normalizeVerdict(m[1]);
    if (v === 'pass') return passUnlessSevere(comment, trimmed);
    // The reviewer could not reach the commit or run its checks: a fact about its
    // environment, never about the code (cycle test 3c, 04/12/2026).
    if (v === 'cannot_review') return { verdict: 'cannot_review', feedback: trimmed };
    if (v === 'changes_requested') {
      const fbMatch = /suggested[ _-]?fixes\s*[:=]\s*([\s\S]+?)(?:\n\s*\n|$)/i.exec(comment);
      return changesUnlessSettled(comment, extractJsonFeedback(comment) ?? (fbMatch ? fbMatch[1]!.trim() : trimmed));
    }
  }

  // 2. Strict JSON (legacy 100% JSON comment without an isolated verdict line).
  if (trimmed.startsWith('{')) {
    try {
      const j = JSON.parse(trimmed) as { verdict?: unknown };
      const v = normalizeVerdict(j.verdict);
      if (v === 'pass') return passUnlessSevere(comment, trimmed);
      if (v === 'cannot_review') return { verdict: 'cannot_review', feedback: trimmed };
      if (v === 'changes_requested') return changesUnlessSettled(comment, extractJsonFeedback(comment) ?? trimmed);
    } catch { /* broken JSON and no recoverable verdict token → unknown */ }
  }

  return { verdict: 'unknown', feedback: null };
}

/**
 * A `pass` that still names a critical or high finding is not one: the coder answers it first.
 * Nor is a `pass` that says an acceptance criterion is not met (fail-closed, phase 3); a review
 * that judged no criterion keeps today's meaning.
 */
function passUnlessSevere(comment: string, trimmed: string): ParsedReview {
  const criteria = parseCriteria(comment);
  const withCriteria = criteria.length ? { criteria } : {};
  if (hasSevereFinding(comment)) {
    return { verdict: 'changes_requested', feedback: extractJsonFeedback(comment) ?? trimmed, ...withCriteria };
  }
  const unmet = criteria.filter((c) => !c.met);
  if (unmet.length) {
    const which = unmet.map((c) => c.n).join(', ');
    return {
      verdict: 'changes_requested',
      feedback: `Acceptance criteria not met: ${which}.\n\n${extractJsonFeedback(comment) ?? trimmed}`,
      criteria,
    };
  }
  return { verdict: 'pass', feedback: null, ...withCriteria };
}

/**
 * A `changes_requested` that the review's own record answers (live test 09/12/2026: a correct
 * booking module refused three times for dates before the year 100): every acceptance criterion
 * met, at least one check passed and none failed, and no finding marked critical, high or
 * blocking. Then the wishes are notes and the verdict is `pass`. A review that judged no
 * criterion keeps its `changes_requested`: without criteria nothing proves the work complete.
 */
function changesUnlessSettled(comment: string, feedback: string): ParsedReview {
  const criteria = parseCriteria(comment);
  const withCriteria = criteria.length ? { criteria } : {};
  if (criteria.length > 0 && criteria.every((c) => c.met) && reviewRanChecks(comment) && !hasBlockingFinding(comment)) {
    return { verdict: 'pass', feedback: null, criteria, notes: feedback, settledBy: 'criteria_met' };
  }
  return { verdict: 'changes_requested', feedback, ...withCriteria };
}

/**
 * Whether the review marks any finding as blocking: a severity critical, high or blocking in
 * its JSON (`hasSevereFinding`), or written as plain text (`severity: high`). Read wide on
 * purpose: it decides whether a refusal may be turned into a pass.
 */
export function hasBlockingFinding(comment: string | null): boolean {
  if (hasSevereFinding(comment)) return true;
  return /severity\W{0,4}(critical|high|blocking)\b/i.test(comment ?? '');
}

/** What the General decided about a review (`review_decide`), as the task records it. */
export type ReviewDecision = {
  decision: 'accept' | 'send_back';
  reason: string;
  /** For `send_back`: the General's exact instructions for the coder. */
  instructions?: string;
  /** Who decided: the General's agent name, or the person or operator who called the route. */
  by: string;
  at: number;
};

/** The recorded decision of `tasks.review_decision`, or null (none, or unreadable). */
export function parseReviewDecision(raw: string | null | undefined): ReviewDecision | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as Partial<ReviewDecision>;
    if ((j.decision !== 'accept' && j.decision !== 'send_back') || typeof j.reason !== 'string') return null;
    return {
      decision: j.decision,
      reason: j.reason,
      ...(typeof j.instructions === 'string' ? { instructions: j.instructions } : {}),
      by: typeof j.by === 'string' ? j.by : 'unknown',
      at: typeof j.at === 'number' ? j.at : 0,
    };
  } catch {
    return null;
  }
}

/**
 * The verdict a review stands for: its own comment, unless the General settled it. The
 * General's acceptance is a `pass` (the reviewer's findings become notes); a send-back is a
 * `changes_requested` carrying the General's instructions. Every reader that moves a chain
 * (verification loop, merge gate, plan stage) reads this, never the bare comment.
 */
export function effectiveReviewVerdict(task: { done_comment: string | null; review_decision?: string | null }): ParsedReview {
  const own = parseReviewVerdict(task.done_comment);
  const decided = parseReviewDecision(task.review_decision);
  if (!decided) return own;
  const withCriteria = own.criteria ? { criteria: own.criteria } : {};
  if (decided.decision === 'accept') {
    return { verdict: 'pass', feedback: null, ...withCriteria, notes: own.feedback ?? own.notes ?? null, settledBy: 'general' };
  }
  return { verdict: 'changes_requested', feedback: decided.instructions ?? decided.reason, ...withCriteria, settledBy: 'general' };
}

/**
 * The acceptance criteria a review judged: the JSON field `criteria`
 * (`[{"n": 1, "met": true}]`) or plain lines (`criterion 1: met`,
 * `criterion 2: not met - why`). A criterion named twice keeps its worst answer.
 */
export function parseCriteria(comment: string | null): CriterionVerdict[] {
  const found = new Map<number, boolean>();
  const put = (n: number, met: boolean) => {
    if (!Number.isInteger(n) || n < 1 || n > 20) return;
    found.set(n, (found.get(n) ?? true) && met);
  };
  for (const line of (comment ?? '').split(/\r?\n/)) {
    const m = /^\s*[-*]?\s*criteri(?:on|a)\s*#?(\d+)\s*[:=-]+\s*(not[ _-]?met|unmet|met)\b/i.exec(line);
    if (m) put(Number(m[1]), m[2]!.toLowerCase() === 'met');
  }
  const start = (comment ?? '').indexOf('{');
  if (start >= 0) {
    const text = (comment as string).slice(start);
    for (const candidate of [text, repairTruncatedJson(text)]) {
      if (!candidate) continue;
      try {
        const j = JSON.parse(candidate) as { criteria?: unknown };
        if (Array.isArray(j.criteria)) {
          j.criteria.forEach((c, i) => {
            if (typeof c !== 'object' || c === null) return;
            const { n, met } = c as { n?: unknown; met?: unknown };
            if (typeof met === 'boolean') put(typeof n === 'number' ? n : i + 1, met);
          });
        }
        break;
      } catch { /* the repaired variant, then nothing */ }
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([n, met]) => ({ n, met }));
}

/** One check a reviewer reports having run, and how it ended. */
export type CheckResult = { name: string; result: 'pass' | 'fail' | 'not-run' };

/** The `checks:` lines of a review comment, one check per line: `checks: npm test -> pass`. */
export function parseChecks(comment: string | null): CheckResult[] {
  const out: CheckResult[] = [];
  for (const line of (comment ?? '').split(/\r?\n/)) {
    const m = /^\s*checks?\s*:\s*(.+?)\s*(?:->|\u2192|=>)\s*(pass(?:ed)?|fail(?:ed)?|not[ _-]?run)\b/i.exec(line);
    if (!m) continue;
    const word = m[2]!.toLowerCase();
    const result: CheckResult['result'] = word.startsWith('pass') ? 'pass' : word.startsWith('fail') ? 'fail' : 'not-run';
    out.push({ name: m[1]!.slice(0, 200), result });
  }
  return out;
}

/** Whether the review names at least one check that passed and none that failed. */
export function reviewRanChecks(comment: string | null): boolean {
  const checks = parseChecks(comment);
  return checks.some((c) => c.result === 'pass') && !checks.some((c) => c.result === 'fail');
}

/** Whether the optional JSON of a review names a finding of severity critical, high or blocking. */
export function hasSevereFinding(comment: string | null): boolean {
  const start = (comment ?? '').indexOf('{');
  if (start < 0) return false;
  const text = (comment as string).slice(start);
  // The JSON as reviews write it, in a ```json block: what follows its last brace (the closing
  // fence, a sign-off) made the whole text unreadable, and a high finding passed unseen.
  const closed = text.slice(0, text.lastIndexOf('}') + 1);
  for (const candidate of [text, closed, repairTruncatedJson(text)]) {
    if (!candidate) continue;
    try {
      const j = JSON.parse(candidate) as { findings?: unknown };
      return Array.isArray(j.findings) && j.findings.some((f) =>
        typeof f === 'object' && f !== null && /^(critical|high|blocking)$/i.test(String((f as { severity?: unknown }).severity ?? '')));
    } catch { /* the repaired variant, then nothing */ }
  }
  return false;
}
