import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyBoardFocus, BOARD_FOCUS_KEY, BOARD_NEW_PROJECT_KEY, boardFilter, boardFilterSlug, boardFocus, boardIsNew, boardRestoreHref,
  boardScope, effectiveProject, focusHref, newProjectHref, readBoardFocus, readBoardNewProject, resolveBoardProject,
  writeBoardFocus, writeBoardNewProject, BOARD_PICK_EVENT,
} from './board-project';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

test('a project the main agent created moves the board on screen and is kept for the next visit', () => {
  const onBoard = memoryStorage();
  assert.equal(applyBoardFocus({ project: 'calc' }, '/', onBoard), '/?focus=calc');
  assert.equal(readBoardFocus(onBoard), 'calc');
  // Elsewhere the person is not pulled off their page; the board opens on it next time.
  const elsewhere = memoryStorage();
  assert.equal(applyBoardFocus({ project: 'calc' }, '/settings', elsewhere), null);
  assert.equal(readBoardFocus(elsewhere), 'calc');
});

test('a malformed board focus changes nothing (wrong: a crafted slug lands in the address)', () => {
  const storage = memoryStorage();
  for (const bad of [null, 'calc', { project: 42 }, { project: '' }, { project: '../x?y' }, { project: 'a'.repeat(65) }]) {
    assert.equal(applyBoardFocus(bad, '/', storage), null);
  }
  assert.equal(readBoardFocus(storage), null);
});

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

test('on the cockpit, "All projects" suppresses the widget\'s own pick; a focus keeps it', () => {
  assert.equal(resolveBoardProject('chat', { kind: 'all' }, 'picked'), 'chat');
  assert.equal(resolveBoardProject(null, { kind: 'one', project: 'alpha' }, 'picked'), 'alpha');
  assert.equal(resolveBoardProject(null, { kind: 'all' }, 'picked'), null);
  assert.equal(resolveBoardProject(null, { kind: 'all' }, 'all'), null);
  assert.equal(resolveBoardProject(null, { kind: 'off' }, 'picked'), 'picked');
  assert.equal(resolveBoardProject(null, { kind: 'off' }, 'all'), 'all');
});

// The board moved from `/general` to the cockpit (the maintainer, 13/12/2026).
test('the board project is read from ?focus= on the cockpit only', () => {
  assert.equal(boardFocus('/', params('focus=alpha')), 'alpha');
  assert.equal(boardFocus('/', params('focus=%20beta%20')), 'beta');
  assert.equal(boardFocus('/', params('')), null, 'no parameter: all projects');
  assert.equal(boardFocus('/', params('focus=')), null);
  assert.equal(boardFocus('/', params('project=alpha')), null, '?project= is not the board\'s');
  assert.equal(boardFocus('/', null), null);
  for (const view of ['/general', '/chat', '/agents', '/general/x', null]) {
    assert.equal(boardFocus(view, params('focus=alpha')), null, `outside the cockpit (${view})`);
  }
});

test('boardScope tells "all projects" apart from off the board', () => {
  assert.deepEqual(boardScope('/', params('')), { kind: 'all' });
  assert.deepEqual(boardScope('/', null), { kind: 'all' });
  assert.deepEqual(boardScope('/', params('focus=alpha')), { kind: 'one', project: 'alpha' });
  assert.deepEqual(boardScope('/chat', params('focus=alpha')), { kind: 'off' });
  assert.deepEqual(boardScope('/general', params('focus=alpha')), { kind: 'off' }, 'the former board only forwards');
});

test('the picker writes ?focus=, no parameter for all projects', () => {
  assert.equal(focusHref('alpha'), '/?focus=alpha');
  assert.equal(focusHref('a b&c'), '/?focus=a%20b%26c');
  assert.equal(focusHref(null), '/');
  assert.equal(boardFocus('/', new URL(`http://x${focusHref('a b&c')}`).searchParams), 'a b&c');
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

test('"New project" is its own scope, never a project slug', () => {
  assert.equal(newProjectHref(), '/?newproject=1');
  assert.deepEqual(boardScope('/', params('newproject=1')), { kind: 'new' });
  // The address carries no focus: nothing a widget could ask the server for.
  assert.equal(boardFocus('/', params('newproject=1')), null);
  assert.equal(boardIsNew(params('newproject=1')), true);
  // Only the exact flag, only on the cockpit, and a real focus wins over it.
  assert.equal(boardIsNew(params('newproject=0')), false);
  assert.equal(boardIsNew(params('newproject=1&focus=alpha')), false);
  assert.deepEqual(boardScope('/', params('newproject=1&focus=alpha')), { kind: 'one', project: 'alpha' });
  assert.deepEqual(boardScope('/chat', params('newproject=1')), { kind: 'off' });
  assert.deepEqual(boardScope('/', params('')), { kind: 'all' }, '"All projects" is unchanged');
});

test('every list a widget reads treats "New project" as nothing of any project, never as everything', () => {
  assert.deepEqual(boardFilter(null, { kind: 'new' }), { kind: 'fresh' });
  assert.deepEqual(boardFilter(null, { kind: 'all' }), { kind: 'all' });
  assert.deepEqual(boardFilter(null, { kind: 'off' }), { kind: 'all' });
  assert.deepEqual(boardFilter(null, { kind: 'one', project: 'alpha' }), { kind: 'one', project: 'alpha' });
  // A chat with a project still decides.
  assert.deepEqual(boardFilter('chat', { kind: 'new' }), { kind: 'one', project: 'chat' });
  assert.equal(boardFilterSlug({ kind: 'fresh' }), null);
  assert.equal(boardFilterSlug({ kind: 'one', project: 'alpha' }), 'alpha');
  // The widget's own remembered pick does not stand on a board waiting for a project.
  assert.equal(resolveBoardProject(null, { kind: 'new' }, 'picked'), null);
});

test('"New project" survives a reload and ends with any pick or the created project', () => {
  const storage = memoryStorage();
  writeBoardFocus(storage, 'old');
  writeBoardNewProject(storage);
  assert.equal(readBoardNewProject(storage), true);
  assert.equal(readBoardFocus(storage), null, 'the old pick is forgotten: the bare cockpit must not return to it');
  assert.equal(boardRestoreHref(storage), '/?newproject=1');
  // "All projects" (and any other pick) ends it.
  writeBoardFocus(storage, null);
  assert.equal(readBoardNewProject(storage), false);
  assert.equal(boardRestoreHref(storage), null);
  writeBoardNewProject(storage);
  writeBoardFocus(storage, 'alpha');
  assert.equal(storage.getItem(BOARD_NEW_PROJECT_KEY), null);
  assert.equal(boardRestoreHref(storage), '/?focus=alpha');
  // The project the General created: the board moves to it and the state is over.
  writeBoardNewProject(storage);
  assert.equal(applyBoardFocus({ project: 'calc' }, '/', storage), '/?focus=calc');
  assert.equal(readBoardNewProject(storage), false);
  assert.equal(readBoardFocus(storage), 'calc');
  // The same away from the cockpit: next visit opens on the project.
  writeBoardNewProject(storage);
  assert.equal(applyBoardFocus({ project: 'calc' }, '/settings', storage), null);
  assert.equal(boardRestoreHref(storage), '/?focus=calc');
  // A storage that throws changes nothing and does not throw.
  const broken = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); }, removeItem: () => { throw new Error('x'); } };
  assert.equal(readBoardNewProject(broken), false);
  writeBoardNewProject(broken);
  assert.equal(boardRestoreHref(broken), null);
});

test('a pick made in the cockpit is announced to pages already open', () => {
  const target = new EventTarget();
  let heard = 0;
  target.addEventListener(BOARD_PICK_EVENT, () => { heard += 1; });
  (globalThis as { window?: unknown }).window = target;
  try {
    const storage = memoryStorage();
    writeBoardFocus(storage, 'alpha');
    writeBoardFocus(storage, null);
    writeBoardNewProject(storage);
    assert.equal(heard, 3);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});
