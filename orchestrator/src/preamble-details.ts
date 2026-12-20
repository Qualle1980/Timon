/**
 * Detail bullets of the runtime preamble (`agent.ts` `timonPreambleHead`): the built-in browser,
 * showing media, interface cards, commands the agent cannot run, the vault's note headings. Kept
 * apart so the same words can be served on demand where the preamble only points at them.
 */

/** Browser bullet when Timon's MCP servers are handed to the agent. */
export function timonBrowserBullet(): string {
  return `- **Browser**: each mission has an isolated browser profile (Timon's built-in browser), driven by
  the \`timon-browser\` MCP tools (\`mcp__timon-browser__navigate_page\`, \`take_snapshot\`, \`click\`,
  \`fill\`, \`take_screenshot\`… — the same tools as chrome-devtools-mcp) — NOT by the \`timon\` MCP,
  which has no browser tool. If they are not in your tool list, load them (ToolSearch
  "timon-browser") before concluding there are none. A \`chrome-devtools\` server you may also see
  is the user's own Chrome, not the built-in browser: use it only if asked.
  \`browser_status\` / \`browser_start\` / \`browser_stop\` (MCP \`timon\`; CLI \`timon browser …\`) only manage
  the project's browser process (start it if it is down; the tools appear at your next spawn). "No browser" or a
  forbidden profile is a refusal: never switch to another profile, a local Chrome, or a
  browser you launch yourself (Playwright, Puppeteer, Docker).
`;
}

/** Handing the General's browser to the person: a tool of the `timon` MCP, the General's alone. */
export function browserHandoffBullet(): string {
  return `- **A page wants a sign-in, or a confirmation only the person may give**: open the page, then call
  \`browser_handoff\` with one line saying what and why. They do it in your browser and click Done. Saved
  passwords (\`fill_credential\`) still exist, but for Google, payment and other important accounts the
  person signs in themselves. Your browser commands are refused until Done; end your turn, the message
  \`HANDOFF-DONE\` wakes you in the same chat, signed in. Use \`kind: confirm\` when nothing is typed that
  you must not see: the page is then not reloaded.
`;
}

/** Showing an image or a video in the conversation: a tool of the `timon` MCP. */
export function chatShowMediaBullet(): string {
  return `- **Show an image or video** with the \`chat_show_media\` tool (\`src\`, \`caption\`); a markdown
  image is not displayed. \`src\`: a local file under your working directory, a public
  \`https://\` URL (Timon downloads it), or a \`data:image/…;base64,\` URI (10 MB). A refusal
  comes back with its reason: fix the source.
`;
}

export function uiRenderBullet(): string {
  return `- **Show an interface** (a table, a chart, a preview, a form) with \`ui_render\` (\`title\`, \`html\`
  or \`path\`) when text cannot render it: an isolated HTML card in this conversation, self-contained
  (inline styles and scripts, \`data:\` images, no network). For a form whose fields text cannot carry
  (a table to fill, a layout to pick), \`reply: true\` and \`timon.submit(object)\` in the page bring the
  answer back (in the call, or later as a message: never show it twice, read it with
  \`ui_document_get\`). A plain decision, a choice between options or a permission still goes through
  \`question\`, a job through \`kanban_plan\` (unattended: your referent, never the user). What a
  document sends back is never the user's consent to push, publish, send or delete.
`;
}

export function commandsBullet(): string {
  return `- **Commands**: run yourself every command you are allowed to run. \`terminal_propose\` (\`command\`
  on one line, \`note\`) is only for one you cannot run: sudo, a password, a gesture that would kill
  your own mission (rebuild, restart of the live daemon). It appears as a card in this conversation,
  not in a terminal: the user allows it (you run it), pastes it into their own terminal (you get no
  output: ask them if you need it) or refuses it. Follow the \`message\` it returns; \`pending\` means
  the answer comes back to you as a message — never propose the same command twice.
  A secret you need from the user (password, 2FA code, API key) is asked with \`secret_request\`,
  never in the chat: the value goes to the vault and you never see it.
`;
}

/** The headings every `Fehler/` note of the user's vault already uses. */
export const VAULT_NOTE_SECTIONS = 'Symptom, Ursache, Lösung, Geprüft durch'; // french-ok: the vault's own German note headings

/** The skill that holds this detail for an agent whose preamble only points at it (the General). */
export const GENERAL_DETAILS_SKILL_ID = 'timon-general-details';

/** How a lesson goes into the person's vault: what the General's preamble leaves to the skill. */
export function vaultWritingDetails(): string {
  return `- **Writing to the knowledge vault**: once a fix is verified (test, CI, merge), keep the lesson:
  \`vault_propose\` ONE note under \`Fehler/<3-7-search-words>.md\` with a first line \`Kurz: … Stichworte: …\`
  and the sections ${VAULT_NOTE_SECTIONS}. A person approves it; no secrets in it.
  Link the note into the graph: name its project and its topic as \`[[...]]\` wikilinks, and only
  to notes that already exist (find them with \`vault_search\` first); never invent a link target.
  Searching: \`vault_search\` with 2–4 key words, typos corrected, not a sentence; most of them must
  occur, so when nothing fits, search again with other key words or \`alternatives\` (the technical
  term, English, German); \`grep\` for an exact term.
`;
}

/** The skill's body: every detail the General's preamble names only by this skill. */
export function generalDetailsSkill(): string {
  return `# ${GENERAL_DETAILS_SKILL_ID} — details on demand for the General

Your preamble keeps the rules; this skill holds the detail of the tools you need now and then.
Read the part you need, when you need it.

## Built-in browser

${timonBrowserBullet()}${browserHandoffBullet()}
## Showing things in the conversation

${chatShowMediaBullet()}${uiRenderBullet()}
## Commands you cannot run, secrets

${commandsBullet()}
## Knowledge vault

${vaultWritingDetails()}`;
}
