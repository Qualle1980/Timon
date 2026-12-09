/**
 * T-3 (Testlauf 09/12/2026): `agent_list` listed 42 agents of every old project with the
 * same reporting line on each (2.9k characters). It names the shared line once and can keep
 * one project's agents.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error untyped .mjs module
import { compactAgentList } from '../bin/timon-mcp-catalog.mjs';

const agents = [
  { name: 'Jarvis', role: 'orchestrator', backend: 'claude', model: 'opus', main: true },
  { name: 'shop.kern', project: 'shop', role: 'coder', backend: 'codex', model: 'gpt-6.1-terra', reports_to: 'Jarvis' },
  { name: 'shop.ui', role: 'coder', backend: 'grok', model: 'grok-4.6', reports_to: 'Jarvis' },
  { name: 'old.worker', role: 'coder', backend: 'claude', model: 'sonnet', reports_to: 'Jarvis' },
  { name: 'old.reviewer', role: 'reviewer', backend: 'claude', model: 'sonnet', reports_to: 'Someone' },
];

test('the shared reporting line is named once, a different one stays on its line', () => {
  const text = compactAgentList(agents) as string;
  assert.match(text, /^5 agent\(s\): .*they report to Jarvis\./);
  assert.doesNotMatch(text, /reports to Jarvis/);
  assert.match(text, /- old\.reviewer \| reviewer \| claude sonnet \| reports to Someone/);
  assert.match(text, /- Jarvis \| orchestrator \| claude opus \| main/);
});

test('project keeps that project\'s agents and those of no project', () => {
  const text = compactAgentList(agents, 'Shop') as string;
  assert.match(text, /^3 agent\(s\) of project Shop \(of 5\)/);
  assert.match(text, /shop\.kern/);
  assert.match(text, /shop\.ui/);
  assert.match(text, /Jarvis/);
  assert.doesNotMatch(text, /old\./);
});
