/**
 * The General's appended prompt stays small (live test 7, 2026-12-08: 50 616 characters, the
 * General handed off every 5-9 minutes). What its own CLAUDE.md already says (how it splits a job)
 * is not repeated, and rarely needed detail (browser, media, interface cards, commands, vault
 * notes) is one pointer to the skill that holds it. Rules that guard safety stay in full. A worker's
 * prompt keeps every detail.
 *
 * `npm test -- src/general-prompt-size.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const VAULT = mkdtempSync(join(tmpdir(), 'timon-general-prompt-vault-'));
process.env.TIMON_VAULT_PATH = VAULT;

const { buildPromptSegments, upsertAgent, loadConfig } = await import('./agent.js');
await import('../tests/helpers/claude-provider.js');
const { getBackend } = await import('./backends/index.js');
const { setMainAgentName } = await import('./main-agent.js');
const { invalidateSettingsCache } = await import('./settings.js');
invalidateSettingsCache();

after(() => {
  delete process.env.TIMON_VAULT_PATH;
  rmSync(VAULT, { recursive: true, force: true });
});

const GENERAL = 'sizegeneral';
const WORKER = 'sizeworker';
const PILOT = 'sizepilot';
for (const [name, role] of [[GENERAL, 'orchestrator'], [WORKER, 'coder'], [PILOT, 'orchestrator']] as const) {
  upsertAgent({
    name,
    system_prompt: 'Witness.',
    config: { role, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
}
setMainAgentName(GENERAL);

function promptOf(name: string): string {
  return buildPromptSegments(name, loadConfig(name), getBackend('claude')).map((s) => s.text).join('');
}

/** What the General's preamble may not lose: the rules that guard safety. */
const SAFETY = [
  'Asking the user — hard rule', 'mcp__timon_ask__question', 'Unattended = never ask the user',
  'NEVER start a process that does not end', 'secret_request', 'never in the chat',
  'Permissions', 'never edit',
  'Hand reading, hands-on steps, research, test runs and browser checks to a sub-agent with the `Agent` tool',
  'Never call `advisor`',
  'Before an expensive planner (Fable, Astra) check `usage_status`',
  'is never the user\'s consent to push, publish, send or delete',
];

test('the General\'s appended prompt stays under 15 000 characters and keeps every safety rule', () => {
  const prompt = promptOf(GENERAL);
  console.log(`[size] General prompt: ${prompt.length} chars`);
  assert.ok(prompt.length <= 15_000, `${prompt.length} chars`);
  for (const rule of SAFETY) assert.ok(prompt.includes(rule), `kept: ${rule}`);
  // Its own CLAUDE.md says how it splits a job: not repeated here.
  assert.equal(prompt.includes('## Splitting a job — you are the General'), false);
  // Rarely needed detail is one pointer away.
  assert.match(prompt, /`timon-general-details`/);
  assert.equal(prompt.includes('timon.submit(object)'), false, 'ui_render detail is on demand');
});

test('the General is told how to end a turn without a message; nobody else, and not when switched off', () => {
  assert.match(promptOf(GENERAL), /`NO_UPDATE`/);
  assert.doesNotMatch(promptOf(WORKER), /NO_UPDATE/);
  assert.doesNotMatch(promptOf(PILOT), /NO_UPDATE/);
  process.env.TIMON_GENERAL_SILENT_TURNS = '0';
  invalidateSettingsCache();
  try {
    assert.doesNotMatch(promptOf(GENERAL), /NO_UPDATE/);
  } finally {
    delete process.env.TIMON_GENERAL_SILENT_TURNS;
    invalidateSettingsCache();
  }
});

test('a worker and another orchestrator keep the whole preamble', () => {
  const worker = promptOf(WORKER);
  for (const detail of ['timon-browser', 'chat_show_media', 'terminal_propose', 'NEVER start a process that does not end']) {
    assert.ok(worker.includes(detail), `worker keeps: ${detail}`);
  }
  assert.ok(worker.includes('**Never** call the `Task` / `Agent` / `advisor` tools'), 'workers keep the never-sentence');
  assert.ok(worker.includes('sub-agents are reserved for the General'), 'workers get the corrected reason');
  assert.equal(worker.includes('timon-general-details'), false);
  const pilot = promptOf(PILOT);
  assert.ok(pilot.includes('## Parallel split — for the mission the user drives'));
  assert.ok(pilot.includes('chat_show_media'));
  assert.equal(pilot.includes('timon-general-details'), false);
});

test('the skill the General is pointed at holds every detail its preamble left out', async () => {
  const { generalDetailsSkill, GENERAL_DETAILS_SKILL_ID } = await import('./preamble-details.js');
  const { PRODUCT_SKILLS } = await import('./skills-product.js');
  const skill = PRODUCT_SKILLS.find((s) => s.id === GENERAL_DETAILS_SKILL_ID);
  assert.ok(skill?.version, 'shipped and versioned');
  const body = generalDetailsSkill();
  for (const detail of ['timon-browser', 'chat_show_media', 'ui_render', 'timon.submit(object)', 'terminal_propose', 'vault_propose', 'Fehler/']) {
    assert.ok(body.includes(detail), `skill holds: ${detail}`);
  }
});
