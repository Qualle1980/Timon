/**
 * The `question` tool of the forms server (`permission-mcp.mjs`, served as `timon_ask`): one source
 * for its name, wording and JSON Schema. The forms server lists it; a backend without Timon's MCP
 * (the ChatGPT-plan General, P13 S8) gets the same tool through the daemon's host port
 * (`src/host-tools/general-tools.ts`), which raises the same `ask_user` card through the same gate.
 *
 * `planForm: false` (a General mission, which plans through `general_plan_submit`) drops the pointer
 * to `kanban_plan`: a tool it cannot call must not be named to it.
 */

/**
 * The `message` both forms take. Shown inside the form card above the question
 * (and kept in the chat for search). A long text a model writes in its turn
 * right before the call can end up in its reasoning and never be shown, while
 * a tool's arguments always arrive whole. Bound: `MAX_CHAT_POST_CHARS`
 * (`orchestrator/src/chat-post.ts`).
 */
export const MESSAGE_PROPERTY = {
  type: 'string',
  maxLength: 20000,
  description:
    'Optional. Context the human must know to answer, shown INSIDE the form card above the question (and stored in the '
    + 'chat for search). Use markdown: headings, lists, tables; mark only the one decisive part with **bold**, not whole '
    + 'sentences. Name the exact thing asked for (which file, which place) and what happens on yes and on no — e.g. the '
    + 'receipt in the real app, not a picture already in the chat. Put it here rather than in your turn\'s text: text '
    + 'written right before a tool call may never reach the human. Max 20000 characters.',
};

export const MESSAGE_HINT =
  'To give the human what they need to choose (a report, a comparison table), put it in `message`: it appears inside the '
  + 'form card above the question. Name the exact thing (which file, which place) and what yes / no do; mark only the '
  + 'decisive words in **bold**. The text you write in your turn right before this call may never reach the human '
  + '(it can end up in your reasoning, which is not shown), so do not rely on it. ';

const NOT_FOR_PLANNING = 'NOT for planning work: to create or dispatch Kanban tasks, start a chantier or a series of tasks, run work in parallel, or choose models and fallbacks, call `kanban_plan`. ';

export function questionTool({ planForm = true } = {}) {
  return {
    name: 'question',
    description:
      'Ask the human a ONE-OFF question and wait for the answer: a decision, an arbitration, a choice between options, a go / no-go, a confirmation. '
      + 'Opens a form with buttons in the TIMON chat and blocks until the human answers. '
      + 'Use it instead of the builtin AskUserQuestion tool and instead of a question typed as plain text: neither gives the human a button to click. '
      + (planForm ? NOT_FOR_PLANNING : '')
      + '1–4 questions, each with 2–4 options, optional multiSelect. '
      + 'For an OPEN question (a name, a phrase, a value the human types — e.g. "What should the agent that handles your emails be called?"), omit `options`: the form shows a single text field, optionally hinted by `placeholder`, and the answer is the typed text. '
      + 'Every question with options also ends with a free-text field: the human may add a remark to a choice, or answer in their own words and tick nothing. '
      + 'When an option is an ACTION, say who carries it out with `actor` ("agent": you will do it; "user": the human will) and word the label in the infinitive ("Switch the repository to main"): the form shows the badge, the label no longer has to say "I" or "you". '
      + 'Returns {answers: {<question text>: <answer>}} once the human submits, keyed by the text of each question. <answer> is the picked label (a string), the picked labels (an array, multiSelect), or the typed text (open question). '
      + 'When the human also typed in the free-text field of a question with options, that question\'s answer becomes an object holding the text beside the pick — {"choice": <label>, "text": <typed>}, {"choices": [<labels>], "text": <typed>} on a multiSelect, or {"text": <typed>} when they ticked nothing; the text may qualify or override the pick, take it into account. '
      + 'Example: {"answers": {"Which branch?": "main", "Which checks?": ["lint", "types"], "Ship it now?": {"choice": "Wait", "text": "after the demo on Friday"}}}. '
      + 'If the human cancels, the tool errors. '
      + MESSAGE_HINT
      + '(Formerly `ask_user`.)',
    inputSchema: {
      type: 'object',
      properties: {
        message: MESSAGE_PROPERTY,
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              question: {
                type: 'string',
                description:
                  'Full question text, ending with `?`. You may mark the one decisive part with **bold** (not whole sentences). '
                  + 'Name the exact thing asked for and what happens on yes and on no.',
              },

              header: { type: 'string', description: 'Very short label (max 12 chars), shown as a chip above the question.' },
              multiSelect: { type: 'boolean', default: false },
              placeholder: { type: 'string', description: 'Free-text question only: hint shown in the empty text field.' },
              options: {
                type: 'array',
                description: '2–4 choices. Omit it for a free-text question (one text field).',
                minItems: 2,
                maxItems: 4,
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'Short choice. An action is worded in the infinitive; `actor` says who carries it out.' },
                    description: { type: 'string' },
                    actor: {
                      type: 'string',
                      enum: ['agent', 'user'],
                      description: 'Who carries the option out when it is an action: "agent" (you) or "user" (the human). Shown as a badge before the label. Omit it for an option that is not an action.',
                    },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['question', 'header'],
          },
        },
      },
      required: ['questions'],
    },
  };
}
