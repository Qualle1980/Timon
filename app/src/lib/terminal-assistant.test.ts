import assert from 'node:assert/strict';
import test from 'node:test';
import type { IslandParams, IslandTab } from './island-tree';
import { parseTerminalIslandParams } from './terminal-island-params';
import { autoOpenStep, showAssistant, type AssistantDeps } from './terminal-assistant';
import { TERMINAL_ISLAND_CONTENT } from './terminal-open';
import type { TerminalSession } from './terminal-web';

const session = (id: string): TerminalSession => ({
  id, scope: 'assistant', cwd: '/h', shell: 'x', createdAt: 0, lastActivityAt: 0, clients: 0, cols: 80, rows: 24, exited: false, exitCode: null,
});
const tab = (scope: string | null, sessionId: string): IslandTab => ({ id: `tab-${sessionId}`, content: { type: TERMINAL_ISLAND_CONTENT, params: { scope, sessionId } } });

function deps(tabs: IslandTab[], running: string, log: string[]): AssistantDeps {
  return {
    start: async () => session(running),
    tabs: () => tabs,
    retarget: (id, params: IslandParams) => { log.push(`retarget:${id}:${String(params.sessionId)}`); return true; },
    activate: (id) => { log.push(`activate:${id}`); },
    show: (content) => { log.push(`show:${content.params.scope}:${content.params.sessionId}`); return true; },
  };
}

test('no assistant on screen: it opens, beside a project\'s or a plain shell', async () => {
  const log: string[] = [];
  assert.equal(await showAssistant(deps([tab('project:a', 'p'), tab(null, 'n')], 'a1', log), true), 'a1');
  assert.deepEqual(log, ['show:assistant:a1']);
});

test('on screen: it is brought forward, never opened twice', async () => {
  const log: string[] = [];
  await showAssistant(deps([tab('assistant', 'a1')], 'a1', log), true);
  assert.deepEqual(log, ['activate:tab-a1']);
});

test('an ended program starts again in the same tab', async () => {
  const log: string[] = [];
  await showAssistant(deps([tab('assistant', 'old')], 'a2', log), true);
  assert.deepEqual(log, ['retarget:tab-old:a2', 'activate:tab-old']);
});

test('the automatic open does not unfold or raise what is already there', async () => {
  const log: string[] = [];
  await showAssistant(deps([tab('assistant', 'a1')], 'a1', log), false);
  assert.deepEqual(log, []);
});

test('it opens by itself once per window start, on a wide signed-in page only', () => {
  const base = { assistant: { name: 'Claude', autoOpen: true }, done: false, present: true, narrow: false, path: '/chat' };
  assert.equal(autoOpenStep(base), 'open');
  assert.equal(autoOpenStep({ ...base, done: true }), 'skip', 'closed by hand stays closed');
  assert.equal(autoOpenStep({ ...base, assistant: null }), 'skip');
  assert.equal(autoOpenStep({ ...base, assistant: { name: 'Claude', autoOpen: false } }), 'skip');
  assert.equal(autoOpenStep({ ...base, narrow: true }), 'wait');
  assert.equal(autoOpenStep({ ...base, present: false }), 'wait');
  for (const path of ['/login', '/setup/agent', '/onboarding']) assert.equal(autoOpenStep({ ...base, path }), 'wait', path);
});

test('the assistant\'s tab keeps its scope through the stored layout, and no layout can start one', () => {
  assert.deepEqual(parseTerminalIslandParams({ scope: 'assistant', sessionId: 'a1' }), { scope: 'assistant', sessionId: 'a1' });
  assert.equal(parseTerminalIslandParams({ scope: 'assistant', fresh: true }), null);
  assert.equal(parseTerminalIslandParams({ scope: 'assistants', sessionId: 'a1' }), null);
});
