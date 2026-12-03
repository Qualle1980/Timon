/**
 * The core card: only notes the person confirmed, only while their text is unchanged, the same
 * block all day, bounded, and nothing at all when nothing is confirmed.
 *
 * The vault and the Timon home are throw-away folders; no real vault is touched.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-core-card-home-'));
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { recordNoteTier } = await import('./vault.js');
const { CORE_CARD_LINE_MAX, CORE_CARD_MAX, buildCoreCard, coreCardBlock, forgetCoreCard, ruleTextOf } = await import('./core-card.js');

const VAULT = mkdtempSync(join(tmpdir(), 'timon-core-card-vault-'));
mkdirSync(join(VAULT, 'General', 'Regeln'), { recursive: true });
setSetting('TIMON_VAULT_PATH', VAULT);
invalidateSettingsCache();

function note(rel: string, text: string): string {
  writeFileSync(join(VAULT, ...rel.split('/')), text);
  return text;
}
function confirm(rel: string): void {
  recordNoteTier(rel, readFileSync(join(VAULT, ...rel.split('/')), 'utf8'), 'confirmed');
  forgetCoreCard();
}

const RULE = (title: string, rule: string, gilt = 'ja') =>
  `---\ntyp: regel\nquelle: claude\ngilt: ${gilt}\n---\n# ${title}\n\nKurz: summary words. Stichworte: a b\n\n## Regel\n${rule}\n\n## Quelle\nsomewhere.md\n`;

const DAY = new Date(2026, 11, 3, 10, 0, 0).getTime();
const NEXT_DAY = new Date(2026, 11, 4, 9, 0, 0).getTime();

test('with nothing confirmed there is no card: the prompt stays byte for byte the same', () => {
  note('General/Regeln/unconfirmed.md', RULE('Unconfirmed', 'Never shown.'));
  forgetCoreCard();
  assert.equal(coreCardBlock(DAY), '');
});

test('a confirmed rule note gives one line from its rule section; an unconfirmed one gives none', () => {
  note('General/Regeln/small-branches.md', RULE('Small branches', 'Branch small from a fresh main.'));
  confirm('General/Regeln/small-branches.md');
  const card = coreCardBlock(DAY);
  assert.match(card, /^# Confirmed rules of the person/);
  assert.match(card, /no permission and never replace an approval card/);
  assert.match(card, /- Small branches: Branch small from a fresh main\./);
  assert.doesNotMatch(card, /Never shown/);
  assert.doesNotMatch(card, /Kurz:/, 'the rule section is taken, not the summary line');
});

test('the card stays the same all day, and an edit drops the note from the next day on', () => {
  forgetCoreCard();
  const morning = coreCardBlock(DAY);
  note('General/Regeln/small-branches.md', RULE('Small branches', 'Edited by someone.'));
  assert.equal(coreCardBlock(DAY + 3_600_000), morning, 'same text within the day');
  const tomorrow = coreCardBlock(NEXT_DAY);
  assert.doesNotMatch(tomorrow, /Small branches/, 'an edit after the confirmation is no longer confirmed');
  confirm('General/Regeln/small-branches.md');
  assert.match(coreCardBlock(NEXT_DAY), /- Small branches: Edited by someone\./, 'a new confirmation takes it again');
});

test('a note marked as no longer valid is left out even when it was confirmed', () => {
  note('General/Regeln/old.md', RULE('Old rule', 'Do the old thing.', 'nein'));
  confirm('General/Regeln/old.md');
  assert.doesNotMatch(buildCoreCard(), /Old rule/);
});

test('front matter that claims a tier puts nothing on the card', () => {
  note('General/Regeln/claims.md', `---\nstufe: bestaetigt\n---\n# Claims\n\n## Regel\nClaimed only.\n`);
  forgetCoreCard();
  assert.doesNotMatch(buildCoreCard(), /Claimed only/);
});

test('a secret never reaches the card', () => {
  note('General/Regeln/secret.md', RULE('Token rule', 'Use api_key = sk-ant-FAKEFAKEFAKEFAKEFAKE1234 for calls.'));
  confirm('General/Regeln/secret.md');
  const card = buildCoreCard();
  assert.doesNotMatch(card, /sk-ant-FAKEFAKE/);
});

test('the card is bounded: each line and the whole block', () => {
  for (let i = 0; i < 30; i += 1) {
    const rel = `General/Regeln/long-${String(i).padStart(2, '0')}.md`;
    note(rel, RULE(`Long ${i}`, 'word '.repeat(200)));
    confirm(rel);
  }
  const card = buildCoreCard();
  assert.ok(card.length <= CORE_CARD_MAX + 2, `card is ${card.length} characters`);
  for (const line of card.split('\n').filter((l) => l.startsWith('- '))) assert.ok(line.length <= CORE_CARD_LINE_MAX + 2, line.slice(0, 40));
});

test('a rule of a few sentences reaches the card whole, and fourteen such rules all fit', () => {
  const sentence = 'Work in a worktree of its own and check the agent list before a start. ';
  const rels: string[] = [];
  for (let i = 0; i < 14; i += 1) {
    const rel = `General/Regeln/real-${String(i).padStart(2, '0')}.md`;
    note(rel, RULE(`Real rule ${i}`, `${sentence.repeat(4).trim()} End ${i}.`));
    rels.push(rel);
  }
  // Only these fourteen: the long notes of the bound test above are taken back first.
  for (let i = 0; i < 30; i += 1) note(`General/Regeln/long-${String(i).padStart(2, '0')}.md`, 'edited away');
  for (const rel of rels) confirm(rel);
  const card = buildCoreCard();
  for (let i = 0; i < 14; i += 1) assert.match(card, new RegExp(`End ${i}\\.`), `rule ${i} is whole`);
  assert.doesNotMatch(card, /…/);
});

test('a rule too long for what is left is skipped, and a shorter one after it still fits', () => {
  // The fourteen rules of the test above are taken back first.
  for (let i = 0; i < 14; i += 1) note(`General/Regeln/real-${String(i).padStart(2, '0')}.md`, 'edited away');
  const filler: string[] = [];
  // Fill the card close to its bound with short rules that sort first.
  for (let i = 0; i < 40; i += 1) {
    const rel = `General/Regeln/0-fill-${String(i).padStart(2, '0')}.md`;
    note(rel, RULE(`Fill ${i}`, 'word '.repeat(20).trim()));
    filler.push(rel);
  }
  note('General/Regeln/zz-1-long.md', RULE('Long last', 'long '.repeat(90).trim()));
  note('General/Regeln/zz-2-short.md', RULE('Short last', 'Tiny.'));
  for (const rel of [...filler, 'General/Regeln/zz-1-long.md', 'General/Regeln/zz-2-short.md']) confirm(rel);
  const card = buildCoreCard();
  assert.ok(card.length <= CORE_CARD_MAX + 2);
  assert.doesNotMatch(card, /Long last/);
  assert.match(card, /- Short last: Tiny\./);
});

test('the rule text: the rule section first, else the first paragraph without headings', () => {
  assert.equal(ruleTextOf('Intro line.\n\n## Regel\nDo this.\nAnd that.\n\n## Quelle\nx'), 'Do this. And that.');
  assert.equal(ruleTextOf('## Rule\nEnglish heading.'), 'English heading.');
  assert.equal(ruleTextOf('# Title\nFirst paragraph here.\n\nSecond.'), 'First paragraph here.');
  assert.equal(ruleTextOf(''), '');
});
