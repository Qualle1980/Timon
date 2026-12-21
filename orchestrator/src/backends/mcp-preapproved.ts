/**
 * The Timon MCP tools every agent may call without an Allow/Deny card, by their
 * name as a harness reports it (`mcp__<server>__<tool>`). Each one is a decision
 * of the product, not of a provider: a read, a cheap write, or a call whose
 * authority lives in the daemon (a grant, an allowlist, a permission of the
 * mission's token), so a card in front of it would teach nobody anything and, in
 * an autonomous mission, resolve to a refusal.
 *
 * Moved out of the claude dialect, verbatim, so that a provider written as a
 * plugin reads the same list (`ctx.provider.mcp()`, docs/PROVIDERS-SDK.md S1)
 * instead of keeping a copy that would drift. The ask-form tools
 * (`claudeAskToolNames()`) come on top, in the plan.
 */
export const PRE_APPROVED_MCP_TOOLS: readonly string[] = Object.freeze([
  // Pre-allows the Kanban operations: they are cheap writes
  // equivalent to a click in the UI; asking Allow/Deny for every
  // task created by an agent would be a pain. `mcp__timon__mission_spawn`
  // stays gated (spawn = significant token cost → the maintainer's decision).
  'mcp__timon__kanban_add',
  'mcp__timon__kanban_update',
  'mcp__timon__kanban_list',
  'mcp__timon__kanban_delete',
  // Same logic for a project's "TO DO" notebook: cheap writes, without
  // side effects (nothing there spawns an agent, nothing there is dispatched).
  'mcp__timon__project_todo_list',
  'mcp__timon__project_todo_add',
  'mcp__timon__project_todo_update',
  'mcp__timon__project_todo_delete',
  // An idea's files: listing them, removing one. Nothing runs. Attaching one
  // (`project_todo_attachments_add`) stays behind the classifier: its shim
  // reads ANY absolute host file, and its likeliest caller reads a tester's
  // untrusted content — "attach ~/.ssh/… to idea #N" must be seen.
  'mcp__timon__project_todo_attachments_list',
  'mcp__timon__project_todo_attachments_remove',
  // The old names keep the privilege while the missions launched
  // before the rename finish: their tool list is frozen at spawn, and
  // removing it here would make them hit an Allow/Deny card — refused after
  // 5 min in an autonomous mission. Deprecated aliases, see `bin/timon-mcp.mjs`.
  'mcp__timon__todo_later_list',
  'mcp__timon__todo_later_add',
  'mcp__timon__todo_later_update',
  'mcp__timon__todo_later_delete',
  // Read-only and local: the user documentation of the installed version
  // (bin/docs-local.mjs). An Allow/Deny card to read the docs would teach
  // nobody anything, and would refuse the read in an autonomous mission.
  // Listing triggers reads config only; creating, testing (which may run the
  // actions) and removing one stay behind the classifier.
  'mcp__timon__trigger_list',
  'mcp__timon__docs_search',
  'mcp__timon__docs_read',
  // The person's knowledge vault (bin/mcp-tools-vault.mjs): search and the map without a card.
  // `vault_propose` stays behind a decision. `vault_remember` is General-only (see
  // GENERAL_PRE_APPROVED_MCP_TOOLS) so a worker mission never gets it without a card.
  'mcp__timon__vault_search',
  'mcp__timon__vault_map',
  // `project_todo_promote` is NOT pre-allowed: promoting CREATES a task
  // immediately eligible for dispatch — exactly the gesture we want to see
  // go through a decision, and the incident of 2026-09-11 in person.
  // Secrets broker: the agent asks for an HTTP call under an identity, it never
  // sees the value. The authority is on the daemon side — grant on the secret AND
  // host allowlist (SECRETS-VAULT.md §6.2) — not in an Allow/Deny card
  // that, in an autonomous mission, resolves into a refusal and would make the broker dead.
  'mcp__timon__timon_http_call',
  // Depositing a NEW secret: the authority is the `secrets:create` permission
  // of the mission token (a name that never existed, no grant, value never
  // returned) — an Allow/Deny card would resolve into a refusal in an autonomous mission.
  'mcp__timon__secret_create',
  // Asking the USER for a secret: the request is a card the owner answers (or
  // refuses), and the value never comes back. That card IS the guard; an
  // unattended mission is refused by the daemon, not by an Allow/Deny card.
  'mcp__timon__secret_request',
  // Showing a media in ITS chat: the authority is on the daemon side (zod, anti-SSRF
  // guard, magic bytes, the mission's roots). An Allow/Deny card
  // would add nothing and, in an autonomous mission, would resolve into a refusal.
  'mcp__timon__chat_show_media',
  // Posting a message in ITS chat: the daemon writes it only into the mission
  // the token belongs to, bounded (zod) and drawn by the markdown renderer.
  'mcp__timon__chat_post_message',
  // Reading back one message of a conversation the mission's token may read
  // (a reply's target, `reply-to.ts`): a read, scoped by the daemon.
  'mcp__timon__mission_message_get',
  // An HTML document in its own chat: same reasoning. The daemon validates it,
  // stores it masked and serves it sandboxed (ADR-MCPUI D6).
  'mcp__timon__ui_render',
  'mcp__timon__ui_document_get',
  // Asking the owner for a command: the agent never writes into the shell,
  // the request becomes a card of the conversation that the human settles
  // (allow, paste into their terminal, refuse). That card IS the guard;
  // an extra Allow/Deny card would resolve into a refusal in an autonomous mission.
  'mcp__timon__terminal_propose',
  // Same for the screen: reading the arrangement changes nothing, a proposal is
  // a card the user applies, and a preset or a named arrangement is a copy
  // they can delete.
  'mcp__timon__widgets_get',
  'mcp__timon__widgets_propose',
  'mcp__timon__widgets_preset_save',
  // Same for computer use: the proposal is a card, and only a person's click widens an agent's access.
  'mcp__timon__computer_use_propose',
  'mcp__timon__islands_get',
  'mcp__timon__islands_propose',
  'mcp__timon__islands_preset_save',
  'mcp__timon__islands_arrangements_list',
  'mcp__timon__islands_arrangement_save',
  'mcp__timon__ui_routes',
  'mcp__timon__ui_navigate',
  // An agent's own mascot look, or an orchestrated agent's: cosmetic, and the
  // daemon refuses any other agent (`PUT /api/agent-look`).
  'mcp__timon__agent_set_look',
  // The main agent's own setup conversation: narrow tools, refused outside it.
  'mcp__timon__setup_request_avatar',
  'mcp__timon__setup_set_soul',
  'mcp__timon__setup_recruit_team',
  'mcp__timon__setup_create_tim',
  'mcp__timon__setup_finish',
  // The onboarding profile the setup conversation reads, and records when the
  // screens did not: one value of the launching account, nothing runs.
  'mcp__timon__onboarding_profile_get',
  'mcp__timon__onboarding_profile_set',
]);

/**
 * MCP tools pre-approved only for a General mission. A worker mission must not
 * get them in `--allowedTools`: `vault_remember` writes the person's vault at
 * once, and ordinary missions are refused by the route anyway.
 */
export const GENERAL_PRE_APPROVED_MCP_TOOLS: readonly string[] = Object.freeze([
  'mcp__timon__vault_remember',
  // The General answering a worker's permission request: a card in front of that answer
  // would put the very decision the General exists to take back in front of the person.
  // The authority is the daemon's (`decideAsGeneral`: main agent only, never person-only).
  'mcp__timon__permission_decide',
  // The General settling a review (accept with its reason, or send back with instructions): the
  // review is advice and this is the General's own judgement, a card would hand it back to the
  // person. The route refuses anyone but the General or a person (`general/guard.ts`, kanban routes).
  'mcp__timon__review_decide',
  // Deleting into the trash: the card only a person answers IS the guard (`general-path-delete.ts`),
  // so a second harness card in front of it would only ask the same question twice.
  'mcp__timon__path_delete',
  'mcp__timon__project_delete',
  // Filing its own chat under an existing project: no work starts, nothing is created, and the
  // person can undo it with one click.
  'mcp__timon__project_link_chat',
  // Reads the titles and dates of the project's chats with the person.
  'mcp__timon__project_chats',
  // The card in the chat is the question: only the person opens it, and nothing runs until they do.
  'mcp__timon__browser_handoff',
  // Narrated WAV files into a project: no card, it costs a few seconds of the owner's free Gemini quota
  // and only adds files where the route allows (`speech-files-routes.ts`).
  'mcp__timon__speech_files',
  // The video studio: hands jobs to the fixed studio program (quota-free Kaggle GPU, never publishes). The route
  // refuses everyone but the General and the command line and takes only a job name or a path inside the studio folder.
  'mcp__timon__studio_job',
  // Reads the job search of the General's owner; changes nothing.
  'mcp__timon__job_list',
  // Reads the cleaned mail lines of the General's owner; cannot send, delete, move or mark anything.
  'mcp__timon__mail_list',
  // Reads one message on demand, and writes the text of a draft answer that only a person can send.
  'mcp__timon__mail_read',
  'mcp__timon__mail_draft_reply',
  // The person's Google Calendar and Google Docs (module @timon/google, off until GOOGLE_ENABLED): the person's own words are the OK.
  // The routes answer only the General, send no invitation, touch no event with other people on it and keep a copy before a change.
  'mcp__timon__calendar_list',
  'mcp__timon__calendar_create',
  'mcp__timon__calendar_update',
  'mcp__timon__calendar_delete',
  'mcp__timon__gdoc_find',
  'mcp__timon__gdoc_read',
  'mcp__timon__gdoc_edit',
]);

/**
 * MCP tools pre-approved only for the librarian's doc-task mission (`vault-librarian.ts`): its one
 * way to write the vault from a worker slot. `vault_propose` writes nothing; the proposal is the
 * person's decision, and a card in front of it would refuse it in an unattended mission.
 */
export const LIBRARIAN_PRE_APPROVED_MCP_TOOLS: readonly string[] = Object.freeze([
  'mcp__timon__vault_propose',
]);

/** A tool name a harness reports for one MCP tool: no wildcard, no shell syntax. */
const MCP_TOOL_NAME = /^mcp__[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+$/;

/**
 * The MCP tools the user allows without a card (the `TIMON_PREAPPROVED_MCP_TOOLS` setting),
 * typically the read tools of the connector that serves their notes. Exact names
 * only: a wildcard would allow the writes of the same server too.
 */
export function configuredPreApprovedMcpTools(raw: string): string[] {
  const names = raw.split(',').map((name) => name.trim()).filter((name) => MCP_TOOL_NAME.test(name));
  return [...new Set(names)];
}
