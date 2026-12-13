import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENERAL_CONTEXT_WINDOW_SETTING, GENERAL_HANDOFF_THRESHOLD_SETTING, contextTokensOfAssistant, freshSessionKickoff,
  generalContextWindowEnv, generalContextWindowTokens, generalEmergencyWindowTokens, generalHandoffThresholdPct,
  generalHandoffThresholdTokens, handoffDue, handoffPathOf, isClaudeBackend,
  compactBoundaryOf, compactedKickoff, generalCompactInstruction,
} from './general-context-window.js';
import { resolve } from './settings.js';

test('the setting exists with the default the maintainers run with, and the CLI bounds', () => {
  const def = resolve(GENERAL_CONTEXT_WINDOW_SETTING)?.def;
  assert.ok(def, 'setting registered');
  assert.equal(def.default, 400_000);
  assert.equal(def.min, 100_000);
  assert.equal(def.max, 1_000_000);
  assert.equal(generalContextWindowTokens(), 400_000);
});

test('the window is clamped to what the CLI accepts, whatever env or config wrote', () => {
  assert.equal(generalContextWindowTokens(() => 50_000), 100_000);
  assert.equal(generalContextWindowTokens(() => 5_000_000), 1_000_000);
  assert.equal(generalContextWindowTokens(() => 250_000.4), 250_000);
  assert.equal(generalContextWindowTokens(() => Number.NaN), 400_000);
  assert.equal(generalContextWindowTokens(() => { throw new Error('registry down'); }), 400_000);
});

test('only a General turn on the Claude CLI gets the auto-compact window', () => {
  const ceilings = { BASH_MAX_OUTPUT_LENGTH: '12000', MAX_MCP_OUTPUT_TOKENS: '6000' };
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude', general: true, window: 400_000 }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000', ...ceilings });
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude@work', general: true, window: 200_000 }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000', ...ceilings });
  // A worker's context ends with its mission; another CLI does not read the variable.
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude', general: false, window: 400_000 }), {});
  assert.deepEqual(generalContextWindowEnv({ backend: 'codex', general: true, window: 400_000 }), {});
  assert.equal(isClaudeBackend('claude'), true);
  assert.equal(isClaudeBackend('grok'), false);
});

test('the handoff named in the answer is found, whatever the language around it, the last one winning', () => {
  assert.equal(handoffPathOf('Done.\nHANDOFF: W:\\wg\\handoff\\2026-12-05-1730.md'), 'W:\\wg\\handoff\\2026-12-05-1730.md');
  assert.equal(handoffPathOf('All noted.\nhandoff: `W:\\wg\\handoff\\a.md`\n'), 'W:\\wg\\handoff\\a.md');
  assert.equal(handoffPathOf('**HANDOFF:** ignored\nHANDOFF: /tmp/first.md\nHANDOFF: /tmp/second.md'), '/tmp/second.md');
  assert.equal(handoffPathOf('No handoff line here; HANDOFF: inside a sentence does not count.'), null);
  assert.equal(handoffPathOf(''), null);
  assert.equal(handoffPathOf(null), null);
});

test('a new_project fresh session names the new project and still points at the handoff', () => {
  const kickoff = freshSessionKickoff('/h.md', { reason: 'new_project' });
  assert.match(kickoff, /new project/i);
  assert.match(kickoff, /Read your handoff first: \/h\.md/);
  assert.match(kickoff, /mission_list/);
});

test('the first message of the fresh session points to the handoff before anything else', () => {
  const named = freshSessionKickoff('W:\\wg\\handoff\\a.md');
  assert.match(named, /fresh session/);
  assert.match(named, /Read your handoff first: W:\\wg\\handoff\\a\.md/);
  assert.match(freshSessionKickoff(null), /newest handoff/);
});

test('the handoff threshold is 80 % of the limit by default and clamped to 50–95', () => {
  const def = resolve(GENERAL_HANDOFF_THRESHOLD_SETTING)?.def;
  assert.ok(def, 'setting registered');
  assert.equal(def.default, 80);
  assert.equal(def.min, 50);
  assert.equal(def.max, 95);
  assert.equal(generalHandoffThresholdPct(), 80);
  assert.equal(generalHandoffThresholdTokens(400_000), 320_000);
  assert.equal(generalHandoffThresholdTokens(150_000, 80), 120_000);
  assert.equal(generalHandoffThresholdPct(() => 20), 50);
  assert.equal(generalHandoffThresholdPct(() => 99), 95);
  assert.equal(generalHandoffThresholdPct(() => Number.NaN), 80);
  assert.equal(generalHandoffThresholdPct(() => { throw new Error('registry down'); }), 80);
  assert.equal(handoffDue({ tokens: 320_000, limit: 400_000, thresholdPct: 80, state: null }), true);
  assert.equal(handoffDue({ tokens: 319_999, limit: 400_000, thresholdPct: 80, state: null }), false);
  assert.equal(handoffDue({ tokens: 390_000, limit: 400_000, thresholdPct: 80, state: 'handoff_requested' }), false, 'once asked, not again');
  assert.equal(handoffDue({ tokens: 390_000, limit: 400_000, thresholdPct: 80, state: 'handoff_failed' }), false);
  assert.equal(handoffDue({ tokens: undefined, limit: 400_000, thresholdPct: 80, state: null }), false, 'nothing measured yet');
});

test('the emergency window is the limit plus 10 %, and never closer than 80k above the threshold', () => {
  const at = (limit: number) => generalEmergencyWindowTokens(limit, generalHandoffThresholdTokens(limit, 80));
  assert.equal(at(400_000), 440_000);
  assert.equal(at(150_000), 200_000);
  assert.equal(at(100_000), 160_000);
  assert.equal(at(1_000_000), 1_000_000);
});

test("the General's launch gets the emergency window, not the limit", () => {
  // Defaults: limit 400k, threshold 80 % = 320k, emergency window 440k.
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude', general: true }), {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '440000', BASH_MAX_OUTPUT_LENGTH: '12000', MAX_MCP_OUTPUT_TOKENS: '6000',
  });
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude', general: false }), {});
});

test('context size is the last main-chain assistant usage, input plus both cache figures', () => {
  const assistant = (usage: unknown, parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { usage } });
  assert.equal(contextTokensOfAssistant(assistant({ input_tokens: 12, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 4_000, output_tokens: 900 })), 304_012);
  assert.equal(contextTokensOfAssistant(assistant({ input_tokens: 5 })), 5);
  // A sub-agent works in its own context.
  assert.equal(contextTokensOfAssistant(assistant({ input_tokens: 9, cache_read_input_tokens: 9 }, 'toolu_1')), null);
  assert.equal(contextTokensOfAssistant(assistant(undefined)), null);
  assert.equal(contextTokensOfAssistant(assistant({ output_tokens: 10 })), null);
  assert.equal(contextTokensOfAssistant({ type: 'assistant', message: { content: [] } }), null);
  assert.equal(contextTokensOfAssistant(null), null);
});

test("a result's summed usage is never taken for the context size", () => {
  const result = { type: 'result', subtype: 'success', usage: { input_tokens: 40, cache_read_input_tokens: 2_400_000, cache_creation_input_tokens: 10_000 } };
  assert.equal(contextTokensOfAssistant(result), null);
  assert.equal(contextTokensOfAssistant({ ...result, message: { usage: result.usage } }), null);
});

test("the kickoff of a handoff session carries the daemon's facts and the late messages", () => {
  const facts = '- Mission: m-1\n- Running worker missions: none';
  const kickoff = freshSessionKickoff('/wg/handoff/2026-12-05-2330.md', { reason: 'handoff_threshold', facts, lateMessages: ['Bitte auch den Test 9 vorbereiten.'] });
  const lines = kickoff.split('\n');
  assert.match(lines[0]!, /fresh session after your handoff/);
  assert.equal(lines[1], 'Read your handoff first: /wg/handoff/2026-12-05-2330.md', 'the handoff comes before anything else');
  assert.ok(kickoff.includes(facts), 'the facts are given whole');
  assert.match(kickoff, /these are right/);
  assert.match(kickoff, /the person still wrote[^\n]*\nBitte auch den Test 9 vorbereiten\./);
  assert.match(kickoff, /step 1 of its next steps/);
  // Late messages are capped: they must not take the fresh context.
  const long = freshSessionKickoff('/h.md', { reason: 'handoff_threshold', lateMessages: ['x'.repeat(5_000)] });
  assert.ok(long.length < 3_000);
  // The compaction path keeps its wording, and a call without options stays valid.
  assert.equal(freshSessionKickoff('/h.md', { reason: 'auto_compact' }), freshSessionKickoff('/h.md'));
  assert.doesNotMatch(freshSessionKickoff('/h.md'), /Facts from Timon|still wrote/);
});

test('handoffDue: a fresh session that starts above the threshold is not asked until it grew 20k', () => {
  // 100k at 50 % = 50k threshold; the General's base prompt alone is about 55k (live test 2026-12-06).
  assert.equal(handoffDue({ tokens: 56_000, limit: 100_000, thresholdPct: 50, state: null, sessionStartTokens: 55_000 }), false);
  assert.equal(handoffDue({ tokens: 74_999, limit: 100_000, thresholdPct: 50, state: null, sessionStartTokens: 55_000 }), false);
  assert.equal(handoffDue({ tokens: 75_000, limit: 100_000, thresholdPct: 50, state: null, sessionStartTokens: 55_000 }), true);
  // A long session that grew past the threshold is asked as before.
  assert.equal(handoffDue({ tokens: 320_000, limit: 400_000, thresholdPct: 80, state: null, sessionStartTokens: 55_000 }), true);
  // Unknown start: no growth check.
  assert.equal(handoffDue({ tokens: 56_000, limit: 100_000, thresholdPct: 50, state: null, sessionStartTokens: null }), true);
});

test('a compaction boundary reads its trigger and both token figures, null where the CLI names none', () => {
  const boundary = (meta: unknown) => ({ type: 'system', subtype: 'compact_boundary', compact_metadata: meta });
  assert.deepEqual(compactBoundaryOf('system', boundary({ trigger: 'auto', pre_tokens: 167_923, post_tokens: 8_158 })), { trigger: 'auto', preTokens: 167_923, postTokens: 8_158 });
  assert.deepEqual(compactBoundaryOf('system', boundary({ trigger: 'manual', pre_tokens: 70_113 })), { trigger: 'manual', preTokens: 70_113, postTokens: null });
  assert.deepEqual(compactBoundaryOf('system', boundary(undefined)), { trigger: null, preTokens: null, postTokens: null });
  assert.equal(compactBoundaryOf('system', { subtype: 'init' }), null);
  assert.equal(compactBoundaryOf('assistant', boundary({ trigger: 'auto' })), null);
});

test('the in-place compaction keeps only the handoff path, the job and the next step, on one line', () => {
  const path = 'W:/wg/handoff/2026-12-08-1700.md';
  const text = generalCompactInstruction(path);
  assert.ok(!text.includes('\n'), 'one line: a slash command ends at the line break');
  assert.match(text, /^Summarize ONLY: /);
  assert.ok(text.includes(path));
  assert.match(text, /current job in one sentence/);
  assert.match(text, /very next step/);
  assert.match(text, /No tool output, no finished items, no history/);
  // LT8 L8-9: the HANDOFF line was a one-off, not a rule for every later answer.
  assert.match(text, /The handoff is done\. Do not write a HANDOFF line again unless Timon asks for a new handoff\.$/);
});

test('the turn after an in-place compaction reads the handoff first, in the same conversation', () => {
  const kickoff = compactedKickoff('/wg/handoff/a.md', { facts: '- Mission: m-1', lateMessages: ['[agent w] report'] });
  const lines = kickoff.split('\n');
  assert.match(lines[0]!, /compacted your context in place/);
  assert.doesNotMatch(kickoff, /fresh session|new conversation/);
  assert.equal(lines[1], 'Read your handoff first: /wg/handoff/a.md');
  assert.ok(kickoff.includes('- Mission: m-1'));
  assert.match(kickoff, /\[agent w\] report/);
  assert.ok(compactedKickoff('/h.md', { lateMessages: ['x'.repeat(5_000)] }).length < 3_000);
});
