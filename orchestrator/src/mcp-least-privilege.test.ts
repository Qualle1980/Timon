import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { externalConnectorsToCut, missionMcpConfinement } from './mcp-least-privilege.js';

const SERVERS = [
  { id: 'ext-claude.ai-notes', name: 'claude.ai Notes', source: 'claude_ai' as const },
  { id: 'ext-claude.ai-gmail', name: 'claude.ai Gmail', source: 'claude_ai' as const },
  { id: 'ext-context7', name: 'context7', source: 'claude_cli' as const },
  { id: 'ext-timon', name: 'timon', source: 'claude_cli' as const },
  { id: 'local-acme', name: 'acme', source: 'timon' as const },
];

test('with no connector named, a task agent inherits no account connector', () => {
  const cut = externalConnectorsToCut(SERVERS, { wanted: new Set(), kept: '', readOnly: false });
  assert.deepEqual(cut, ['ext-claude.ai-notes', 'ext-claude.ai-gmail', 'ext-context7']);
});

test('the named notes connector is kept, every other one is cut', () => {
  const cut = externalConnectorsToCut(SERVERS, { wanted: new Set(), kept: 'ext-claude.ai-notes', readOnly: false });
  assert.deepEqual(cut, ['ext-claude.ai-gmail', 'ext-context7']);
});

test('a mission that reads untrusted data keeps not even the named connector', () => {
  const cut = externalConnectorsToCut(SERVERS, { wanted: new Set(), kept: 'ext-claude.ai-notes', readOnly: true });
  assert.ok(cut.includes('ext-claude.ai-notes'));
});

test('what the agent asks for stays, and Timon\'s own servers and local servers are never cut', () => {
  const cut = externalConnectorsToCut(SERVERS, { wanted: new Set(['ext-context7']), kept: '', readOnly: false });
  assert.deepEqual(cut, ['ext-claude.ai-notes', 'ext-claude.ai-gmail']);
});

// ── Codex p13s4codex1 H1 ───────────────────────────────────────────────────

test('p13s4codex1 H1: a General mission keeps no agent server, no notes connector and no project browser', () => {
  const general = missionMcpConfinement({ task: false, conversion: false, general: true });
  assert.deepEqual(general, { agentServers: false, cutConnectors: true, keepVault: false, projectBrowser: false });
  const cut = externalConnectorsToCut(SERVERS, { wanted: new Set(), kept: 'ext-claude.ai-notes', readOnly: !general.keepVault });
  assert.ok(cut.includes('ext-claude.ai-notes'), 'a write-capable vault connector is cut too');
  // Unchanged for the others: a task keeps its notes connector and browser, a conversion its browser.
  assert.deepEqual(missionMcpConfinement({ task: true, conversion: false, general: false }), { agentServers: true, cutConnectors: true, keepVault: true, projectBrowser: true });
  assert.deepEqual(missionMcpConfinement({ task: false, conversion: true, general: false }), { agentServers: false, cutConnectors: true, keepVault: false, projectBrowser: true });
  assert.deepEqual(missionMcpConfinement({ task: false, conversion: false, general: false }), { agentServers: true, cutConnectors: false, keepVault: true, projectBrowser: true });
});
