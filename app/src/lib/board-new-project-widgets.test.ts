/**
 * The cockpit's widgets on a board waiting for a project that does not exist yet ("New project"):
 * none reads the missing project as "everything", what waits on the person stays in sight, and
 * nothing asks the server for a placeholder project.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { boardFilter, boardFilterSlug } from './board-project';
import { pendingApprovalRows } from './pending-approvals';
import { pendingRuleProposalRows } from './pending-rule-proposals';

const src = (...parts: string[]) => readFileSync(join(process.cwd(), 'src', ...parts), 'utf8');

test('a permission card and a rule proposal that wait on the person are never hidden on that board', () => {
  const slug = boardFilterSlug(boardFilter(null, { kind: 'new' }));
  assert.equal(slug, null);
  const byAgent = new Map<string, string | null>([['shop.coder', 'shop'], ['nova', null]]);
  const rows = pendingApprovalRows(
    [{ id: 'm1', agent_name: 'shop.coder', pending_action_id: 'c1', pending_action_at: 10 }, { id: 'm2', agent_name: 'nova', pending_action_id: 'c2', pending_action_at: 20 }],
    [],
    byAgent,
    slug,
  );
  assert.deepEqual(rows.map((r) => r.missionId), ['m1', 'm2']);
  const rule = { id: 1, scope: 'project', ts: '2026-12-16T10:00:00Z', text: 'x', kind: 'rule', slug: 'shop', agent: null, role: null, stale: false };
  assert.equal(pendingRuleProposalRows([rule], byAgent, slug).length, 1);
});

test('no widget reads the board project through the old null-means-all hook', () => {
  for (const file of [
    ['plugins-client', 'kanban', 'blockers-widget.tsx'],
    ['plugins-client', 'kanban', 'worker-jobs-panel.tsx'],
    ['plugins-client', 'missions', 'needs-you-widget.tsx'],
    ['plugins-client', 'missions', 'pending-approvals-widget.tsx'],
    ['plugins-client', 'working-agents', 'working-agents-widget.tsx'],
  ]) {
    assert.doesNotMatch(src(...file), /useBoardProject/, file.join('/'));
  }
  assert.doesNotMatch(src('lib', 'board-project.ts'), /export function useBoardProject/);
});

test('blocked tasks of other projects are not listed on a board waiting for a project, the open questions are', () => {
  assert.match(src('plugins-client', 'kanban', 'blockers-widget.tsx'), /fresh \? \[\] : readBlockerRows\(/);
  const needs = src('plugins-client', 'missions', 'needs-you-widget.tsx');
  assert.match(needs, /blocked: fresh \? \[\] : readBlockerRows\(/);
  assert.match(needs, /permissions: pendingApprovalRows\(permissions\.missions, permissions\.cards, agentProjects, slug\)/);
  assert.match(needs, /rules: pendingRuleProposalRows\(rules, agentProjects, slug\)/);
  // The approvals card applies no project at all there.
  assert.match(src('plugins-client', 'missions', 'pending-approvals-widget.tsx'), /boardFilterSlug\(boardFilter\(/);
});

test('the Jobs, Tasks and agent strips show the General\'s own work only, and no preview or pull request', () => {
  const jobs = src('plugins-client', 'kanban', 'worker-jobs-panel.tsx');
  assert.match(jobs, /workerJobCards\(missions, agentProjects, slug, fresh\)/);
  assert.match(jobs, /fresh \? Promise\.resolve\(\[\]\) : loadPullsForJobs\(slug\)/);
  assert.match(jobs, /\(fresh \? \[\] : slug && slug !== ALL_FILTER/);
  assert.match(src('app', 'agents', 'queue-rail.tsx'), /filterQueueForNewProject\(running, queued, agentProjects\)/);
  assert.match(src('plugins-client', 'working-agents', 'working-agents-widget.tsx'), /board\.kind === 'new',\r?\n\s*\);/);
});

test('the plan, the TO DO notebook and the git stack ask the server for nothing on that board', () => {
  const plan = src('plugins-client', 'kanban', 'plan-next-widget.tsx');
  assert.match(plan, /const fresh = board\.kind === 'new'/);
  assert.ok(plan.indexOf('if (fresh) { setLoad({ kind: \'empty\' }); return; }') < plan.indexOf('/api/ui/plans'));
  // The TO DO tile loads nothing without a slug, and says it waits instead of "choose a project".
  assert.match(src('plugins-client', 'kanban', 'project-todo-project-widget.tsx'), /waitsForNewProject=\{board\.kind === 'new' && !chatSlug\}/);
  const stack = src('plugins-client', 'kanban', 'git-stack-project.tsx');
  assert.match(stack, /const decided = !!context \|\| !!board \|\| boardAll \|\| boardNew/);
  assert.match(stack, /const needsWork = inChat && !context && !board && !boardAll && !boardNew/);
  const landing = src('plugins-client', 'kanban', 'landing-widget.tsx');
  assert.ok(landing.indexOf('if (fresh) {') < landing.indexOf('await listLandings(project)'));
});

test('the picker names "New project" and ticks no other project', () => {
  const picker = src('components', 'cockpit', 'board-project-picker.tsx');
  assert.match(picker, /fresh \? t\('cockpit\.board\.newProject'\) : t\('cockpit\.board\.allProjects'\)/);
  assert.match(picker, /value=\{focus \?\? \(fresh \? NEW_ENTRY : ''\)\}/);
  assert.match(picker, /const NEW_ENTRY = '~new'/);
  // Choosing "All projects" or a project writes the focus, which ends the state.
  assert.match(picker, /const pick = \(slug: string \| null\) => \{\s*if \(slug\) \{\s*openProjectChat\(slug, boardStorage\(\)\);\s*return;\s*\}\s*writeBoardFocus\(boardStorage\(\), slug\);/);
  // A project pick goes through `openProjectChat`, which writes the focus first.
  assert.match(src('lib', 'fresh-general-chat.ts'), /export function openProjectChat[\s\S]*?writeBoardFocus\(storage, slug\);/);
});

test('"New project" keeps its blank chat across a reload only while no chat was begun in it', async () => {
  const {
    newProjectChatIsBlank, readBoardNewProjectBase, writeBoardNewProject, writeBoardNewProjectBase, writeBoardFocus,
  } = await import('./board-project');
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  writeBoardNewProject(storage);
  assert.equal(readBoardNewProjectBase(storage), null);
  writeBoardNewProjectBase(storage, 'old-chat');
  const base = readBoardNewProjectBase(storage);
  assert.deepEqual(base, { id: 'old-chat' });
  // Reload without a message: the General's current chat is still the old one -> blank.
  assert.equal(newProjectChatIsBlank(base, 'old-chat'), true);
  // A message was sent: the new chat is the current one -> shown, not a blank card.
  assert.equal(newProjectChatIsBlank(base, 'new-chat'), false);
  // No chat before, none begun: blank; one begun: shown.
  writeBoardNewProjectBase(storage, null);
  assert.equal(newProjectChatIsBlank(readBoardNewProjectBase(storage), null), true);
  assert.equal(newProjectChatIsBlank(readBoardNewProjectBase(storage), 'new-chat'), false);
  // Nothing recorded yet counts as untouched; a failed lookup keeps the usual behaviour.
  assert.equal(newProjectChatIsBlank(null, 'whatever'), true);
  assert.equal(newProjectChatIsBlank(base, undefined), false);
  // Any pick ends the state and forgets the record.
  writeBoardFocus(storage, 'alpha');
  assert.equal(readBoardNewProjectBase(storage), null);
});
