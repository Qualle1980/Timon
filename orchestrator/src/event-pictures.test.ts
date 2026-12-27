import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { dbApi } = await import('./db.js');
const { withoutToolPictures } = await import('./event-pictures.js');

const BYTES = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD'.repeat(200);
const picture = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: BYTES } };

test('a picture a tool returned is stored without its bytes, in both places', () => {
  const mission = 'e7f1b0c2-0000-4000-8000-0000000000a1';
  dbApi.createMission(mission, 'agent', 'look at the picture');
  const payload = {
    type: 'user',
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 't1', is_error: true, content: [{ type: 'text', text: 'Read it' }, picture] },
    ] },
    tool_use_result: { type: 'image', file: { base64: BYTES, type: 'image/jpeg', originalSize: 4_800 } },
  };
  dbApi.insertEvent(mission, 'user', payload);
  const stored = dbApi.listEvents(mission).at(-1)?.payload ?? '';
  assert.ok(stored.length < 1_000, `stored ${stored.length} characters`);
  const kept = JSON.parse(stored);
  const [block] = kept.message.content;
  assert.equal(block.tool_use_id, 't1');
  assert.equal(block.is_error, true);
  assert.equal(block.content[0].text, 'Read it');
  assert.deepEqual(block.content[1].source, { type: 'base64', media_type: 'image/jpeg', data: '', omitted_chars: BYTES.length });
  assert.equal(kept.tool_use_result.file.originalSize, 4_800);
  assert.equal(kept.tool_use_result.file.base64, '');
  // The caller's object still carries the picture: it may be on its way to the model.
  assert.equal(payload.tool_use_result.file.base64, BYTES);
});

test('the picture a person attached is kept', () => {
  const payload = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'here' }, picture] } };
  assert.equal(withoutToolPictures(payload), payload);
});

test('text a tool returned is never cut, however long or alike', () => {
  const long = 'A'.repeat(10_000);
  const payload = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: long }] },
    tool_use_result: { file: { content: long }, data: 'a sentence. '.repeat(400), rows: [{ data: 'short' }] },
  };
  assert.equal(withoutToolPictures(payload), payload);
});
