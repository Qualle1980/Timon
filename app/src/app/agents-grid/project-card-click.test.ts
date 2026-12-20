/**
 * A click anywhere on a project card opens the project's chat; its own buttons and links keep their
 * click, and the card itself is no second control for the keyboard or a screen reader.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'self', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent'] as const) {
  Object.defineProperty(globalThis, key, {
    value: key === 'window' || key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key],
    configurable: true, writable: true,
  });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

test('the bare card opens the chat once; its buttons and links keep their own click', async () => {
  const React = (await import('react')).default;
  Object.defineProperty(globalThis, 'React', { value: React, configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const { AppRouterContext } = await import('next/dist/shared/lib/app-router-context.shared-runtime');
  const { takeQueuedOpenProjectChat } = await import('@/lib/fresh-general-chat');
  const { ProjectCard } = await import('./project-card');
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;

  let hidden = 0;
  const nothing = () => {};
  const router = { back: nothing, forward: nothing, refresh: nothing, replace: nothing, prefetch: nothing, ['push']: nothing };
  const card = React.createElement(ProjectCard, {
    project: { slug: 'shop', name: 'Shop', workspace: 'demo' },
    main: null, secondaries: [], stateByAgent: new Map(),
    grepaiApi: 'absent' as never, watcher: null, git: null, docker: null, builtInBrowser: true, browser: null,
    onWatcher: nothing, onGit: nothing, onDocker: nothing, onBrowser: nothing,
    hidden: false, onToggleHidden: () => { hidden += 1; }, onEdited: nothing,
  });
  const host = document.getElementById('root');
  assert.ok(host);
  const root = createRoot(host);
  const click = async (el: Element | null | undefined) => {
    assert.ok(el);
    await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })); });
    return takeQueuedOpenProjectChat()?.project ?? null;
  };
  try {
    await React.act(async () => {
      root.render(React.createElement(AppRouterContext.Provider, { value: router as never }, card));
    });
    const article = host.querySelector('article');
    assert.ok(article);
    assert.equal(await click(article), 'shop', 'the empty part of the card');
    const slugLine = Array.from(article.querySelectorAll('span')).find((s) => s.textContent?.startsWith('shop ·'));
    assert.equal(await click(slugLine), 'shop', 'a text on the card');

    const buttons = Array.from(article.querySelectorAll('button'));
    assert.equal(await click(buttons.find((b) => b.textContent === 'Shop')), 'shop', 'the name, as before');
    assert.equal(await click(buttons[1]), null, 'hiding a project opens nothing');
    assert.equal(hidden, 1);
    const picture = buttons[1]?.querySelector('svg');
    const opened = await click(picture);
    assert.equal(opened, null, 'nor does the picture inside its button');

    assert.equal(article.hasAttribute('tabindex') || article.hasAttribute('role'), false, 'no second control');
    assert.equal(article.querySelectorAll('button button, a button, button a').length, 0);
  } finally {
    await React.act(async () => { root.unmount(); });
    globalThis.fetch = savedFetch;
  }
});
