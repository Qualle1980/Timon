/**
 * The rule book at work: it stays bounded, a full one still learns, workers get the most useful
 * rules, and the General gets the pinned ones and its own, the same text all day. Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-playbook-card-'));
process.env.TIMON_DENIED_BACKENDS = '';

const { db } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const {
  dormantRules, getPattern, keepRule, listShownRules, markRule, pinRule, recordOccurrence,
} = await import('./lesson-patterns.js');
const { GENERAL_MAX_CHARS, GENERAL_MAX_RULES, PLAYBOOK_MAX } = await import('./playbook.js');
const { buildPlaybookCard, playbookCardBlock } = await import('./playbook-card.js');

const DAY = new Date(2026, 11, 15, 9).getTime();
const NEXT_DAY = DAY + 24 * 60 * 60 * 1000;

function hints(on: boolean): void {
  setSetting('TIMON_LESSON_HINTS_ENABLED', on ? '1' : '0');
  invalidateSettingsCache();
}

function learn(name: string, at: number, taskType = 'code'): string {
  return recordOccurrence(
    { candidateKey: `key-${name}`, taskId: `task-${name}`, taskType, project: null, at, ruleAfter: 1 },
    [{ fingerprint: name, label: name, advice: `Avoid ${name}` }],
  )[0]!.id;
}
const helpful = (id: string, chain: string) => markRule(id, { subject: `chain:${chain}`, source: 'judge', tag: 'helpful' });

beforeEach(() => {
  for (const table of ['lesson_patterns', 'lesson_pattern_events', 'lesson_pattern_marks', 'lesson_rule_marks']) db.exec(`DELETE FROM ${table}`);
  hints(true);
});

test('a full book lets the weakest go for the new rule, and deletes nothing', () => {
  const ids = Array.from({ length: PLAYBOOK_MAX }, (_, i) => learn(`r${i}`, 100 + i));
  pinRule(ids[0]!, true);
  for (const id of ids.slice(2)) helpful(id, 'a');
  assert.equal(listShownRules().length, PLAYBOOK_MAX);

  const fresh = learn('fresh', 999);
  const shown = listShownRules().map((rule) => rule.id);
  assert.equal(shown.length, PLAYBOOK_MAX);
  assert.ok(shown.includes(fresh), 'a full book still learns');
  assert.ok(shown.includes(ids[0]!), 'the pinned one stays, oldest and unmarked as it is');
  assert.deepEqual(dormantRules(5).map((rule) => [rule.id, rule.dormant_reason]), [[ids[1], 'capped']]);

  assert.equal(keepRule(ids[1]!), true);
  assert.equal(getPattern(ids[1]!)!.dormant_at, null, 'what the person brings back stays');
  assert.equal(listShownRules().length, PLAYBOOK_MAX);
});

test('the shown rules come the most useful first', () => {
  const old = learn('old', 1);
  const recent = learn('recent', 2);
  assert.deepEqual(listShownRules().map((rule) => rule.id), [recent, old]);
  helpful(old, 'a');
  assert.deepEqual(listShownRules().map((rule) => rule.id), [old, recent]);
});

test('the General is told no worker rule but the pinned ones, bounded, and nothing without one or with hints off', () => {
  const id = learn('a blind retry', 1);
  learn('the unpinned one', 2);
  assert.equal(buildPlaybookCard(), '');
  pinRule(id, true);
  helpful(id, 'a');
  assert.match(buildPlaybookCard(), /^# Lessons from evaluated work\n.*\n- \[r-.{4}\] helpful=1 harmful=0 :: Avoid a blind retry\n\n$/);
  for (let i = 0; i < 9; i += 1) pinRule(learn(`${i} ${'long '.repeat(50)}`, 10 + i), true);
  const card = buildPlaybookCard();
  assert.ok(card.trimEnd().length <= GENERAL_MAX_CHARS);
  assert.ok(card.split('\n').filter((line) => line.startsWith('- ')).length <= GENERAL_MAX_RULES);
  hints(false);
  assert.equal(playbookCardBlock('m-1', DAY), '');
});

test('the General is told what its own runs taught, without a pin', () => {
  learn('a worker habit', 1);
  learn('reporting before the checks', 2, 'general_run');
  const card = buildPlaybookCard();
  assert.match(card, /Avoid reporting before the checks/);
  assert.doesNotMatch(card, /worker habit/);
});

test('the rules in the block are noted against the conversation that got it', () => {
  const own = learn('announcing a link too early', 1, 'general_run');
  learn('a worker habit', 2);
  playbookCardBlock('m-shown', NEXT_DAY + 24 * 60 * 60 * 1000);
  const noted = db.prepare(`SELECT pattern_id FROM lesson_rule_shown WHERE task_id = 'm-shown'`).all();
  assert.deepEqual(noted, [{ pattern_id: own }]);
});

test('the block stays the same text within a day and follows the book on the next', () => {
  const id = learn('a cached rule', 1);
  pinRule(id, true);
  const morning = playbookCardBlock('m-1', DAY);
  assert.match(morning, /Avoid a cached rule/);
  markRule(id, { subject: 'person', source: 'person', tag: 'harmful' });
  assert.equal(playbookCardBlock('m-1', DAY + 3_600_000), morning);
  assert.equal(playbookCardBlock('m-1', NEXT_DAY), '');
});
