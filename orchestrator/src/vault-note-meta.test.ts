// french-ok-file: German front matter values and words the folding is tested on
/**
 * Front matter and folding. No disk, no network, a temporary home only so a
 * later import cannot touch the real one.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { extractNoteLinks, foldText, lightStem, parseNoteMeta, planRelaxed, resolveNoteLinks, utcToday } from './vault-note-meta.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-vault-meta-'));

test('foldText maps umlauts and sharp s both ways', () => {
  const folded = foldText('Größe');
  assert.equal(folded, foldText('groesse'));
  assert.equal(folded, foldText('GROSSE'));
  assert.equal(foldText('Straße'), foldText('strasse'));
  assert.equal(foldText('STRASSE'), foldText('straße'));
  assert.equal(foldText('für'), foldText('fuer'));
  assert.equal(foldText('true'), 'true');
  assert.equal(foldText(folded), folded);
});

test('parseNoteMeta reads the tier, validity, date and scope fields', () => {
  const tierCases: Array<[string, string]> = [
    ['stufe: beobachtet', 'observed'],
    ['status: proposed', 'observed'],
    ['status: draft', 'observed'],
    ['status: candidate', 'observed'],
    ['stufe: geprüft', 'verified'],
    ['status: verified', 'verified'],
    ['status: reviewed', 'verified'],
    ['stufe: bestätigt', 'confirmed'],
    ['status: confirmed', 'confirmed'],
    ['status: approved', 'confirmed'],
    ['stufe: überholt', 'superseded'],
    ['status: superseded', 'superseded'],
    ['status: deprecated', 'superseded'],
    ['status: obsolete', 'superseded'],
    ['status: archived', 'superseded'],
  ];
  for (const [line, tier] of tierCases) {
    const meta = parseNoteMeta('notes/a.md', `---\n${line}\n---\n# Heading\nBody\n`);
    assert.equal(meta.claimedTier, tier, line);
    assert.equal(meta.superseded, tier === 'superseded', line);
  }

  const hidden = [
    '---\ngilt: nein\n---\n# Stay\nText\n',
    '---\narchived: true\n---\n# Stay\nText\n',
    '---\nersetzt_durch: other.md\n---\n# Stay\nText\n',
    '---\nsuperseded_by: other.md\n---\n# Stay\nText\n',
  ];
  for (const raw of hidden) {
    const meta = parseNoteMeta('notes/a.md', raw);
    assert.equal(meta.superseded, true, raw);
  }
  assert.equal(parseNoteMeta('notes/a.md', '---\ngilt: ja\n---\n# Stay\nText\n').superseded, false);

  const today = utcToday();
  const dated = parseNoteMeta('notes/a.md', '---\nupdated: 2020-01-02\nstand: 1999-01-01\n---\nBody\n');
  assert.equal(dated.date, '2020-01-02');
  assert.equal(parseNoteMeta('notes/a.md', '---\nstand: 2021-05-06T15:04:00Z\n---\nBody\n').date, '2021-05-06');
  assert.equal(parseNoteMeta('notes/a.md', '---\nverified_at: 2022-03-04\n---\nBody\n').date, '2022-03-04');
  assert.equal(parseNoteMeta('notes/a.md', '---\ncreated: 2019-08-07\n---\nBody\n').date, '2019-08-07');
  assert.equal(parseNoteMeta('notes/a.md', '---\ndate: 2018-12-31\n---\nBody\n').date, '2018-12-31');
  assert.equal(parseNoteMeta('notes/a.md', '---\ndate: 2999-01-01\n---\nBody\n').date, today);
  assert.equal(parseNoteMeta('notes/a.md', '---\ndate: not-a-day\n---\nBody\n').date, null);

  const scope = parseNoteMeta('proj/a.md', [
    '---',
    'title: From matter',
    'tags: [alpha, beta]',
    'aliases:',
    '  - one',
    'search_aliases: two',
    'gilt_fuer:',
    '  - Timon',
    '  - Quokka',
    'projekt: Extra',
    'project: Other',
    'typ: decision',
    'beleg: a source',
    '---',
    '# Ignored heading',
    '## Second',
    'Body text',
    '',
  ].join('\n'));
  assert.equal(scope.title, 'From matter');
  assert.deepEqual(scope.tags, ['alpha', 'beta', 'one', 'two']);
  assert.deepEqual(scope.headings, ['Ignored heading', 'Second']);
  assert.equal(scope.body, '# Ignored heading\n## Second\nBody text\n');
  assert.deepEqual(scope.appliesTo, ['Timon', 'Quokka', 'Extra', 'Other']);
  assert.equal(scope.noteType, 'decision');
  assert.equal(scope.hasEvidence, true);
  assert.equal(parseNoteMeta('proj/a.md', '---\ntype: lesson\n---\nBody\n').noteType, 'lesson');
  assert.equal(parseNoteMeta('proj/a.md', '---\nmemory_type: fact\n---\nBody\n').noteType, 'fact');
  assert.equal(parseNoteMeta('proj/a.md', '---\nkind: pitfall\n---\nBody\n').noteType, 'pitfall');
  assert.equal(parseNoteMeta('proj/a.md', '---\ngilt_fuer: Solo\n---\nBody\n').appliesTo[0], 'Solo');
  assert.equal(parseNoteMeta('proj/a.md', '# Only heading\nBody\n').title, 'Only heading');
  assert.equal(parseNoteMeta('dir/file-name.md', 'No heading\n').title, 'file-name');
  assert.equal(parseNoteMeta('dir/file-name.md', '---\nbeleg:\n---\nBody\n').hasEvidence, false);

  const commented = parseNoteMeta('notes/a.md', '<!-- generated -->\n\n---\ntitle: After comment\nstatus: verified\n---\nBody\n');
  assert.equal(commented.title, 'After comment');
  assert.equal(commented.claimedTier, 'verified');

  const bom = parseNoteMeta('notes/a.md', '\uFEFF---\ntitle: Bombed\n---\nBody\n');
  assert.equal(bom.title, 'Bombed');
  assert.equal(bom.body, 'Body\n');
});

test('parseNoteMeta survives broken front matter', () => {
  const broken = [
    '---\n: [\n---\n# Recovered\nStill here\n',
    '---\n[unterminated\n---\nBody\n',
    '---\ntitle: Hi\n',
    `---\n${'x'.repeat(1_000_000)}`,
    '<!-- never closed',
    '',
  ];
  for (const raw of broken) {
    let meta;
    assert.doesNotThrow(() => { meta = parseNoteMeta('dir/fallback.md', raw); });
    assert.equal(meta!.claimedTier, null);
    assert.equal(typeof meta!.body, 'string');
    assert.equal(typeof meta!.title, 'string');
  }
  const recovered = parseNoteMeta('dir/fallback.md', '---\n: [\n---\n# Recovered\nStill here\n');
  assert.equal(recovered.title, 'Recovered');
  const huge = parseNoteMeta('dir/fallback.md', `---\n${'y'.repeat(1_000_000)}`);
  assert.equal(huge.title, 'fallback');
  assert.equal(huge.body.length > 100_000, true);
});

test('extractNoteLinks reads every link form and skips code, front matter and non-notes', () => {
  const raw = [
    '---',
    'title: Hide',
    'see: "[[Front]]"',
    '---',
    '[[Datei]]',
    '[[Pfad/Datei]]',
    '[[Datei|Alias]]',
    '[[Datei#\u00dcberschrift]]',
    '[[Datei#^block]]',
    '[[Datei#Head|Alias]]',
    '![[Embed]]',
    '![[picture.png]]',
    '[[file.pdf]]',
    '[Text](pfad/zu/notiz.md)',
    '[Text](pfad/zu/notiz.md#Teil)',
    '[Text](./neben.md)',
    '[Text](../anders/hin.md)',
    '[Text](<spaced name.md>)',
    '[skip](picture.png)',
    '[web](https://example.com/a.md)',
    'See `[[Inline]]` and [[After]]',
    '```',
    '[[Fenced]]',
    '```',
    '[[Tail]]',
  ].join('\n');
  assert.deepEqual(extractNoteLinks(raw), [
    'Datei',
    'Pfad/Datei',
    'Embed',
    'pfad/zu/notiz.md',
    './neben.md',
    '../anders/hin.md',
    'spaced name.md',
    'After',
    'Tail',
  ]);
});

test('resolveNoteLinks takes an exact path, then one file name, and counts the rest', () => {
  const notes = [
    'notes/a.md',
    'notes/Datei.md',
    'Pfad/Datei.md',
    'Embed.md',
    'pfad/zu/notiz.md',
    'notes/neben.md',
    'anders/hin.md',
    'spaced name.md',
    'After.md',
    'Tail.md',
    'Dir/Note.md',
  ];
  const raw = [
    '[[Datei]]',
    '[[Pfad/Datei]]',
    '[[Datei|Alias]]',
    '![[Embed]]',
    '[Text](pfad/zu/notiz.md)',
    '[Text](./neben.md)',
    '[Text](../anders/hin.md)',
    '[Text](<spaced name.md>)',
    '[[After]]',
    '[[Tail]]',
    '[[a]]',
    '[[note]]',
  ].join('\n');
  const got = resolveNoteLinks('notes/a.md', extractNoteLinks(raw), notes);
  assert.deepEqual(got.to, [
    'notes/Datei.md',
    'Pfad/Datei.md',
    'Embed.md',
    'pfad/zu/notiz.md',
    'notes/neben.md',
    'anders/hin.md',
    'spaced name.md',
    'After.md',
    'Tail.md',
    'Dir/Note.md',
  ]);
  assert.equal(got.unresolved, 0);

  const relativeWins = resolveNoteLinks('a/x.md', ['Dup'], ['a/Dup.md', 'b/Dup.md', 'a/x.md']);
  assert.deepEqual(relativeWins.to, ['a/Dup.md']);
  assert.equal(relativeWins.unresolved, 0);

  const ambiguous = resolveNoteLinks('c.md', ['Dup', 'Missing', 'Dup'], ['a/Dup.md', 'b/Dup.md', 'c.md']);
  assert.deepEqual(ambiguous.to, []);
  assert.equal(ambiguous.unresolved, 2);

  const self = resolveNoteLinks('a.md', ['a'], ['a.md']);
  assert.deepEqual(self.to, []);
  assert.equal(self.unresolved, 0);

  const escaped = resolveNoteLinks('a.md', ['../../Secret'], ['Secret.md']);
  assert.deepEqual(escaped.to, []);
  assert.equal(escaped.unresolved, 1);

  const byName = resolveNoteLinks('root.md', ['missing/Note'], ['Dir/Note.md', 'root.md']);
  assert.deepEqual(byName.to, ['Dir/Note.md']);
  assert.equal(byName.unresolved, 0);
});

test('parseNoteMeta marks a status: checkpoint note as a snapshot, and nothing else', () => {
  assert.equal(parseNoteMeta('a.md', '---\nstatus: "checkpoint"\n---\nbody\n').checkpoint, true);
  assert.equal(parseNoteMeta('a.md', '---\nstatus: Checkpoint \n---\nbody\n').checkpoint, true);
  assert.equal(parseNoteMeta('a.md', '---\nstatus: verified\n---\nbody\n').checkpoint, false);
  assert.equal(parseNoteMeta('a.md', '---\ntype: checkpoint\n---\nbody\n').checkpoint, false);
  assert.equal(parseNoteMeta('a.md', 'status: checkpoint\n').checkpoint, false);
});

test('lightStem cuts one inflection ending and leaves identifiers alone', () => {
  assert.equal(lightStem('deutschen'), 'deutsch');
  assert.equal(lightStem('bestellungen'), 'bestellung');
  assert.equal(lightStem('err4821'), null);
  assert.equal(lightStem('haus'), null);
});

test('planRelaxed needs three content words and ignores rarity in a tiny corpus', () => {
  const never = (): number => { throw new Error('no frequency needed'); };
  assert.equal(planRelaxed([['alpha'], ['beta']], 500, 1000, never), null);
  assert.equal(planRelaxed([['alpha'], ['the'], ['beta']], 500, 1000, never), null);
  // Fewer than RARITY_MIN_DOCS notes: every content word stays informative, even a frequent one.
  const tiny = planRelaxed([['alpha'], ['beta'], ['gamma']], 10, 1000, () => 9);
  assert.deepEqual(tiny?.informative, [0, 1, 2]);
  // In a larger corpus a word found in most notes is dropped from what a candidate must hold.
  const big = planRelaxed([['alpha'], ['beta'], ['gamma']], 500, 1000, (words) => (words[0] === 'beta' ? 400 : 5));
  assert.deepEqual(big?.informative, [0, 2]);
});
