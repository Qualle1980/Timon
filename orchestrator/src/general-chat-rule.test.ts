/**
 * The maintainer, 09/12/2026: the General tells the person only the result, in a few plain
 * sentences; the orchestrator role's "regular summaries to the user" stays for
 * other pilots. Fable analysis: 9.2k characters of chat in a 14-minute run.
 *
 * `npm test -- src/general-chat-rule.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

await import('../tests/helpers/claude-provider.js');

const { buildEffectivePrompt, loadConfig, upsertAgent } = await import('./agent.js');
const { getBackend } = await import('./backends/index.js');
const { GENERAL_CHAT_RULE, getRole, roleDirectivesFor } = await import('./agent-roles.js');
const { setMainAgentName } = await import('./main-agent.js');

test('the General\'s role text carries the chat rule instead of regular summaries; another pilot keeps them', () => {
  const role = getRole('orchestrator')!;
  assert.match(role.default_directives, /Regular summaries to the user\./);
  const general = roleDirectivesFor(role.default_directives, true);
  assert.doesNotMatch(general, /Regular summaries/);
  assert.ok(general.includes(GENERAL_CHAT_RULE));
  assert.match(GENERAL_CHAT_RULE, /only the result in 2-4 plain sentences; no tables/);
  assert.equal(roleDirectivesFor(role.default_directives, false), role.default_directives);
});

test('the built prompt of the main agent reads the rule, a second orchestrator does not', () => {
  const config = (name: string) => ({ name, system_prompt: '# pilot\n', config: { role: 'orchestrator' as const } });
  upsertAgent(config('chat-general'));
  upsertAgent(config('chat-pilot'));
  setMainAgentName('chat-general');
  const general = buildEffectivePrompt('chat-general', loadConfig('chat-general'), getBackend('claude'));
  const pilot = buildEffectivePrompt('chat-pilot', loadConfig('chat-pilot'), getBackend('claude'));
  assert.ok(general.includes(GENERAL_CHAT_RULE));
  assert.doesNotMatch(general, /Regular summaries to the user/);
  assert.equal(pilot.includes(GENERAL_CHAT_RULE), false);
  assert.match(pilot, /Regular summaries to the user/);
});
