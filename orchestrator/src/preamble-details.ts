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
