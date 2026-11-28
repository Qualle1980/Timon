/**
 * Triggers page, P16a F1 (§4.2): every script says how it runs, fenced or
 * operator script; its chip opens the window where a person allows one run on
 * the own account (password typed again) or makes it fenced again.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { isOperatorScript } from '../plugins-client/triggers/model';

test('the badge reads the indices the daemon marks, an older daemon claims nothing', () => {
  assert.equal(isOperatorScript({ operator_script_actions: [1] }, 1), true);
  assert.equal(isOperatorScript({ operator_script_actions: [1] }, 0), false);
  assert.equal(isOperatorScript({}, 0), false);
});

test('the chip and the window', async (suite) => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/triggers?tab=routines', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'FocusEvent', 'MouseEvent', 'PointerEvent', 'CustomEvent', 'DocumentFragment', 'NodeFilter', 'HTMLInputElement', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    const value = (dom.window as unknown as Record<string, unknown>)[key];
    install(key, key === 'window' ? dom.window : typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(dom.window) : value);
  }
  install('IS_REACT_ACT_ENVIRONMENT', true);
  const React = await import('react');
  install('React', React);
  const { createRoot } = await import('react-dom/client');
  const { setLocale } = await import('@/lib/i18n');
  setLocale('en');
  const { TriggerList } = await import('../plugins-client/triggers/trigger-list');

  const script = { type: 'script', command: '/usr/bin/node', args: ['watch.js'], cwd: '/projects/growth' };
  const seen = { command: '/usr/bin/node', args: ['watch.js'], cwd: '/projects/growth' };
  const base = {
    slug: null, source: 'schedule', enabled: true, config: { cron: '*/5 * * * *' }, filter: null,
    created_by: 'user', creator_agent: null, has_secret: false, url: null, last_run_at: null, next_run_at: null, created_at: 1, updated_at: 1,
    script_approval: 'approved',
  };
  const triggers: Record<string, unknown>[] = [
    { ...base, id: 'tr-fenced', name: 'Watcher', actions: [script], operator_script_actions: [] },
    { ...base, id: 'tr-op', name: 'Backup', actions: [script], operator_script_actions: [0] },
    // One program whose path has a space, and the same words as program + argument: they must not look alike.
    { ...base, id: 'tr-spaced', name: 'Nightly', actions: [{ type: 'script', command: '/opt/tools/backup daily', args: [], cwd: '/srv' }], operator_script_actions: [] },
    { ...base, id: 'tr-split', name: 'Daily', actions: [{ type: 'script', command: '/opt/tools/backup', args: ['daily'], cwd: '/srv' }], operator_script_actions: [] },
  ];
  const sent: Array<{ method: string; url: string; body: unknown }> = [];
  let refuse = false;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/ui/agents') return Response.json({ agents: [] });
    if (url === '/api/ui/triggers?source=schedule') return Response.json({ triggers });
    if (url === '/api/ui/triggers/tr-op/operator-scripts' && method === 'GET') return Response.json({ scripts: [{ index: 0, state: 'used' }] });
    const op = /^\/api\/ui\/triggers\/([^/]+)\/operator-scripts\/0$/.exec(url);
    if (op) {
      sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (refuse) return Response.json({ error: 'invalid credentials' }, { status: 401 });
      const row = triggers.find((tr) => tr.id === op[1])!;
      row.operator_script_actions = method === 'DELETE' ? [] : [0];
      return Response.json({ index: 0, state: 'ready', trigger: row });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };

  const root = createRoot(document.getElementById('root')!);
  const settle = async () => { for (let i = 0; i < 4; i += 1) await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
  const rowOf = (name: string) => Array.from(document.querySelectorAll('article')).find((a) => a.textContent?.includes(name));
  const chip = (name: string) => rowOf(name)?.querySelector('[data-testid="trigger-script-kind"]') as HTMLButtonElement | null;
  const button = (text: string) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === text) as HTMLButtonElement | undefined;
  const click = async (el: Element | undefined | null) => {
    assert.ok(el, 'element to click');
    await React.act(async () => { (el as HTMLElement).click(); });
    await settle();
  };
  const typePassword = async (value: string) => {
    const field = document.querySelector('input[type="password"]') as HTMLInputElement;
    assert.ok(field, 'password field');
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
    await React.act(async () => {
      setter?.call(field, value);
      field.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await settle();
  };

  try {
    await React.act(async () => root.render(React.createElement(TriggerList, { source: 'schedule', excludeRoutines: true })));
    await settle();

    await suite.test('each script says how it runs', () => {
      assert.equal(chip('Watcher')?.textContent, 'Fenced script');
      assert.equal(chip('Backup')?.textContent, 'Operator script');
    });

    await suite.test('the window of an operator script says its state, and the allow button waits for the password', async () => {
      await click(chip('Backup'));
      assert.match(document.querySelector('[data-testid="operator-script-state"]')?.textContent ?? '', /used up/);
      assert.equal(button('Allow one run on my account')?.disabled, true);
      await typePassword('pw');
      assert.equal(button('Allow one run on my account')?.disabled, false);
    });

    await suite.test('the window shows the script it allows: program, each argument and folder apart, quoted', () => {
      const text = (id: string) => Array.from(document.querySelectorAll(`[data-testid="${id}"]`)).map((el) => el.textContent);
      assert.deepEqual(text('operator-script-program'), ['"/usr/bin/node"']);
      assert.deepEqual(text('operator-script-arg'), ['"watch.js"']);
      assert.deepEqual(text('operator-script-cwd'), ['"/projects/growth"']);
    });

    await suite.test('a wrong password is said and nothing changes; the request names the script shown (wrong: only the password and index were sent, so a replacement saved meanwhile got the approval)', async () => {
      refuse = true;
      await click(button('Allow one run on my account'));
      assert.deepEqual(sent.at(-1), { method: 'POST', url: '/api/ui/triggers/tr-op/operator-scripts/0', body: { password: 'pw', expect: seen } });
      assert.equal(chip('Backup')?.textContent, 'Operator script');
      refuse = false;
      await click(button('Close'));
    });

    await suite.test('a fenced script becomes an operator script with the password', async () => {
      await click(chip('Watcher'));
      assert.match(document.querySelector('[data-testid="operator-script-kind"]')?.textContent ?? '', /runs fenced/);
      assert.equal(button('Run it fenced again'), undefined);
      await typePassword('secret');
      await click(button('Allow one run on my account'));
      assert.deepEqual(sent.at(-1), { method: 'POST', url: '/api/ui/triggers/tr-fenced/operator-scripts/0', body: { password: 'secret', expect: seen } });
      assert.equal(chip('Watcher')?.textContent, 'Operator script');
    });

    await suite.test('a program with a space and a program with one argument never look alike (wrong: both read "/opt/tools/backup daily")', async () => {
      const shown = async (name: string) => {
        await click(chip(name));
        const block = document.querySelector('[data-testid="operator-script-command"]')?.textContent ?? '';
        const args = document.querySelectorAll('[data-testid="operator-script-arg"]').length;
        await click(button('Close'));
        return { block, args };
      };
      const spaced = await shown('Nightly');
      const split = await shown('Daily');
      assert.notEqual(spaced.block, split.block);
      assert.equal(spaced.args, 0);
      assert.match(spaced.block, /Arguments\s*none/);
      assert.equal(split.args, 1);
    });

    await suite.test('Run it fenced again clears the mark', async () => {
      await click(chip('Backup'));
      await click(button('Run it fenced again'));
      assert.deepEqual(sent.at(-1), { method: 'DELETE', url: '/api/ui/triggers/tr-op/operator-scripts/0', body: null });
      assert.equal(chip('Backup')?.textContent, 'Fenced script');
    });
  } finally {
    await React.act(async () => root.unmount());
    for (let tick = 0; tick < 2; tick += 1) await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
