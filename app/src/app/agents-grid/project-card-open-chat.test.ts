/**
 * The Projects tab: a click on a project's logo or name opens the General's last chat for that
 * project. Both are real buttons (keyboard, a name for screen readers); the orchestrator's own
 * chat and the other buttons stay.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const card = readFileSync(join(process.cwd(), 'src', 'app', 'agents-grid', 'project-card.tsx'), 'utf8');

test('the logo and the name are buttons that open the project\'s chat', () => {
  assert.match(card, /const openChat = \(\) => openProjectChat\(project\.slug, boardStorage\(\)\)/);
  const buttons = card.match(/<button\s+type="button"\s+onClick=\{openChat\}/g) ?? [];
  assert.equal(buttons.length, 2, 'logo and name');
  // The logo carries a text name, not only a picture.
  assert.match(card, /onClick=\{openChat\}\s+title=\{openLabel\}\s+aria-label=\{openLabel\}/);
  assert.match(card, /t\('agentsGrid\.openProjectChat'/);
});

test('the orchestrator keeps its own link, and edit, hide, Docker and Git stay', () => {
  assert.match(card, /href=\{chatHref\(main\.name\)\}/);
  assert.match(card, /agentsGrid\.hideProject/);
  assert.match(card, /DockerIcon/);
  assert.match(card, /GithubIcon/);
  assert.match(card, /ProjectEditDialog/);
});
