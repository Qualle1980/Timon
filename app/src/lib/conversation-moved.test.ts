import assert from 'node:assert/strict';
import test from 'node:test';
import { currentConversationHref, followConversationMove, movedTarget } from './conversation-moved';

test('the old chat reads where its conversation moved', () => {
  assert.equal(movedTarget({ to: 'new-id', reason: 'handoff_threshold' }), 'new-id');
  assert.equal(movedTarget({ to: '' }), null);
  assert.equal(movedTarget(null), null);
  assert.equal(movedTarget('new-id'), null);
});

test('the window showing the conversation that moved follows it; any other stays put', () => {
  const move = { agent: 'jarvis', from: 'old-id', to: 'new-id' };
  assert.equal(followConversationMove(move, 'http://localhost/chat?agent=jarvis&mission=old-id'), '/chat?agent=jarvis&mission=new-id');
  assert.equal(followConversationMove(move, 'http://localhost/chat?agent=jarvis&mission=other-id'), null);
  assert.equal(followConversationMove(move, 'http://localhost/general'), null);
  assert.equal(followConversationMove({ from: 'old-id' }, 'http://localhost/chat?mission=old-id'), null);
});

test('the current-chat button opens the conversation the daemon names now, not merely the next one', () => {
  // After two moves the old chat's successor is itself closed: the live one is the pointer.
  assert.equal(currentConversationHref('jarvis', { id: 'live-id' }, 'next-id'), '/chat?agent=jarvis&mission=live-id');
  assert.equal(currentConversationHref('jarvis', undefined, 'next-id'), '/chat?agent=jarvis&mission=next-id');
  assert.equal(currentConversationHref('jarvis', null, 'next-id'), '/chat?agent=jarvis&mission=next-id');
});
