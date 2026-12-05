/**
 * The General's limit on its context ring: shown as set, typed as `400k` or `1M`, refused outside
 * what the CLI accepts, saved on Enter or with the button.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitUntil } from '../../lib/test-wait';

async function mount(control: { tokens: number | null; saving: boolean; save: (tokens: number) => Promise<boolean> }) {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true });
  const install = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of [
    'window', 'self', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Element', 'Node',
    'Event', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame',
  ] as const) install(key, key === 'self' ? dom.window : (dom.window as unknown as Record<string, unknown>)[key]);
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { GeneralLimitField } = await import('./context-gauge-menu');
  const root = createRoot(dom.window.document.getElementById('root')!);
  await act(async () => { root.render(React.createElement(GeneralLimitField, { control })); });
  const input = () => dom.window.document.querySelector<HTMLInputElement>('#general-context-limit')!;
  const type = async (value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input(), value);
      input().dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
  };
  const enter = async () => {
    await act(async () => {
      input().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  };
  const hint = () => dom.window.document.querySelector('#general-context-limit-hint')?.textContent ?? '';
  return { act, input, type, enter, hint, unmount: () => act(async () => { root.unmount(); }) };
}

test('the limit shows as set and a valid one is saved on Enter', async () => {
  const saved: number[] = [];
  const view = await mount({ tokens: 400_000, saving: false, save: async (t) => { saved.push(t); return true; } });
  assert.equal(view.input().value, '400k');
  await view.type('250k');
  await view.enter();
  await waitUntil(view.act, () => saved.length === 1, 'the save');
  assert.deepEqual(saved, [250_000]);
  await view.unmount();
});

test('a limit outside what the CLI accepts is refused before anything is saved', async () => {
  const saved: number[] = [];
  const view = await mount({ tokens: 400_000, saving: false, save: async (t) => { saved.push(t); return true; } });
  await view.type('50k');
  await view.enter();
  assert.deepEqual(saved, []);
  assert.match(view.hint(), /100k/);
  assert.equal(view.input().getAttribute('aria-invalid'), 'true');
  await view.unmount();
});

test('a refusal of the daemon is said, and the field waits while the limit loads', async () => {
  const view = await mount({ tokens: 400_000, saving: false, save: async () => false });
  await view.type('300k');
  await view.enter();
  await waitUntil(view.act, () => view.input().getAttribute('aria-invalid') === 'true', 'the refusal');
  await view.unmount();
  const loading = await mount({ tokens: null, saving: false, save: async () => true });
  assert.equal(loading.input().disabled, true);
  await loading.unmount();
});
