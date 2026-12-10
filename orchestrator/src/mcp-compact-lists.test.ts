/**
 * `backends_list` and `agent_list` answer one short line per entry by default (LT8 L8-6): the
 * whole catalogue (10k characters) and roster (4.5k) went into the General's context for a
 * name or model lookup. `verbose: true` keeps the whole answer.
 *
 * `npm test -- src/mcp-compact-lists.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { loadMcpCatalog } = await import('./remote-mcp/catalog.js');

/** A catalogue shaped like today's install: ten backends, some with long model lists and every field. */
function catalog() {
  const vendors = ['anthropic', 'openai', 'xai', 'google', 'github', 'mistral', 'deepseek', 'qwen', 'moonshot', 'zai'];
  return {
    defaultBackend: 'claude',
    modelBrands: [{ match: 'claude', brand: 'anthropic' }],
    backends: vendors.map((vendor, i) => ({
      id: i === 0 ? 'claude' : `${vendor}-cli`,
      label: `${vendor} CLI`, vendor, brand: vendor, icon: `/icons/${vendor}.svg`,
      signedIn: i % 3 === 0 ? true : i % 3 === 1 ? false : null,
      defaultModel: `${vendor}-large`,
      models: Array.from({ length: i === 1 ? 14 : 4 }, (_, k) => ({ slug: `${vendor}-m${k}`, label: `${vendor} model ${k}`, tier: 'mid', contextWindow: 200_000 })),
      permissionModel: 'per-call', rateLimitReporting: 'structured', accountUsage: true, sessionResumable: true,
      capabilities: { mcp: true, images: true, thinking: true, skills: true, hooks: true, nativeCompact: true },
      subscription: { note: 'Signed in through the provider CLI with a personal subscription plan.' },
      supportedPermissionModes: ['default', 'acceptEdits', 'plan', 'bypassPermissions'],
    })),
  };
}

function agents() {
  return Array.from({ length: 10 }, (_, i) => ({
    name: i === 0 ? 'Jarvis' : `team.worker-${i}`, role: i === 0 ? 'orchestrator' : 'coder', reports_to: i === 0 ? null : 'Jarvis',
    orchestrator: i === 0, backend: i % 2 ? 'codex' : 'claude', model: i % 2 ? 'gpt-5.5' : 'opus', main: i === 0,
    icon_url: `/api/uploads/agents/${i}.png`, look: { shape: 'gem', color: 'teal', eyes: 'happy', accessories: ['hat', 'scarf'] },
    system_prompt: 'x'.repeat(400), skills: ['a', 'b'], mcp_servers: ['timon'], cwd: 'W:/wg',
  }));
}

test('backends_list: one line per backend by default, the whole catalogue with verbose', async () => {
  const { runTool, TextResult } = await loadMcpCatalog();
  const full = catalog();
  const call = async () => full;
  const short = await runTool('backends_list', {}, { call, env: {}, hostFiles: true });
  assert.ok(short instanceof TextResult);
  const text = (short as { text: string }).text;
  const lines = text.split('\n');
  assert.equal(lines.length, 11, 'a heading and one line per backend');
  assert.match(lines[0]!, /^10 backend\(s\), default claude: /);
  assert.match(lines[0]!, /Pick the smallest tier that does the job safely: medium for normal packages and reviews, large only for hard logic or security, with a reason in the plan\./);
  assert.equal(lines[1], '- claude | anthropic | signed in | default anthropic-large | models: medium (mid cost, normal): anthropic-m0, anthropic-m1, anthropic-m2, anthropic-m3');
  assert.match(lines[2]!, /^- openai-cli \| openai \| signed out \| default openai-large \| models: medium \(mid cost, normal\): openai-m0, .*openai-m7 \(\+6 more, verbose: true\)$/);
  assert.match(lines[3]!, /\| sign-in unknown \|/);
  assert.ok(text.length < 2000, `${text.length} characters`);
  assert.ok(JSON.stringify(full).length > 2 * text.length, 'much shorter than the catalogue');
  assert.deepEqual(await runTool('backends_list', { verbose: true }, { call, env: {}, hostFiles: true }), full);
});

test('backends_list: models grouped by their declared tier, an undeclared tier never guessed', async () => {
  const { runTool } = await loadMcpCatalog();
  const call = async () => ({
    defaultBackend: 'codex',
    backends: [{
      id: 'codex', vendor: 'OpenAI', signedIn: true, defaultModel: 'big',
      models: [
        { slug: 'big', tier: 'flagship' }, { slug: 'tiny', tier: 'small' }, { slug: 'plain', tier: 'mid' },
        { slug: 'big-2', tier: 'flagship' }, { slug: 'new-one' },
      ],
    }],
  });
  const text = (await runTool('backends_list', {}, { call, env: {}, hostFiles: true }) as { text: string }).text;
  assert.equal(
    text.split('\n')[1],
    '- codex | OpenAI | signed in | default big | models: small (low cost, fast): tiny; medium (mid cost, normal): plain; '
      + 'large (high cost, slow): big, big-2; tier ?: new-one',
  );
});

test('agent_list: one line per agent by default, every field with verbose', async () => {
  const { runTool, TextResult } = await loadMcpCatalog();
  const roster = agents();
  const call = async () => ({ agents: roster, main_seat: { holder: 'Jarvis', empty: false, candidates: [] } });
  const short = await runTool('agent_list', {}, { call, env: {}, hostFiles: true });
  assert.ok(short instanceof TextResult);
  const text = (short as { text: string }).text;
  const lines = text.split('\n');
  assert.equal(lines.length, 11);
  assert.equal(lines[1], '- Jarvis | orchestrator | claude opus | main');
  // T-3: the reporting line every worker shares is named once in the heading.
  assert.match(lines[0]!, /Unless a line says otherwise they report to Jarvis\./);
  assert.equal(lines[2], '- team.worker-1 | coder | codex gpt-5.5');
  assert.ok(text.length < 2000, `${text.length} characters`);
  const verbose = await runTool('agent_list', { verbose: true }, { call, env: {}, hostFiles: true }) as { agents: Array<Record<string, unknown>> };
  assert.deepEqual(verbose.agents[0], {
    name: 'Jarvis', role: 'orchestrator', reports_to: null, orchestrator: true,
    icon_url: '/api/uploads/agents/0.png', look: roster[0]!.look,
  });
});
