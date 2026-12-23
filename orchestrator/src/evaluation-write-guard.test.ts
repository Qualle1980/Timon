/**
 * Write guard of the evaluator (plan §4.10): only `evaluation.ts` writes the
 * `evaluations` table and only `evaluation-ci.ts` writes `evaluation_ci`,
 * only `evaluation-feedback.ts` writes the person's votes, only
 * `evaluation-judge.ts` writes the model's opinions and `evaluation-lessons.ts` its
 * looks at waiting rules, no
 * route module imports a function that writes them, and no agent tool
 * (`bin/mcp-tools-*.mjs`) names them. An agent could otherwise raise its own score.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const src = dirname(fileURLToPath(import.meta.url));
const bin = join(src, '..', 'bin');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

const WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE)\s+(evaluations|evaluation_ci|evaluation_feedback|evaluation_judgements|evaluation_lesson_reviews|live_observations)\b/i;
const OWNER: Record<string, string> = { evaluations: 'evaluation.ts', evaluation_ci: 'evaluation-ci.ts', evaluation_feedback: 'evaluation-feedback.ts', evaluation_judgements: 'evaluation-judge.ts', evaluation_lesson_reviews: 'evaluation-lessons.ts', live_observations: 'live-observer.ts' };

test('only the evaluator modules write their tables', () => {
  const offenders: string[] = [];
  for (const file of sources(src)) {
    const text = readFileSync(file, 'utf8');
    const match = WRITE_RE.exec(text);
    if (!match) continue;
    const rel = relative(src, file).split(sep).join('/');
    if (rel !== OWNER[match[1]!.toLowerCase()]) offenders.push(`${rel} writes ${match[1]}`);
  }
  assert.deepEqual(offenders, []);
});

test('no route imports a writing function of the evaluator', () => {
  const writers = /\b(evaluateChain|evaluateChainSafely|evaluatePlan|evaluateRun|sweepEvaluations|recordIntegrationCi|recordVote|judgeJobs|judgeRuns|judgeFinishedJobs|askTheModel|reviewWaitingLessons|adoptAdvice|discardAdvice|watchEvaluations)\b/;
  const offenders: string[] = [];
  for (const file of sources(join(src, 'plugins-bundled'))) {
    const rel = relative(src, file).split(sep).join('/');
    if (rel === 'plugins-bundled/general/index.ts') continue; // starts the watcher, serves nothing
    if (writers.test(readFileSync(file, 'utf8'))) offenders.push(rel);
  }
  assert.deepEqual(offenders, []);
});

test('no agent tool names the evaluator', () => {
  const offenders = readdirSync(bin)
    .filter((name) => name.startsWith('mcp-tools-') && name.endsWith('.mjs'))
    .filter((name) => /evaluations?\b|evaluation_ci|evaluation_feedback|evaluation_judgements|evaluation_lesson_reviews|undo-adoption|\/api\/evaluations/.test(readFileSync(join(bin, name), 'utf8')));
  assert.deepEqual(offenders, []);
});
