/**
 * Learned skills section helpers: status labels, button visibility and the
 * approve body that must carry the digest the server gave.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  approveLearnedSkillBody,
  learnedSkillActions,
  learnedSkillSourceLabels,
  learnedSkillStatus,
  learnedSkillStatusKey,
  parseLearnedSkills,
  saveLearnedSkillBody,
  type LearnedSkill,
} from './learned-skills-view';

function skill(over: Partial<LearnedSkill> = {}): LearnedSkill {
  return {
    id: 'learned-abc',
    title: 'Learned draft',
    task_type: 'code',
    project: 'demo',
    family: 'fix',
    sources: [
      { root_id: 'aaaaaaaa-1111', review_id: 'r1', sha: 'a'.repeat(40) },
      { root_id: 'bbbbbbbb-2222', review_id: 'r2', sha: 'b'.repeat(40) },
    ],
    runs: 2,
    content: 'guidance text',
    digest: 'c'.repeat(64),
    approved: false,
    approved_by: null,
    approved_at: null,
    created_at: 1,
    updated_at: 1,
    ...over,
  };
}

test('status is draft, approved, or approval invalid when the approved text was edited', () => {
  assert.equal(learnedSkillStatus({ approved: false }), 'draft');
  assert.equal(learnedSkillStatus({ approved: true }), 'approved');
  assert.equal(
    learnedSkillStatus({ approved: true }, 'edited on screen', 'guidance text'),
    'approval_invalid',
  );
  assert.equal(
    learnedSkillStatus({ approved: true }, 'guidance text', 'guidance text'),
    'approved',
  );
  assert.equal(
    learnedSkillStatus({ approved: false }, 'edited', 'guidance text'),
    'draft',
  );
});

test('a lapsed approval reads as expired, not as a draft, and offers Approve but not Revoke', () => {
  const lapsed = skill({ approved: false, status: 'expired', approved_at: 1, expires_at: 2 });
  assert.equal(learnedSkillStatus(lapsed), 'expired');
  assert.equal(learnedSkillStatus(lapsed, 'edited', 'guidance text'), 'expired');
  assert.equal(learnedSkillStatusKey('expired'), 'cockpit.lessons.skillStatusExpired');
  assert.deepEqual(learnedSkillActions(lapsed), { save: true, approve: true, revoke: false });
  assert.equal(parseLearnedSkills({ skills: [lapsed] })?.length, 1);
});

test('status label keys cover the three statuses', () => {
  assert.equal(learnedSkillStatusKey('draft'), 'cockpit.lessons.skillStatusDraft');
  assert.equal(learnedSkillStatusKey('approved'), 'cockpit.lessons.skillStatusApproved');
  assert.equal(learnedSkillStatusKey('approval_invalid'), 'cockpit.lessons.skillStatusInvalid');
});

test('Revoke shows only while the skill is approved; Save and Approve always show', () => {
  assert.deepEqual(learnedSkillActions({ approved: false }), {
    save: true,
    approve: true,
    revoke: false,
  });
  assert.deepEqual(learnedSkillActions({ approved: true }), {
    save: true,
    approve: true,
    revoke: true,
  });
});

test('approve body carries the digest received from the server, never a client hash', () => {
  const received = skill({ digest: 'd'.repeat(64) });
  assert.deepEqual(approveLearnedSkillBody(received), { digest: 'd'.repeat(64) });
  assert.deepEqual(saveLearnedSkillBody('rewritten'), { content: 'rewritten' });
});

test('source labels are short root ids; the list parser accepts a skills payload', () => {
  assert.deepEqual(learnedSkillSourceLabels(skill().sources), ['aaaaaaaa', 'bbbbbbbb']);
  assert.deepEqual(parseLearnedSkills({ skills: [skill()] }), [skill()]);
  assert.equal(parseLearnedSkills({ skills: [{ id: 1 }] }), null);
  assert.equal(parseLearnedSkills(null), null);
});
