/**
 * The project a conversation is opened for, told to the agent once, in its first turn.
 *
 * The cockpit's chat opens blank for a project (one just created on the Projects page, or an older
 * one with no chat yet). Nothing else in a blank chat names it, so the General, asked "build me a calculator",
 * would create a second project. The spawn carries the slug; the daemon checks it names a
 * project that exists (an unknown one is ignored, never created) and adds one instruction
 * block after what the person wrote. The block is an instruction part: the thread shows the
 * person's words and keeps the block folded under its label.
 *
 * This is not the mission's `memory_project`: that field decides whose memory rules, captures
 * and proposals the whole mission works on, and a conversation that only starts in a project
 * must not change them.
 */
import { listProjects } from './projects.js';
import { composePrompt, type PromptPart, type PromptPresentation } from './prompt-presentation.js';

const SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** The slug when `raw` names an existing project; null otherwise (absent, malformed or unknown). */
export function knownSpawnProject(raw: unknown, exists: (slug: string) => boolean = (s) => listProjects().includes(s)): string | null {
  if (typeof raw !== 'string' || !SLUG_RE.test(raw)) return null;
  return exists(raw) ? raw : null;
}

export function projectContextPart(slug: string): PromptPart {
  return {
    kind: 'instruction',
    label: 'projectContext',
    text: [
      ``,
      ``,
      `<project_context project="${slug}">`,
      `The person opened this conversation for the existing project "${slug}" (it already exists: do not create it again).`,
      `Work on that project: do not create another project for this request.`,
      `</project_context>`,
    ].join('\n'),
  };
}

/** `turn` followed by the project block. */
export function withProjectContext(
  turn: { text: string; presentation?: PromptPresentation },
  slug: string,
): { text: string; presentation: PromptPresentation } {
  const base: PromptPart[] = turn.presentation?.parts ?? [{ kind: 'text', text: turn.text }];
  const composed = composePrompt([...base, projectContextPart(slug)], turn.presentation?.segments);
  const attachments = turn.presentation?.attachments;
  return {
    text: composed.text,
    presentation: attachments ? { ...composed.presentation, attachments } : composed.presentation,
  };
}
