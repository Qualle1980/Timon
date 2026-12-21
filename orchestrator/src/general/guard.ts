/**
 * P13 S3a — what a General mission's token may write (design 2.1, positive list).
 *
 * The General plans; it never starts work itself, in every mode and before or after an approval.
 * Its token reaches reads, its own evidence and plan routes, and the person's question form.
 * Closed by default: a write route added to the daemon later stays refused to it until it is
 * listed here. Exact, case-sensitive spellings: a spelling the list does not know is refused.
 * Pure logic; the request side lives in `general-guard.ts`.
 */

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Each line says which General tool calls it (`bin/mcp-tools-general.mjs`). */
const GENERAL_WRITE_ROUTES: readonly { method: string; path: RegExp }[] = [
  // general_memory_check, general_inventory_check, general_upstream_search/_check/_record, general_license_record.
  { method: 'POST', path: /^\/api\/general\/evidence\/[a-z][a-z-]*$/ },
  // general_plan_submit.
  { method: 'POST', path: /^\/api\/general\/plans\/submit$/ },
  // `question`, and the harness's own Allow/Deny cards; a typed form is refused (`generalFormRefusal`).
  { method: 'POST', path: /^\/api\/permissions\/request$/ },
  // vault_propose: a proposal for one note of the person's vault; nothing is written until a
  // person approves it (`approveVaultProposal`, signed in with memory:write).
  { method: 'POST', path: /^\/api\/vault\/proposals$/ },
  // vault_remember: one new inbox note written at once (no approval card).
  { method: 'POST', path: /^\/api\/vault\/remember$/ },
  // task_integrate: the General integrates a reviewed task branch into its base; the daemon
  // proves the review and does the git work (`general-integrate.ts`). Only the General may.
  { method: 'POST', path: /^\/api\/tasks\/[A-Za-z0-9_-]+\/integrate$/ },
  // review_decide: the General settles a review (accept with a reason, or send back with
  // instructions); the daemon records it and moves the chain (`verification-loop.ts`).
  { method: 'POST', path: /^\/api\/tasks\/[A-Za-z0-9_-]+\/review-decision$/ },
  // permission_decide: the General answers, once, a permission request of a worker it leads;
  // the daemon refuses a person-only action and any request not routed to it (`decideAsGeneral`).
  { method: 'POST', path: /^\/api\/general\/permissions\/[A-Za-z0-9-]+\/decide$/ },
  // path_delete: the General asks to delete folders or files; the daemon checks them and opens a
  // card only a person answers, then moves them to the trash (`general-path-delete.ts`).
  { method: 'POST', path: /^\/api\/general\/path-delete$/ },
  { method: 'POST', path: /^\/api\/general\/project-delete$/ },
  // project_link_chat: puts the General's own conversation (from its token) in an existing project
  // or takes it out; it starts no work and creates nothing.
  { method: 'POST', path: /^\/api\/general\/project-link$/ },
  // speech_files: the narrator voice writes WAV files into a project; the route checks the folder.
  { method: 'POST', path: /^\/api\/gemini-live\/speech-files$/ },
  // studio_job: check, submit, status, list and resume of the video studio; the route takes only a job name or a path in the studio folder.
  { method: 'POST', path: /^\/api\/video-factory\/studio-jobs$/ },
  // mail_draft_reply: the text of a draft answer; the mailbox, recipient and subject come from the original message, and only a person can send it.
  { method: 'POST', path: /^\/api\/mail\/draft$/ },
  // calendar_create / calendar_update / calendar_delete / gdoc_edit: the person's own calendar and documents (`plugins-bundled/google`). The route refuses everyone but the General, sends no invitation, and keeps a copy before a change.
  { method: 'POST', path: /^\/api\/google\/calendar\/(?:create|update|delete)$/ },
  { method: 'POST', path: /^\/api\/google\/docs\/edit$/ },
  // browser_handoff: a card that asks the person into the General's own browser; only their session answers it.
  { method: 'POST', path: /^\/api\/general\/browser-handoff$/ },
  // own_scratch_list is GET /api/general/own-scratch (read; allowed by READ_METHODS).
  // preview_announce: the Jobs panel link to a localhost app under test.
  { method: 'POST', path: /^\/api\/previews$/ },
];

export const GENERAL_NO_DIRECT_WORK = 'general_no_direct_work';

export const GENERAL_NO_DIRECT_WORK_HINT = 'The General starts no work itself: submit a plan with general_plan_submit; '
  + 'the person approves it and the tasks are created then.';

/** Whether a General mission's token may send `method path`. */
export function generalRouteAllowed(method: string, path: string): boolean {
  if (READ_METHODS.has(method)) return true;
  return GENERAL_WRITE_ROUTES.some((route) => route.method === method && route.path.test(path));
}

/**
 * Refusal reason for a permission request of a General mission, or null. A typed form
 * (`kanban_plan`, persisted as `series_plan`) would turn a spoken request into work before
 * any approval (design 11.3, decision 7); questions and Allow/Deny cards carry no `form`.
 */
export function generalFormRefusal(input: unknown): string | null {
  if (input && typeof input === 'object' && 'form' in input) {
    return 'the General asks questions only; a plan goes through general_plan_submit, not a kanban_plan form';
  }
  return null;
}
