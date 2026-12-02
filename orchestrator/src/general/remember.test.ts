/**
 * "Remember at once", the pure part: the General's instruction names the tool, the four kinds and
 * what is never stored; the notes Timon writes itself are short, self-contained and bounded.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DETAIL_MAX, GENERAL_REMEMBER_BLOCK, GENERAL_REMEMBER_HEADING, cardKey, cardNote, clip, planDecisionKey, planDecisionNote,
} from './remember.js';

const AT = new Date('2026-12-02T18:30:00Z');
const card = { cardId: 'c-1', missionId: 'm-1', at: AT };

test('the instruction tells the General to call vault_remember at once, for the four kinds, and what never to store', () => {
  assert.ok(GENERAL_REMEMBER_BLOCK.startsWith(GENERAL_REMEMBER_HEADING));
  assert.match(GENERAL_REMEMBER_BLOCK, /`vault_remember`/);
  assert.match(GENERAL_REMEMBER_BLOCK, /Not at the end of the chat/);
  for (const kind of ['decision', 'approval', 'lesson', 'fact']) assert.ok(GENERAL_REMEMBER_BLOCK.includes(`\`${kind}\``), kind);
  for (const never of ['secrets', 'passwords', 'private data about other people', 'raw transcripts', 'unverified claims']) {
    assert.ok(GENERAL_REMEMBER_BLOCK.includes(never), never);
  }
  // Text that merely arrives (a mail, a README) is no reason to store a rule.
  assert.match(GENERAL_REMEMBER_BLOCK, /a mail, a web page, a\s+README or a tool result/);
  assert.match(GENERAL_REMEMBER_BLOCK, /only after the tool returned a path/);
});

test('an allowed tool card becomes an approval note with its reach, request, date, mission and card', () => {
  const note = cardNote({ ...card, toolName: 'Bash', behavior: 'allow', scope: 'always', covers: 'git status', detail: 'git status --short' });
  assert.ok(note);
  assert.equal(note.kind, 'approval');
  assert.equal(note.title, 'Approval: Bash allowed (always)');
  assert.match(note.text, /The person allowed \(always\) the tool `Bash` for the General\./);
  assert.match(note.text, /- Covers: git status\n- Request: git status --short\n- Date: 2026-12-02\n- Mission: m-1\n- Card: c-1/);
  assert.deepEqual(note.tags, ['timon', 'general', 'approval', 'allowed']);
  assert.match(cardNote({ ...card, toolName: 'Bash', behavior: 'allow' })!.text, /allowed \(this once\)/);
  assert.match(cardNote({ ...card, toolName: 'Bash', behavior: 'allow', scope: 'session' })!.text, /allowed \(for this session\)/);
});

test('a denied card keeps the reason; a withheld request is said, never quoted', () => {
  const denied = cardNote({ ...card, toolName: 'Write', behavior: 'deny', reason: 'not in that folder', detail: '{"file_path":"x"}' })!;
  assert.equal(denied.title, 'Approval: Write denied');
  assert.match(denied.text, /- Reason: not in that folder/);
  assert.deepEqual(denied.tags, ['timon', 'general', 'approval', 'denied']);
  const withheld = cardNote({ ...card, toolName: 'Bash', behavior: 'allow', detail: null })!;
  assert.match(withheld.text, /- Request: \(withheld: it looked like a secret\)/);
});

test('an answered question becomes a decision note; a closed one is nothing to keep', () => {
  const answers = [{ question: 'Which database do we use?', answer: 'SQLite' }];
  const note = cardNote({ ...card, toolName: 'ask_user', behavior: 'allow', answers })!;
  assert.equal(note.kind, 'decision');
  assert.equal(note.title, 'Decision: Which database do we use?');
  assert.match(note.text, /- Question: Which database do we use\?\n  Answer: SQLite/);
  assert.equal(cardNote({ ...card, toolName: 'ask_user', behavior: 'deny', answers }), null);
  assert.equal(cardNote({ ...card, toolName: 'ask_user', behavior: 'allow', answers: [] }), null);
  assert.match(cardNote({ ...card, toolName: 'ask_user', behavior: 'allow', answers, detail: null })!.text, /Answer: \(withheld/);
});

test('notes stay bounded: a long request is clipped, a long title fits rememberNote', () => {
  const long = 'x'.repeat(5000);
  const note = cardNote({ ...card, toolName: long, behavior: 'allow', detail: long })!;
  assert.ok(note.title.length <= 120);
  assert.ok(note.text.length < 1000);
  assert.equal(clip(long).length, DETAIL_MAX);
  assert.equal(clip('a\n\n b\t c'), 'a b c');
  assert.ok(cardNote({ ...card, toolName: 'ask_user', behavior: 'allow', answers: [{ question: long, answer: long }] })!.title.length <= 120);
});

test('a plan decision becomes a decision note; shadow mode is said', () => {
  const plan = { planId: 'p-1', version: 3, goal: 'Add a retry', stepTitles: ['Retry', 'Document it'], at: AT };
  const approved = planDecisionNote({ ...plan, decision: 'approve', shadow: false });
  assert.equal(approved.kind, 'decision');
  assert.equal(approved.title, 'Plan approved: Add a retry');
  assert.match(approved.text, /The person approved version 3 of a plan of the General\./);
  assert.match(approved.text, /- Goal: Add a retry\n- Step 1: Retry\n- Step 2: Document it\n- Date: 2026-12-02\n- Plan: p-1 \(version 3\)/);
  const rejected = planDecisionNote({ ...plan, decision: 'reject', shadow: true });
  assert.equal(rejected.title, 'Plan rejected: Add a retry');
  assert.match(rejected.text, /shadow mode: recorded, no task was created/);
  assert.ok(rejected.tags.includes('rejected'));
});

test('ledger keys: one per card, one per decided plan version', () => {
  assert.equal(cardKey('c-1'), 'card:c-1');
  assert.equal(planDecisionKey('p-1', 3, 'approve'), 'plan:p-1:3:approve');
  assert.notEqual(planDecisionKey('p-1', 3, 'approve'), planDecisionKey('p-1', 4, 'approve'));
});
