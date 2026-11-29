import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_FOCUS_KEY, boardFocus, effectiveProject, focusHref, readBoardFocus, writeBoardFocus,
} from './board-project';

const params = (query: string) => new URLSearchParams(query);

test('the chat project beats the board project, which beats the widget\'s own pick', () => {
  assert.equal(effectiveProject('chat', 'board', 'picked'), 'chat');
  assert.equal(effectiveProject(null, 'board', 'picked'), 'board');
  assert.equal(effectiveProject(null, null, 'picked'), 'picked');
  assert.equal(effectiveProject(undefined, '', 'picked'), 'picked', 'an empty board project is no project');
  assert.equal(effectiveProject('', null, null), null);
  // The queue rail's own pick is a sentinel ("all"), kept as it is.
  assert.equal(effectiveProject(null, null, 'all'), 'all');
});

test('the board project is read from ?focus= on /general only', () => {
  assert.equal(boardFocus('/general', params('focus=alpha')), 'alpha');
  assert.equal(boardFocus('/general', params('focus=%20beta%20')), 'beta');
  assert.equal(boardFocus('/general', params('')), null, 'no parameter: all projects');
  assert.equal(boardFocus('/general', params('focus=')), null);
  assert.equal(boardFocus('/general', params('project=alpha')), null, '?project= is not the board\'s');
  assert.equal(boardFocus('/general', null), null);
  for (const view of ['/', '/chat', '/agents', '/general/x', null]) {
    assert.equal(boardFocus(view, params('focus=alpha')), null, `outside /general (${view})`);
  }
});

test('the picker writes ?focus=, no parameter for all projects', () => {
  assert.equal(focusHref('alpha'), '/general?focus=alpha');
  assert.equal(focusHref('a b&c'), '/general?focus=a%20b%26c');
  assert.equal(focusHref(null), '/general');
  assert.equal(boardFocus('/general', new URL(`http://x${focusHref('a b&c')}`).searchParams), 'a b&c');
});

test('the last pick is remembered, and a storage that throws is ignored', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  assert.equal(readBoardFocus(storage), null);
  writeBoardFocus(storage, 'alpha');
  assert.equal(store.get(BOARD_FOCUS_KEY), 'alpha');
  assert.equal(readBoardFocus(storage), 'alpha');
  writeBoardFocus(storage, null);
  assert.equal(readBoardFocus(storage), null);
  assert.equal(store.has(BOARD_FOCUS_KEY), false);

  const broken = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('denied'); },
    removeItem: () => { throw new Error('denied'); },
  };
  assert.equal(readBoardFocus(broken), null);
  assert.doesNotThrow(() => writeBoardFocus(broken, 'alpha'));
  assert.equal(readBoardFocus(null), null);
});
