import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cachedMovedTo,
  currentConversationHref,
  followConversationMove,
  liveConversationMoveFollow,
  lockingMoveTarget,
  movedTarget,
  openCurrentConversation,
} from './conversation-moved';

test('the old chat reads where its conversation moved', () => {
  assert.equal(movedTarget({ to: 'new-id', reason: 'handoff_threshold' }), 'new-id');
  assert.equal(movedTarget({ to: '' }), null);
  assert.equal(movedTarget(null), null);
  assert.equal(movedTarget('new-id'), null);
});

test('only a real handover locks the old chat; a person\'s own new chat only pauses it', () => {
  assert.equal(lockingMoveTarget({ to: 'new-id', reason: 'handoff_threshold' }), 'new-id');
  assert.equal(lockingMoveTarget({ to: 'new-id' }), 'new-id', 'an old event without a reason keeps its lock');
  assert.equal(lockingMoveTarget({ to: 'new-id', reason: 'person_new_chat' }), null);
  assert.equal(lockingMoveTarget(null), null);
  // The live follow to the new chat does not depend on the lock.
  assert.equal(movedTarget({ to: 'new-id', reason: 'person_new_chat' }), 'new-id');
});

test('a cached conversation restores its moved-to successor for the read-only bar (L7-5)', () => {
  assert.equal(cachedMovedTo({ movedTo: 'live-id' }), 'live-id');
  assert.equal(cachedMovedTo({ movedTo: '  ' }), null);
  assert.equal(cachedMovedTo({ movedTo: null }), null);
  assert.equal(cachedMovedTo({}), null);
  assert.equal(cachedMovedTo(null), null);
});

test('the window showing the conversation that moved follows it; any other stays put', () => {
  const move = { agent: 'jarvis', from: 'old-id', to: 'new-id' };
  assert.equal(followConversationMove(move, 'http://localhost/chat?agent=jarvis&mission=old-id'), '/chat?agent=jarvis&mission=new-id');
  assert.equal(followConversationMove(move, 'http://localhost/chat?agent=jarvis&mission=other-id'), null);
  assert.equal(followConversationMove(move, 'http://localhost/general'), null);
  assert.equal(followConversationMove({ from: 'old-id' }, 'http://localhost/chat?mission=old-id'), null);
});

test('a live move navigates on /chat, binds in place on /general, and ignores another mission (L7-2)', () => {
  const move = { agent: 'jarvis', from: 'old-id', to: 'new-id' };
  assert.deepEqual(
    liveConversationMoveFollow(move, 'http://localhost/chat?agent=jarvis&mission=old-id', 'old-id'),
    { action: 'navigate', href: '/chat?agent=jarvis&mission=new-id' },
  );
  assert.deepEqual(
    liveConversationMoveFollow(move, 'http://localhost/general', 'old-id'),
    { action: 'bind', missionId: 'new-id' },
  );
  assert.equal(
    liveConversationMoveFollow(move, 'http://localhost/chat?agent=jarvis&mission=other-id', 'other-id'),
    null,
  );
  assert.equal(
    liveConversationMoveFollow(move, 'http://localhost/bots', 'other-id'),
    null,
  );
});

test('the current-chat button opens the conversation the daemon names now, not merely the next one', () => {
  // After two moves the old chat's successor is itself closed: the live one is the pointer.
  assert.equal(currentConversationHref('jarvis', { id: 'live-id' }, 'next-id'), '/chat?agent=jarvis&mission=live-id');
  assert.equal(currentConversationHref('jarvis', undefined, 'next-id'), '/chat?agent=jarvis&mission=next-id');
  assert.equal(currentConversationHref('jarvis', null, 'next-id'), '/chat?agent=jarvis&mission=next-id');
});

test('the current-chat button binds the live conversation in the chat itself instead of pushing an address (live test 6, L6-3)', async () => {
  // The old chat was picked in the rail: bound in place, the router still holds the current chat's
  // address, and a history push to it changes nothing on screen. The chat binds it itself.
  const bound: string[] = [];
  const navigated: string[] = [];
  await openCurrentConversation('jarvis', 'next-id', {
    latest: async () => ({ id: 'live-id' }),
    bind: (id) => { bound.push(id); },
    navigate: (href) => { navigated.push(href); },
  });
  assert.deepEqual(bound, ['live-id']);
  assert.equal(navigated.length, 0);
  // The daemon could not say: the direct successor.
  await openCurrentConversation('jarvis', 'next-id', {
    latest: async () => undefined,
    bind: (id) => { bound.push(id); },
    navigate: (href) => { navigated.push(href); },
  });
  assert.deepEqual(bound, ['live-id', 'next-id']);
  // A chat that cannot bind navigates, as before.
  await openCurrentConversation('jarvis', 'next-id', {
    latest: async () => ({ id: 'live-id' }),
    navigate: (href) => { navigated.push(href); },
  });
  assert.deepEqual(navigated, ['/chat?agent=jarvis&mission=live-id']);
});
