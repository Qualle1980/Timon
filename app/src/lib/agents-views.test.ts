import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeAgentsView } from '../app/agents/view-mode';
import {
  agentsPageViews,
  agentsViewHref,
  canonicalAgentsViewKey,
  isAgentsPageView,
  resolveAgentsView,
} from './agents-views';
import { setLocale } from './i18n';
import './i18n-test-locales';
import { declareLayoutSlots } from './plugin-host/client-plugin-host';
import { resetSlotsForTests, slotEntry, register, slotKind } from './plugin-host/slots';
import { mountBundledClients } from '../plugins-client/mount';
import { isSlotAdmissible } from './plugin-host/slot-compat';
import type { Capabilities } from './capabilities';

test('old Grid and Workspaces links resolve to Projects for the redirect', () => {
  assert.equal(normalizeAgentsView('grid'), 'projects');
  assert.equal(normalizeAgentsView('workspaces'), 'projects');
  assert.equal(normalizeAgentsView('projects'), 'projects');
  assert.equal(normalizeAgentsView('company'), 'company');
  assert.equal(normalizeAgentsView('list'), null);
  assert.equal(normalizeAgentsView('graph'), null);
  assert.equal(normalizeAgentsView('canvas'), null);
  assert.equal(normalizeAgentsView('missing'), null);
});

test('an address names a page view; canvas is the former name of the graph', () => {
  assert.equal(canonicalAgentsViewKey('grid'), 'projects');
  assert.equal(canonicalAgentsViewKey('workspaces'), 'projects');
  assert.equal(canonicalAgentsViewKey('canvas'), 'graph');
  for (const view of ['list', 'graph', 'projects', 'company', 'acme-3d']) {
    assert.equal(canonicalAgentsViewKey(view), view);
  }
  for (const value of [null, undefined, '', 'Canvas', '../x', 'a b', 'x'.repeat(65)]) {
    assert.equal(canonicalAgentsViewKey(value), null, String(value));
  }
  assert.equal(isAgentsPageView('list'), true);
  assert.equal(isAgentsPageView('graph'), true);
  assert.equal(isAgentsPageView('projects'), false);
});

test('the page opens on the list by default; graph is addressed with ?view=graph', () => {
  setLocale('en');
  const views = agentsPageViews();
  assert.deepEqual(views.map((view) => [view.key, view.isDefault]), [
    ['list', true],
    ['graph', false],
  ]);
  assert.equal(resolveAgentsView(views, null)?.key, 'list');
  assert.equal(resolveAgentsView(views, 'graph')?.key, 'graph');
  assert.equal(resolveAgentsView(views, 'gone')?.key, 'list');
  assert.equal(agentsViewHref(views, 'list'), '/agents');
  assert.equal(agentsViewHref(views, 'graph'), '/agents?view=graph');
  assert.equal(agentsViewHref(views, 'gone'), '/agents');
});

test('product view labels follow the locale', () => {
  setLocale('en');
  assert.equal(agentsPageViews().find((view) => view.key === 'list')?.label, 'List');
  assert.equal(agentsPageViews().find((view) => view.key === 'graph')?.label, 'Graph');
  setLocale('de');
  assert.equal(agentsPageViews().find((view) => view.key === 'list')?.label, 'Liste');
  assert.equal(agentsPageViews().find((view) => view.key === 'graph')?.label, 'Graph');
  setLocale('fr');
  assert.equal(agentsPageViews().find((view) => view.key === 'list')?.label, 'Liste');
  assert.equal(agentsPageViews().find((view) => view.key === 'graph')?.label, 'Graphe');
  setLocale('en');
});

test('Projects is independently disabled and restored through plugin lifecycle', () => {
  resetSlotsForTests();
  declareLayoutSlots();
  const dispose = mountBundledClients(null);
  assert.equal(slotEntry('agents.view', 'projects')?.pluginId, '@timon/agents-projects');
  dispose();
  const caps: Capabilities = { edition: 'full', profile: 'local', capabilities: [], modules: [{ id: '@timon/agents-projects', tier: 'std', active: false, reason: 'disabled', missing: [] }], ui: { hidden: [], home: '/' }, kernel: true, developer: { unsignedPlugins: false } };
  const off = mountBundledClients(caps);
  assert.equal(slotEntry('agents.view', 'projects'), null);
  assert.equal(slotKind('agents.left.widget'), 'list', 'the sidebar hosts survive removing a view');
  off();
  const on = mountBundledClients(null);
  assert.ok(slotEntry('agents.view', 'projects'));
  on();
});

test('Company is an exact plugin slot and disappears when its package is disposed', () => {
  resetSlotsForTests();
  declareLayoutSlots();
  assert.equal(isSlotAdmissible(['cockpit.widget'], 'agents.view'), false);
  assert.equal(isSlotAdmissible(['agents.view'], 'agents.view'), true);
  const dispose = register({ slot: 'agents.view', key: 'company', pluginId: 'company' }, () => null);
  assert.equal(slotEntry('agents.view', 'company')?.pluginId, 'company');
  dispose();
  assert.equal(slotEntry('agents.view', 'company'), null);
});

test('Company ships with the app but stays hidden until its ui option says otherwise', () => {
  resetSlotsForTests();
  declareLayoutSlots();
  // Beta 12/09/2026: the module ships and runs, its surfaces do not.
  const dispose = mountBundledClients(null);
  assert.equal(slotEntry('agents.view', 'company'), null);
  assert.equal(slotEntry('page', '/company'), null);
  dispose();
  const caps: Capabilities = { edition: 'full', profile: 'local', capabilities: [], modules: [{ id: '@timon/company', tier: 'std', active: false, reason: 'disabled', missing: [] }], ui: { hidden: [], home: '/' }, kernel: true, developer: { unsignedPlugins: false } };
  const off = mountBundledClients(caps);
  assert.equal(slotEntry('agents.view', 'company'), null);
  off();
});

test('Company comes back whole when the config opts into its ui option', () => {
  resetSlotsForTests();
  declareLayoutSlots();
  const caps: Capabilities = { edition: 'full', profile: 'local', capabilities: [], modules: [{ id: '@timon/company', tier: 'std', active: true, reason: null, missing: [], options: { ui: true } }], ui: { hidden: [], home: '/' }, kernel: true, developer: { unsignedPlugins: false } };
  const on = mountBundledClients(caps);
  assert.equal(slotEntry('agents.view', 'company')?.pluginId, '@timon/company');
  assert.equal(slotEntry('page', '/company')?.pluginId, '@timon/company');
  on();
  assert.equal(slotEntry('agents.view', 'company'), null);
});
