// french-ok-file: the French locale of the waiting page under test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitingPage, waitingUrl } from './waiting-page.js';
import { LIGHT_THEME, THEME } from './data-update.js';
import { FIRST_RUN_THEME } from './first-run-theme.js';

test('the waiting page paints the theme background of the scheme', () => {
  assert.ok(waitingPage('en', 'dark', 'service').includes(THEME.background));
  assert.ok(waitingPage('en', 'light', 'service').includes(LIGHT_THEME.background));
});

test('the service step is active first, the interface and project pending', () => {
  const html = waitingPage('en', 'dark', 'service');
  assert.match(html, /<li class="active">.*Starting the service…/);
  assert.match(html, /<li class="pending">.*Interface</);
  assert.match(html, /<li class="pending">.*Project</);
  assert.match(html, /Starting Timon…/);
});

test('once the service is ready the interface is the step in progress', () => {
  const html = waitingPage('en', 'dark', 'interface');
  assert.match(html, /<li class="done">.*Service ready/);
  assert.match(html, /<li class="active">.*Starting the interface…/);
  assert.match(html, /<li class="pending">.*Project</);
});

test('once the interface answers the project step is in progress', () => {
  const html = waitingPage('en', 'dark', 'workspace', false, false, { phase: 'workspace' });
  assert.match(html, /<li class="done">.*Service ready/);
  assert.match(html, /<li class="done">.*Interface ready/);
  assert.match(html, /<li class="active">.*Opening your project…/);
  assert.match(html, /Preparing your project and conversation/);
});

test('opening early names what is still loading', () => {
  const html = waitingPage('en', 'dark', 'workspace', false, false, null, true);
  assert.match(html, /Opening anyway — your project or conversation is still loading/);
});

test('a recovering second window says it opens by itself', () => {
  const html = waitingPage('en', 'dark', 'interface', false, false, null, false, true);
  assert.match(html, /will open by itself/);
});

test('French copy follows the locale', () => {
  const html = waitingPage('fr-FR', 'dark', 'interface');
  assert.match(html, /Démarrage de Timon…/);
  assert.match(html, /Démarrage de l’interface…/);
  assert.match(html, /lang="fr"/);
});

test('a failed startup drops the steps and says so', () => {
  const html = waitingPage('en', 'dark', 'failed');
  assert.match(html, /Timon did not start\./);
  assert.doesNotMatch(html, /<li/);
});

test('the page runs no script and loads nothing remote', () => {
  const html = waitingPage('en', 'dark', 'interface');
  assert.doesNotMatch(html, /<script|src=|href=/);
  assert.match(html, /default-src 'none'/);
  assert.ok(waitingUrl('en', 'dark', 'interface').startsWith('data:text/html;charset=utf-8,'));
});

test('the handover of a first setup says Timon restarts, in both languages', () => {
  assert.match(waitingPage('en', 'dark', 'service', true), /Restarting Timon…/);
  assert.match(waitingPage('fr-FR', 'light', 'service', true), /Timon redémarre…/);
  assert.match(waitingPage('en', 'dark', 'interface', true), /handing over to its background service/);
  assert.doesNotMatch(waitingPage('en', 'dark', 'service'), /Restarting/);
});

test('a first launch waits in the onboarding look, its steps in the corner card', () => {
  for (const step of ['service', 'interface'] as const) {
    const html = waitingPage('fr-FR', 'light', step, false, true);
    assert.ok(html.includes(FIRST_RUN_THEME.light.background), 'the Timon background');
    assert.ok(!html.includes(LIGHT_THEME.background), 'not the product palette');
    assert.match(html, /radial-gradient/);
    assert.doesNotMatch(html, /<h1/, 'nothing in the centre');
    assert.match(html, /<aside class="card" role="status"[^>]*><p class="card-title">Démarrage de Timon…/, 'the steps sit in the card');
  }
  assert.ok(waitingPage('en', 'dark', 'service', false, true).includes(FIRST_RUN_THEME.dark.background));
});

test('the release check of a first launch takes the same look', () => {
  const html = waitingPage('en', 'dark', 'verifying', false, true);
  assert.ok(html.includes(FIRST_RUN_THEME.dark.background));
  assert.ok(!html.includes(THEME.background));
  assert.match(html, /<aside class="card"[^>]*>.*<li class="active">/s);
});

test('the steps never fill the window: a corner card, the centre empty', () => {
  for (const step of ['verifying', 'service', 'interface', 'workspace'] as const) {
    const html = waitingPage('en', 'dark', step);
    assert.match(html, /\.card\{position:fixed;bottom:16px;inset-inline-end:16px/);
    assert.doesNotMatch(html, /<main>/, step);
  }
});

test('a first launch keeps the restart sentence and the failure, in its own look', () => {
  const restart = waitingPage('en', 'dark', 'service', true, true);
  assert.match(restart, /<main><h1>Restarting Timon…/);
  assert.ok(restart.includes(FIRST_RUN_THEME.dark.background));
  const failed = waitingPage('en', 'dark', 'failed', false, true);
  assert.match(failed, /Timon did not start\./);
  assert.doesNotMatch(failed, /class="card"/);
  assert.ok(failed.includes(FIRST_RUN_THEME.dark.background));
  assert.doesNotMatch(waitingPage('en', 'dark', 'service', false, true), /<script|src=|href=/);
});

test('a later launch keeps its diagnostic, in its own palette', () => {
  assert.match(waitingPage('en', 'dark', 'interface'), /<li class="done">.*Service ready/);
  assert.ok(!waitingPage('en', 'dark', 'interface').includes(FIRST_RUN_THEME.dark.background));
});

test('while the service starts, the page says what the daemon loads, with a bar', () => {
  const html = waitingPage('en', 'dark', 'service', false, false, { phase: 'modules', done: 12, total: 40 });
  assert.match(html, /Loading modules \(12 of 40\)…/);
  assert.match(html, /role="progressbar"[^>]*aria-valuenow="29"/);
  assert.match(waitingPage('de', 'dark', 'service', false, false, { phase: 'providers' }), /KI-Anbieter werden geprüft…/);
});

test('the boot step is not shown once the service answers or without one', () => {
  assert.doesNotMatch(waitingPage('en', 'dark', 'interface', false, false, { phase: 'plugins' }), /progressbar/);
  assert.doesNotMatch(waitingPage('en', 'dark', 'service'), /progressbar/);
});
