/**
 * Assistant cards: newest three on top, a line for the rest, a blinking ring
 * until the card is opened, and a steady ring when motion is reduced.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { presentNotifications, waitingFirst, ASSISTANT_NAME, bellRingMode, ringClass, shownRing, type RingMode } from './assistant-notification';
import { usePrefersReducedMotion } from './use-reduced-motion';
import { t } from './i18n';
import { cn } from './utils';
import tailwind from '../../tailwind.config';

type Dom = { window: Window & typeof globalThis };

function media(reduced: boolean) {
  return (query: string) => ({
    matches: reduced && query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
}

async function withDom<T>(reduced: boolean, run: (react: typeof import('react')) => Promise<T>): Promise<T> {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const globals = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  install('self', dom.window);
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'MutationObserver', 'Event', 'getComputedStyle']) {
    install(key, key === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  }
  if (reduced) (dom.window as unknown as { matchMedia: unknown }).matchMedia = media(true);
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const React = await import('react');
  install('React', React);
  try {
    return await run(React);
  } finally {
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globals[key];
    }
  }
}

type Card = {
  id: string;
  type: 'action_required' | 'alert' | 'report';
  urgent: number;
  title: string;
  body: string | null;
  task_id: null;
  mission_id: null;
  anchor: null;
  created_at: number;
  read_at: number | null;
  dismissed_at: null;
  as_assistant?: number;
  agent?: string | null;
};

function card(partial: Partial<Card> & Pick<Card, 'id' | 'title' | 'created_at'>): Card {
  return {
    type: 'action_required', urgent: 1, body: null, task_id: null, mission_id: null, anchor: null,
    read_at: null, dismissed_at: null, as_assistant: 1, ...partial,
  };
}

test('attention cards lead, three newest, and the rest stay in place', () => {
  const rows = [
    card({ id: 'a1', title: 'old', created_at: 1 }),
    card({ id: 'other', title: 'Other', created_at: 8, as_assistant: 0, type: 'alert', agent: 'timon.coder' }),
    card({ id: 'a5', title: 'newest', created_at: 5 }),
    card({ id: 'report', title: 'Note', created_at: 9, type: 'report', urgent: 0 }),
    card({ id: 'a4', title: 'fourth', created_at: 4 }),
    card({ id: 'a3', title: 'third', created_at: 3 }),
    card({ id: 'a2', title: 'second', created_at: 2 }),
  ];
  const view = presentNotifications(rows, false);
  assert.deepEqual(view.head.map((row) => row.id), ['a5', 'a4', 'a3']);
  assert.equal(view.hidden, 2);
  assert.deepEqual(view.rest.map((row) => row.id), ['other', 'report']);
  assert.deepEqual(presentNotifications(rows, true).head.map((row) => row.id), ['a5', 'a4', 'a3', 'a2', 'a1']);
  const line = t('notifications.moreFrom', { count: view.hidden, name: ASSISTANT_NAME });
  assert.match(line, new RegExp(ASSISTANT_NAME));
  assert.match(line, /2/);
  assert.equal(bellRingMode(view.hidden, false), 'blink');
  assert.equal(bellRingMode(view.hidden, true), 'none');
  assert.match(ringClass('blink', false), /animate-assistant-ring/);
  assert.equal(ringClass('blink', true).includes('animate-assistant-ring'), false);
});

function BellProbe({ unseen, open }: { unseen: number; open: boolean }) {
  const reduced = usePrefersReducedMotion();
  const mode: RingMode = bellRingMode(unseen, open);
  const visual = shownRing(mode, reduced);
  return createElement('button', {
    type: 'button',
    'data-bell-probe': '',
    'data-assistant-ring': visual === 'none' ? undefined : visual,
    'data-reduced-motion': reduced ? 'reduce' : 'no-preference',
    className: ringClass(mode, reduced),
  });
}

test('a card blinks until it is opened, then the ring stays still', async () => {
  await withDom(false, async (React) => {
    const calls: string[] = [];
    const { createRoot } = await import('react-dom/client');
    const { NotifCard } = await import('@/app/agents/notification-rail');
    const host = document.getElementById('root')!;
    const root = createRoot(host);
    const n = card({ id: 'one', title: 'Look', created_at: 1 });
    const saved = globalThis.fetch;
    try {
      await React.act(async () => { root.render(React.createElement(NotifCard, { n, onDismiss: () => {} })); });
      const ring = host.querySelector('[data-assistant-ring]') as HTMLElement;
      assert.equal(ring.getAttribute('data-assistant-ring'), 'blink');
      assert.match(ring.className, /animate-assistant-ring/);
      assert.ok(host.querySelector('[data-assistant-mark]'));
      assert.match(host.textContent ?? '', new RegExp(ASSISTANT_NAME));
      globalThis.fetch = (async (input: string) => {
        calls.push(String(input));
        return new Response('{}', { status: 200 });
      }) as typeof fetch;
      await React.act(async () => { ring.click(); });
      assert.equal(ring.getAttribute('data-assistant-ring'), 'steady');
      assert.equal(ring.className.includes('animate-assistant-ring'), false);
      assert.ok(calls.some((url) => url.includes('/api/ui/notifications/one/read')));
    } finally {
      globalThis.fetch = saved;
      await React.act(async () => { root.unmount(); });
    }
  });
});

test('reduced-motion draws a steady thick ring on the card and the bell', async () => {
  await withDom(true, async (React) => {
    const { createRoot } = await import('react-dom/client');
    const { NotifCard } = await import('@/app/agents/notification-rail');
    const host = document.getElementById('root')!;
    const root = createRoot(host);
    const n = card({ id: 'one', title: 'Look', created_at: 1 });
    try {
      await React.act(async () => {
        root.render(React.createElement(React.Fragment, null,
          React.createElement(NotifCard, { n, onDismiss: () => {} }),
          React.createElement(BellProbe, { unseen: 2, open: false }),
        ));
      });
      const cardRing = host.querySelector('.nr-card') as HTMLElement;
      assert.equal(cardRing.getAttribute('data-reduced-motion'), 'reduce');
      assert.equal(cardRing.getAttribute('data-assistant-ring'), 'steady');
      assert.equal(cardRing.className.includes('animate-assistant-ring'), false);
      assert.match(cardRing.className, /shadow-\[inset_0_0_0_3px_#D97757\]/);
      const bell = host.querySelector('[data-bell-probe]') as HTMLElement;
      assert.equal(bell.getAttribute('data-reduced-motion'), 'reduce');
      assert.equal(bell.getAttribute('data-assistant-ring'), 'steady');
      assert.equal(bell.className.includes('animate-assistant-ring'), false);
      assert.match(bell.className, /shadow-\[inset_0_0_0_3px_#D97757\]/);
    } finally {
      await React.act(async () => { root.unmount(); });
    }
  });
});

test('a waiting assistant card stays listed and counted when its kind is hidden', async () => {
  const { applyNotificationPrefs, visibleNotificationTotal } = await import('./notification-prefs');
  const prefs = { types: ['report' as const], max: 5 };
  const rows = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, type: 'report', urgent: 0, as_assistant: 0 })),
    { id: 'claudi', type: 'action_required', urgent: 1, as_assistant: 1 },
    { id: 'agent', type: 'action_required', urgent: 1, as_assistant: 0 },
  ];
  assert.equal(applyNotificationPrefs(rows, prefs).map((row) => row.id).join(), 'r0,r1,r2,r3,claudi');
  const counts = { report: 6, action_required: 2, alert: 0 };
  assert.equal(visibleNotificationTotal(8, counts, prefs, 1), 7);
  assert.equal(visibleNotificationTotal(8, counts, { types: ['action_required' as const], max: 5 }, 1), 2, 'never counted twice');
});

test('the ring is drawn inside the card, so a scrolling list cannot cut it off', () => {
  for (const [mode, reduced] of [['blink', false], ['blink', true], ['steady', false]] as const) {
    const shadows = cn('shadow-sm', ringClass(mode, reduced)).split(' ').filter((name) => name.includes('shadow'));
    assert.ok(shadows.length > 0);
    assert.ok(shadows.every((name) => name.includes('shadow-[inset_')), shadows.join(' '));
  }
  const frames = (tailwind.theme?.extend?.keyframes as { 'assistant-ring': Record<'0%, 100%' | '50%', { boxShadow: string }> })['assistant-ring'];
  assert.equal(frames['0%, 100%'].boxShadow, 'inset 0 0 0 2px #D97757');
  assert.equal(frames['50%'].boxShadow, 'inset 0 0 0 2px rgba(217,119,87,0.4)');
});

test('the archive page lists every waiting assistant card first and keeps the rest in order', () => {
  const rows = [
    card({ id: 'note', title: 'Note', created_at: 9, type: 'report', urgent: 0 }),
    card({ id: 'w1', title: 'older', created_at: 1 }),
    { ...card({ id: 'gone', title: 'dismissed', created_at: 8 }), dismissed_at: 10 },
    card({ id: 'w2', title: 'two', created_at: 2 }),
    card({ id: 'w3', title: 'three', created_at: 3 }),
    card({ id: 'w4', title: 'four', created_at: 4 }),
  ];
  assert.equal(waitingFirst(rows).map((row) => row.id).join(), 'w4,w3,w2,w1,note,gone');
  const page = readFileSync(new URL('../app/notifications/page.tsx', import.meta.url), 'utf8');
  assert.ok(page.includes('waitingFirst(notifications).map('));
});
