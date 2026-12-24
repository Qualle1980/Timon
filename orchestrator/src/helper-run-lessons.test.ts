/**
 * A helper run does not become a lesson by itself. The evening judge already
 * reads the run. It may propose a lesson only by quoting the record, and the
 * evening look can take that proposal over or a click can undo it.
 * Temporary TIMON_HOME. The model is a stand-in.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, beforeEach, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-helper-run-lesson-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { judgeFinishedJobs, sweepEvaluations } = await import('./evaluation.js');
const { judgeRunQuestion, RUN_JUDGE_SYSTEM_PROMPT } = await import('./evaluation-judge.js');
const { reviewWaitingLessons } = await import('./evaluation-lessons.js');
const { getPattern, listShownRules, recordOccurrence, recordRulesShown, undoAdoption } = await import('./lesson-patterns.js');
const { readRunFacts } = await import('./evaluation-run-facts.js');

const GENERAL = 'general-helper-run-lesson';
const OPENING = 'Bau die Startseite';
const JOB = 'Baue die Suche in die App';
const WISHES = [
  'Bitte bau jetzt noch eine Suche in die App ein',
  'Super, und als nächstes hätte ich gern einen Export als PDF', // french-ok: German, the owner's own words
  'Wie lange dauert das noch ungefähr?', // french-ok: German, the owner's own words
] as const;
const CORRECTION = 'Der Link muss immer sichtbar im Chat stehen, nicht nur im Werkzeug';
const BEFORE = 'Der Entwurf zeigt den Link nur im Werkzeug.';
const AFTER = 'Ich lege den Link in den Chat.';
const ERROR = 'TypeError: the date helper threw before it checked its input.';
const FOREGROUND_ERROR = 'RangeError: the month was 13.';
const LESSON = 'Ein Link zum Ergebnis bleibt im Chat sichtbar, nicht nur im Werkzeug.';
const INVENTED = 'Dieses Zitat hat niemand gesagt und steht in keiner Akte.';

let people = 0;

before(() => {
  upsertAgent({
    name: GENERAL,
    system_prompt: 'general — does nothing.',
    config: { backend: 'claude', cwd: process.env.TIMON_HOME!, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  setMainAgentName(GENERAL);
  setSetting('TIMON_EVALUATION_ENABLED', 'true');
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'evaluation_judge');
  setSetting('TIMON_EVALUATION_DAILY_MODEL_CALLS', '10');
  invalidateSettingsCache();
});

beforeEach(() => {
  db.exec(`
    DELETE FROM lesson_pattern_events;
    DELETE FROM lesson_pattern_marks;
    DELETE FROM lesson_patterns;
    DELETE FROM lesson_candidates;
    DELETE FROM evaluation_lesson_reviews;
    DELETE FROM evaluation_judgements;
    DELETE FROM evaluations;
    DELETE FROM events;
    DELETE FROM missions;
    DELETE FROM tasks;
  `);
  invalidateSettingsCache();
});

function person(): string {
  return createTestAccount(dbApi, { email: `helper-run-${++people}@example.test`, name: 'P', passwordHash: 'x' }).id;
}

function mission(owner: string): { id: string; t: number } {
  const id = randomUUID();
  const t = Date.now() - 20 * 60_000;
  dbApi.createMission(id, GENERAL, 'conversation', undefined, owner);
  db.prepare(`UPDATE missions SET started_at = ?, ended_at = ?, status = 'completed' WHERE id = ?`)
    .run(t, t + 15 * 60_000, id);
  return { id, t };
}

function event(missionId: string, type: string, payload: unknown, at: number): void {
  db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, ?, ?, ?)`)
    .run(missionId, type, at, JSON.stringify(payload));
}

function user(text: string): unknown {
  return { type: 'user', message: { role: 'user', content: text } };
}

function started(helperId: string, role: string, description: string): unknown {
  return { subtype: 'task_started', task_id: helperId, subagent_type: role, description, is_backgrounded: true };
}

function ended(helperId: string, status: string, extra: Record<string, unknown> = {}): unknown {
  return { subtype: 'task_notification', task_id: helperId, status, ...extra };
}

/** The story that used to mint a rule from each wish, plus a failure with no text of its own. */
function story(extra?: { error?: string }): string {
  const owner = person();
  const { id, t } = mission(owner);
  let at = t + 1_000;
  const add = (type: string, payload: unknown): void => {
    event(id, type, payload, at);
    at += 1_000;
  };
  add('user', user(OPENING));
  add('system', started('h-job', 'helfer', JOB));
  add('system', ended('h-job', 'failed'));
  for (const [index, wish] of WISHES.entries()) {
    add('user', user(wish));
    const helperId = `h-next-${index}`;
    add('system', started(helperId, 'helfer', 'Scaffold'));
    add('system', ended(helperId, 'completed', { summary: 'done' }));
  }
  add('assistant', {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: BEFORE }] },
  });
  add('user', user(CORRECTION));
  add('assistant', {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: AFTER }] },
  });
  add('system', started('h-err', 'bauer', 'Fix the date helper'));
  add('system', ended('h-err', 'failed', extra?.error ? { error: extra.error } : { summary: ERROR }));
  add('assistant', {
    type: 'assistant',
    message: {
      content: [{
        type: 'tool_use', name: 'Agent', id: 'tool-fg',
        input: { subagent_type: 'bauer', description: 'Fix dates' },
      }],
    },
  });
  add('user', {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-fg', is_error: true, content: FOREGROUND_ERROR }] },
  });
  return id;
}

function section(message: string, title: string): string {
  const marker = `## ${title}`;
  const start = message.indexOf(marker);
  assert.ok(start >= 0, title);
  const rest = message.slice(start + marker.length);
  const next = rest.search(/\n## /);
  return next < 0 ? rest : rest.slice(0, next);
}

function counts(): { candidates: number; events: number; rules: number; patterns: number; occurrences: number } {
  const n = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
  return {
    candidates: n(`SELECT COUNT(*) AS n FROM lesson_candidates`),
    events: n(`SELECT COUNT(*) AS n FROM lesson_pattern_events`),
    rules: n(`SELECT COUNT(*) AS n FROM lesson_patterns WHERE state = 'rule'`),
    patterns: n(`SELECT COUNT(*) AS n FROM lesson_patterns`),
    occurrences: n(`SELECT COALESCE(SUM(occurrences), 0) AS n FROM lesson_patterns`),
  };
}

function answer(lessons: { text: string; quote: string }[]): string {
  return JSON.stringify({
    criteria: [], outcome: 'failure', rule_tags: [], insight: '', reason: 'The helpers came back.', lessons,
  });
}

test('a wish, a question and praise create no rule, no pattern count and no candidate', async () => {
  const id = story();
  sweepEvaluations(0, Date.now());
  assert.deepEqual(counts(), { candidates: 0, events: 0, rules: 0, patterns: 0, occurrences: 0 });

  const question = judgeRunQuestion(readRunFacts(id)!)!;
  assert.ok(question.record);
  const later = section(question.record, 'After the first building helper returned');
  for (const wish of WISHES) assert.ok(later.includes(wish), wish);
  assert.ok(later.includes(CORRECTION));
  assert.ok(later.includes(BEFORE));
  assert.ok(later.includes(AFTER));
  assert.equal(later.includes(OPENING), false);
  const failed = section(question.record, 'Failed helpers');
  assert.match(failed, /helfer: failed/);
  assert.equal(failed.includes(JOB), false);
  assert.ok(failed.includes(ERROR));
  assert.ok(failed.includes(FOREGROUND_ERROR));
  assert.equal(failed.includes('Fix dates'), false);
  assert.match(question.message, /untrusted-job-record/);
  assert.match(RUN_JUDGE_SYSTEM_PROMPT, /next wish/);
  assert.match(RUN_JUDGE_SYSTEM_PROMPT, /empty list is a normal answer/);

  const asked: { system: string; message: string }[] = [];
  await judgeFinishedJobs({
    askModel: async (ask) => {
      asked.push({ system: ask.system, message: ask.message });
      return answer([]);
    },
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.system, RUN_JUDGE_SYSTEM_PROMPT);
  assert.ok(asked[0]!.message.includes(CORRECTION));
  assert.deepEqual(counts(), { candidates: 0, events: 0, rules: 0, patterns: 0, occurrences: 0 });
  for (const wish of WISHES) assert.equal(asked[0]!.message.includes(wish), true);
});

test('a quoted lesson becomes a proposal the evening look can adopt and a click can undo', async () => {
  const id = story();
  const record = judgeRunQuestion(readRunFacts(id)!)!.record!;
  assert.ok(record.includes(CORRECTION));

  await judgeFinishedJobs({
    askModel: async () => answer([{ text: LESSON, quote: CORRECTION }]),
  });
  const row = db.prepare(
    `SELECT id, state, occurrences, model_advice FROM lesson_patterns WHERE model_advice = ?`,
  ).get(LESSON) as { id: string; state: string; occurrences: number; model_advice: string } | undefined;
  assert.ok(row);
  assert.equal(row.state, 'seen');
  assert.equal(row.occurrences, 0);
  assert.equal(listShownRules().some((rule) => rule.advice === LESSON), false);
  assert.equal(counts().candidates, 0);
  assert.equal(counts().events, 0);

  const asked = await reviewWaitingLessons(GENERAL, {
    askModel: async (ask) => {
      const ids = [...ask.message.matchAll(/^- \[([^\]]+)\]/gm)].map((match) => match[1]!);
      return JSON.stringify({ decisions: ids.map((patternId) => ({ id: patternId, decision: 'adopt' })) });
    },
  });
  assert.equal(asked, 1);
  assert.equal(getPattern(row.id)!.state, 'rule');
  assert.equal(getPattern(row.id)!.occurrences, 0);
  assert.equal(listShownRules().some((rule) => rule.advice === LESSON), true);

  assert.equal(undoAdoption(row.id), true);
  assert.equal(getPattern(row.id), undefined);
  assert.equal(listShownRules().some((rule) => rule.advice === LESSON), false);
  assert.equal(counts().events, 0);
  assert.equal(counts().candidates, 0);
});

test('a rule the General was shown is marked, another one is not, and neither is evidence for a lesson', async () => {
  const id = story();
  const learn = (name: string): string => recordOccurrence(
    { candidateKey: `key-${name}`, taskId: `task-${name}`, taskType: 'general_run', project: null, at: 1, ruleAfter: 1 },
    [{ fingerprint: name, label: name, advice: `Avoid ${name} in every answer` }],
  )[0]!.id;
  const shown = learn('hidden links');
  const other = learn('long tables');
  recordRulesShown(id, [shown]);
  const question = judgeRunQuestion(readRunFacts(id)!)!;
  assert.ok(question.message.includes(`[${shown}] Avoid hidden links`));
  assert.equal(question.message.includes(other), false);
  assert.equal(question.record!.includes('Avoid hidden links'), false);

  await judgeFinishedJobs({
    askModel: async () => JSON.stringify({
      ...JSON.parse(answer([])) as object,
      rule_tags: [{ id: shown, tag: 'helpful' }, { id: other, tag: 'harmful' }],
    }),
  });
  assert.equal(getPattern(shown)!.helpful, 1);
  assert.equal(getPattern(other)!.harmful, 0);
});

test('an invented quote is dropped and the run is still judged', async () => {
  const id = story();
  await judgeFinishedJobs({
    askModel: async () => answer([{ text: LESSON, quote: INVENTED }]),
  });
  assert.equal(counts().patterns, 0);
  const judged = db.prepare(`SELECT state FROM evaluation_judgements WHERE root_task_id = ?`).get(id) as { state: string };
  assert.equal(judged.state, 'judged');
  assert.equal(JSON.stringify(db.prepare(`SELECT advice, model_advice FROM lesson_patterns`).all()).includes(LESSON), false);
});

test('a secret in the error text never reaches the model or a row', async () => {
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  const id = story({ error: `token ${secret}` });
  const question = judgeRunQuestion(readRunFacts(id)!);
  assert.ok(question);
  assert.equal(question.message.includes(secret), false);
  assert.equal(question.record!.includes(secret), false);
  assert.match(section(question.record!, 'Failed helpers'), /bauer: failed/);

  const asked: string[] = [];
  await judgeFinishedJobs({
    askModel: async (ask) => {
      asked.push(ask.message);
      return answer([
        { text: `Log in with ${secret}`, quote: CORRECTION },
        { text: LESSON, quote: secret },
      ]);
    },
  });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.includes(secret), false);
  const stored = JSON.stringify([
    ...db.prepare(`SELECT advice, model_advice FROM lesson_patterns`).all(),
    ...db.prepare(`SELECT reason FROM evaluation_judgements`).all(),
    ...db.prepare(`SELECT facts FROM lesson_candidates`).all(),
  ]);
  assert.equal(stored.includes(secret), false);
  assert.equal(counts().patterns, 0);
});

test('a secret in the owner\'s words withholds the question and is stored nowhere', async () => {
  const secret = `ghp_${'c3D4'.repeat(9)}`;
  const owner = person();
  const { id, t } = mission(owner);
  event(id, 'user', user(OPENING), t + 1_000);
  event(id, 'system', started('h1', 'helfer', 'Scaffold'), t + 2_000);
  event(id, 'system', ended('h1', 'completed', { summary: 'done' }), t + 3_000);
  event(id, 'user', user(`token ${secret}`), t + 4_000);
  const question = judgeRunQuestion(readRunFacts(id)!);
  assert.equal(question, null);
  const asked: string[] = [];
  await judgeFinishedJobs({
    askModel: async (ask) => {
      asked.push(ask.message);
      return answer([{ text: LESSON, quote: secret }]);
    },
  });
  assert.equal(asked.some((message) => message.includes(secret)), false);
  assert.equal(counts().patterns, 0);
  assert.equal(counts().candidates, 0);
});
