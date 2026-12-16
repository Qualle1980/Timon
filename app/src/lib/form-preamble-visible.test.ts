/**
 * Form preamble visibility: hide a question's posted message only when the
 * card in the same thread carries that same text.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { questionCardMessages, showFormPreambleInThread } from './form-preamble-visible';

const REPORT = 'Here is the comparison you need.\n\n| a | b |\n|---|---|\n| 1 | 2 |';

test('kanban_plan preamble always stays in the thread', () => {
  assert.equal(showFormPreambleInThread('kanban_plan', REPORT, [REPORT]), true);
  assert.equal(showFormPreambleInThread('kanban_plan', REPORT, []), true);
});

test('question preamble hides only when a card carries the same message', () => {
  assert.equal(showFormPreambleInThread('question', REPORT, [REPORT]), false);
  assert.equal(showFormPreambleInThread('question', REPORT, [`  ${REPORT}  `]), false);
  assert.equal(showFormPreambleInThread('question', REPORT, []), true, 'old card without message');
  assert.equal(showFormPreambleInThread('question', REPORT, ['other text']), true);
  assert.equal(showFormPreambleInThread('question', REPORT, [null, undefined, '']), true);
});

test('blank preamble is never treated as a duplicate to hide', () => {
  assert.equal(showFormPreambleInThread('question', '   ', ['']), true);
  assert.equal(showFormPreambleInThread('question', '', [REPORT]), true);
});

test('questionCardMessages reads ask cards only, skips kanban forms', () => {
  assert.deepEqual(
    questionCardMessages([
      { tool_name: 'Bash', input: { message: REPORT } },
      { tool_name: 'ask_user', input: { form: { kind: 'series_plan' }, message: REPORT } },
      { tool_name: 'ask_user', input: { questions: [{ question: 'Q?' }], message: REPORT } },
      { tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q2?' }], message: 'second' } },
      { tool_name: 'ask_user', input: { questions: [{ question: 'Q3?' }] } },
    ]),
    [REPORT, 'second'],
  );
});
