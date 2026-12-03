/**
 * Duplicate candidates become proposals. A throw-away vault and a throw-away
 * home: nothing here reads a real vault.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';
import type { DuplicateCandidate } from './vault-dupes.js';

import '../tests/helpers/all-backends.js';
const HOME = mkdtempSync(join(tmpdir(), 'timon-dupe-proposals-home-'));
process.env.TIMON_HOME = HOME;
removeHomeOnExit(HOME);
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { findVaultDuplicates } = await import('./vault-dupes.js');
const { parseNoteMeta } = await import('./vault-note-meta.js');
const { VaultError, approveVaultProposal, rejectVaultProposal } = await import('./vault.js');
const { proposeForCandidate, setFrontMatterLine } = await import('./vault-dupe-proposals.js');

function rootDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'timon-dupe-proposals-')));
}

function writeNote(root: string, rel: string, text: string): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

function token(i: number): string {
  let n = i;
  let s = '';
  do {
    s = String.fromCharCode(97 + (n % 26)) + s;
    n = Math.floor(n / 26);
  } while (n > 0);
  return `w${s}`;
}

function sequence(start: number, count: number): string {
  const words: string[] = [];
  for (let i = 0; i < count; i += 1) words.push(token(start + i));
  return words.join(' ');
}

function matter(title: string, body: string): string {
  return `---\ntitle: ${title}\n---\n${body}\n`;
}

function sha256(abs: string): string {
  return createHash('sha256').update(readFileSync(abs)).digest('hex');
}

/** Vault-relative hashes, so a proposal can be shown to write nothing. */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const child = rel ? join(rel, name) : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs, child);
      else if (st.isFile()) out.push(`${child}\t${sha256(abs)}`);
    }
  };
  walk(root, '');
  out.sort();
  return out;
}

function bodyOf(text: string): string {
  return parseNoteMeta('note.md', text).body;
}

test('front matter keeps every other byte, including CRLF, and is added when missing', () => {
  const raw = '---\r\ntitle: Hello\r\ntags: [one]\r\n---\r\n# T\r\nBody\r\n';
  const added = setFrontMatterLine(raw, 'gilt', 'nein');
  assert.equal(added, '---\r\ntitle: Hello\r\ntags: [one]\r\ngilt: nein\r\n---\r\n# T\r\nBody\r\n');
  const replaced = setFrontMatterLine(added, 'gilt', 'ja');
  assert.equal(replaced, '---\r\ntitle: Hello\r\ntags: [one]\r\ngilt: ja\r\n---\r\n# T\r\nBody\r\n');
  const plain = '# T\r\nBody\r\n';
  assert.equal(
    setFrontMatterLine(plain, 'pruefen_mit', '"[[b.md]]"'),
    '---\r\npruefen_mit: "[[b.md]]"\r\n---\r\n# T\r\nBody\r\n',
  );
  const commented = '<!-- keep -->\r\n\r\n---\r\ntitle: T\r\n---\r\nBody\r\n';
  const withComment = setFrontMatterLine(commented, 'konflikt_mit', '"[[a.md]]"');
  assert.equal(withComment.startsWith('<!-- keep -->\r\n\r\n---\r\ntitle: T\r\nkonflikt_mit: "[[a.md]]"\r\n---\r\n'), true);
  assert.equal(withComment.endsWith('Body\r\n'), true);
  assert.equal(parseNoteMeta('n.md', withComment).superseded, false);
});

test('an exact pair proposes retiring the greater path and approval writes that file only', () => {
  const root = rootDir();
  const text = '# Same\nHello vault.\n';
  writeNote(root, 'plain/a.md', text);
  writeNote(root, 'plain/b.md', text);
  const before = snapshot(root);
  const pair = findVaultDuplicates(root).candidates[0];
  assert.ok(pair && pair.kind === 'exact');
  const proposal = proposeForCandidate(root, pair, 'dupe-pass');
  assert.ok(proposal);
  assert.equal(snapshot(root).join('\n'), before.join('\n'));
  assert.equal(proposal.kind, 'DUPLICATE');
  assert.equal(proposal.path, 'plain/b.md');
  assert.equal(proposal.pairKey, 'plain/a.md\nplain/b.md');
  assert.equal(proposal.rationale, 'DUPLICATE plain/a.md and plain/b.md (exact)');
  assert.match(proposal.content, /^---\ngilt: nein\nersetzt_durch: "\[\[plain\/a\.md\]\]"\n---\n/);
  assert.equal(bodyOf(proposal.content), text);
  assert.equal(proposal.content.endsWith(text), true);
  const done = approveVaultProposal(root, proposal.id, 'person-1');
  assert.equal(done.status, 'approved');
  assert.equal(readFileSync(join(root, 'plain', 'b.md'), 'utf8'), proposal.content);
  assert.equal(readFileSync(join(root, 'plain', 'a.md'), 'utf8'), text);
  const after = snapshot(root);
  assert.equal(after.filter((row, i) => row !== before[i]).length, 1);
});

test('the note with no incoming link retires when the other note has one', () => {
  const root = rootDir();
  const text = '# Same\nHello vault.\n';
  writeNote(root, 'links/a.md', text);
  writeNote(root, 'links/b.md', text);
  writeNote(root, 'links/c.md', 'See [[b]] for the copy.\n');
  const pair = findVaultDuplicates(root).candidates.find((item) => item.kind === 'exact');
  assert.ok(pair);
  const proposal = proposeForCandidate(root, pair, null);
  assert.ok(proposal);
  assert.equal(proposal.path, 'links/a.md');
  assert.match(proposal.content, /ersetzt_durch: "\[\[links\/b\.md\]\]"/);
  assert.equal(proposal.content.endsWith(text), true);
});

test('a source the remaining note lacks blocks approval and writes nothing', () => {
  const root = rootDir();
  const kept = '# Copy\nBody.\n';
  const retired = '# Copy\nBody.\n\n## Quelle\n- [[Evidence/alpha]]\n';
  writeNote(root, 'proof/a.md', kept);
  writeNote(root, 'proof/b.md', retired);
  const before = snapshot(root);
  const hash = (rel: string) => sha256(join(root, ...rel.split('/')));
  // The finder would not call these duplicates. The approval rule still
  // applies when a proposal says they are: the extra source must survive.
  const pair: DuplicateCandidate = {
    a: 'proof/a.md',
    b: 'proof/b.md',
    kind: 'exact',
    jaccard: null,
    containment: null,
    contained: null,
    reasons: [],
    hashA: hash('proof/a.md'),
    hashB: hash('proof/b.md'),
  };
  const proposal = proposeForCandidate(root, pair, null);
  assert.ok(proposal);
  assert.equal(proposal.kind, 'DUPLICATE');
  assert.equal(proposal.path, 'proof/b.md');
  assert.throws(
    () => approveVaultProposal(root, proposal.id, 'person-1'),
    (err: unknown) => err instanceof VaultError && err.code === 'evidence_lost',
  );
  assert.deepEqual(snapshot(root), before);
});

test('a source edited after the proposal makes approval stale', () => {
  const root = rootDir();
  const text = '# Same\nHello vault.\n';
  writeNote(root, 'drift/a.md', text);
  writeNote(root, 'drift/b.md', text);
  const pair = findVaultDuplicates(root).candidates[0];
  assert.ok(pair);
  const proposal = proposeForCandidate(root, pair, null);
  assert.ok(proposal);
  const keptAbs = join(root, 'drift', 'a.md');
  const beforeKept = readFileSync(keptAbs);
  writeFileSync(keptAbs, `${text}edited\n`);
  assert.throws(
    () => approveVaultProposal(root, proposal.id, 'person-1'),
    (err: unknown) => err instanceof VaultError && err.code === 'proposal_stale',
  );
  assert.equal(readFileSync(join(root, 'drift', 'b.md'), 'utf8'), text);
  writeFileSync(keptAbs, beforeKept);
});

test('a near pair only adds a review link on the smaller note', () => {
  const root = rootDir();
  const shared = sequence(0, 100);
  writeNote(root, 'near/a.md', matter('Same title', `${shared} ${sequence(1_000, 4)}`));
  writeNote(root, 'near/b.md', matter('Same title', `${shared} ${sequence(2_000, 4)}`));
  const before = snapshot(root);
  const pair = findVaultDuplicates(root).candidates[0];
  assert.ok(pair && pair.kind === 'near');
  assert.equal(pair.reasons.includes('differs-negation'), false);
  const proposal = proposeForCandidate(root, pair, null);
  assert.ok(proposal);
  assert.deepEqual(snapshot(root), before);
  assert.equal(proposal.kind, 'REVIEW');
  assert.equal(proposal.path, 'near/a.md');
  assert.match(proposal.rationale, /^REVIEW near\/a\.md and near\/b\.md \(Jaccard \d/);
  assert.match(proposal.content, /pruefen_mit: "\[\[near\/b\.md\]\]"/);
  assert.equal(proposal.content.includes('gilt:'), false);
  assert.equal(proposal.content.includes('ersetzt_durch:'), false);
  assert.equal(proposal.content.includes('konflikt_mit:'), false);
  const original = readFileSync(join(root, 'near', 'a.md'), 'utf8');
  assert.equal(bodyOf(proposal.content), bodyOf(original));
  approveVaultProposal(root, proposal.id, 'person-1');
  assert.equal(readFileSync(join(root, 'near', 'b.md'), 'utf8'), matter('Same title', `${shared} ${sequence(2_000, 4)}`));
  assert.equal(readFileSync(join(root, 'near', 'a.md'), 'utf8').includes('gilt:'), false);
});

test('a negation marks a conflict and neither note is set aside', () => {
  const root = rootDir();
  const before = sequence(0, 40);
  const after = sequence(100, 40);
  const left = matter('Rule', `${before} ist erlaubt ${after}`);
  const right = matter('Rule', `${before} ist nicht erlaubt ${after}`);
  writeNote(root, 'neg/a.md', left);
  writeNote(root, 'neg/b.md', right);
  const pair = findVaultDuplicates(root).candidates[0];
  assert.ok(pair && pair.reasons.includes('differs-negation'));
  const proposal = proposeForCandidate(root, pair, null);
  assert.ok(proposal);
  assert.equal(proposal.kind, 'CONFLICT');
  assert.equal(proposal.path, 'neg/a.md');
  assert.match(proposal.content, /konflikt_mit: "\[\[neg\/b\.md\]\]"/);
  assert.equal(proposal.content.includes('gilt:'), false);
  approveVaultProposal(root, proposal.id, 'person-1');
  const writtenLeft = readFileSync(join(root, 'neg', 'a.md'), 'utf8');
  const writtenRight = readFileSync(join(root, 'neg', 'b.md'), 'utf8');
  assert.equal(writtenLeft.includes('gilt:'), false);
  assert.equal(writtenRight.includes('gilt:'), false);
  assert.equal(writtenRight, right);
  assert.match(writtenLeft, /konflikt_mit: "\[\[neg\/b\.md\]\]"/);
});

test('a contained note is only flagged for review', () => {
  const root = rootDir();
  const part = sequence(0, 40);
  writeNote(root, 'box/full.md', matter('Full', `${part} ${sequence(40, 80)}`));
  writeNote(root, 'box/part.md', matter('Part', part));
  const pair = findVaultDuplicates(root).candidates[0];
  assert.ok(pair && pair.kind === 'contained' && pair.contained === 'box/part.md');
  const proposal = proposeForCandidate(root, pair, null);
  assert.ok(proposal);
  assert.equal(proposal.kind, 'REVIEW');
  assert.equal(proposal.path, 'box/part.md');
  assert.match(proposal.content, /pruefen_mit: "\[\[box\/full\.md\]\]"/);
  assert.equal(proposal.content.includes('gilt:'), false);
});

test('the same pair is proposed once, and a refusal sticks until a source changes', () => {
  const root = rootDir();
  const text = '# Same\nHello vault.\n';
  writeNote(root, 'once/a.md', text);
  writeNote(root, 'once/b.md', text);
  const pair = findVaultDuplicates(root).candidates[0];
  assert.ok(pair);
  const first = proposeForCandidate(root, pair, null);
  assert.ok(first);
  assert.equal(proposeForCandidate(root, pair, null), null);
  rejectVaultProposal(first.id, 'person-1');
  assert.equal(proposeForCandidate(root, pair, null), null);
  writeNote(root, 'once/b.md', `---\ntitle: Still\n---\n${text}`);
  const again = findVaultDuplicates(root).candidates[0];
  assert.ok(again && again.kind === 'normalized');
  const second = proposeForCandidate(root, again, null);
  assert.ok(second);
  assert.notEqual(second.id, first.id);
  assert.equal(second.kind, 'DUPLICATE');
  assert.equal(second.status, 'pending');
});
