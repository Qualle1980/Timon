/**
 * Which lines of the chat reach the phone (`replies.ts`): what a person is meant to read, once.
 */
import '../../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { dbApi } = await import('../../db.js');
const { MAIN_AGENT_KEY } = await import('../../main-agent.js');
const { upsertAgent } = await import('../../agent.js');
const { replyExcerpt, replyPushOf } = await import('./replies.js');

upsertAgent({ name: 'Jarvis', system_prompt: 'x', config: { backend: 'claude', role: 'orchestrator' } });
dbApi.setSetting(MAIN_AGENT_KEY, 'Jarvis');

const says = (text: string, extra: Record<string, unknown> = {}) => ({ message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });
/** The push for the end of a turn of the General, opened by an input with this origin. */
function endOfTurn(answer: Record<string, unknown>, origin?: Record<string, unknown>) {
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'Jarvis', 'talk', undefined, null);
  dbApi.insertEvent(missionId, 'user', { message: { role: 'user', content: 'go' }, ...(origin ? { origin } : {}) });
  dbApi.insertEvent(missionId, 'assistant', answer);
  return replyPushOf({ kind: 'turn_complete', missionId, outcome: 'completed' });
}

const note = (missionId: string, content: string, extra: Record<string, unknown>) => ({
  kind: 'event' as const, missionId, type: 'chat_note', timestamp: 1, payload: { message: { role: 'user', content }, ...extra },
});

test('the assistant\'s line is sent, the person\'s own line to it is not', () => {
  const id = randomUUID();
  const sent = replyPushOf(note(id, 'All **done**.', { origin: { kind: 'assistant', from: 'Claudi' } }));
  assert.deepEqual(sent, { missionId: id, title: 'Claudi', body: 'All done.' });
  assert.equal(replyPushOf(note(id, 'my question', { to: 'assistant' })), null);
});

test('the General\'s answer to the person is sent, a wake-up and a quiet ending are not', () => {
  const sent = endOfTurn(says('The page is ready.'));
  assert.equal(sent?.title, 'Jarvis');
  assert.equal(sent?.body, 'The page is ready.');
  assert.equal(endOfTurn(says('The helper is done.'), { kind: 'wake', from: 'timon' }), null);
  // a long paste only sections the person's own text, it is still their question
  assert.equal(endOfTurn(says('Read it.'), { presentation: { version: 1, parts: [] } })?.body, 'Read it.');
  assert.equal(endOfTurn(says('NO_UPDATE', { timon_silent: true })), null);
});

test('other events, failed turns and conversations that are not the General\'s stay quiet', () => {
  const id = randomUUID();
  dbApi.createMission(id, 'some.worker', 'work', undefined, null);
  dbApi.insertEvent(id, 'user', { message: { role: 'user', content: 'go' } });
  dbApi.insertEvent(id, 'assistant', { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
  assert.equal(replyPushOf({ kind: 'turn_complete', missionId: id, outcome: 'completed' }), null);
  assert.equal(replyPushOf({ kind: 'turn_complete', missionId: id, outcome: 'failed' }), null);
  assert.equal(replyPushOf({ kind: 'event', missionId: id, type: 'assistant', timestamp: 1, payload: {} }), null);
});

test('an excerpt is plain words of a readable length', () => {
  assert.equal(replyExcerpt('## Title\n- one [link](https://example.com)\n```\ncode\n```'), 'Title one link');
  const long = replyExcerpt('word '.repeat(100));
  assert.ok(long.length <= 181 && long.endsWith('word…'));
});
