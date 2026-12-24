/**
 * The fixed task text of a night conversation. Titles, notes of an earlier night and the channel
 * rules are data between fences. What code cannot hold is said here again.
 */
import { neutralizeFences } from './browser-annotation-format.js';
import type { NightKind, NightMode } from './night-shift-store.js';

export type NightPromptInput = {
  mode: NightMode;
  kind: NightKind;
  folder: string;
  minutes: number;
  /** Local time the conversation is stopped, `HH:MM`. */
  until: string;
  language: string;
  shown: ReadonlyArray<string>;
  rejected: ReadonlyArray<string>;
  paused: ReadonlyArray<string>;
  channelBook: string;
  /** The built-in browser is there tonight, to look only. */
  browser: boolean;
  /** Set when tonight finishes an earlier video. */
  continues: { nextStep: string } | null;
};

const FORMAT = `Format of every video: 15 to 30 seconds, upright 9:16, drawn unless the channel rules below name another look. A controversial sentence in seconds 0 to 2, a scene with two opinions, a closing question to the viewer. Retell the content of another video in pictures of your own; take no excerpt, music, voice, face or character from it, do not draw real people recognisably, and do not twist what was said. Name the source.
Put a package next to the video (a text file): a title that contains the question, the search term (spoken and shown on screen), a description, 3 to 5 fitting hashtags, a cover picture and a time to post. Nothing is posted.`;

const TASKS: Record<NightKind, string> = {
  proposal: `Make exactly ONE proposal that helps the person most (an improvement of Timon itself counts) and prepare part of it, so that they can look at it in the morning.`,
  video_idea: `Make ONE complete short video from an idea that is viral right now. Look at what is viral and working at the moment (not only at the person's own videos) and take from it the hook, the build-up and the tension.
${FORMAT}`,
  video_question: `Make ONE complete short video from a controversial question raised in a podcast. The statement must be in context and checkable: put the podcast and the time stamp in "sources". No claim about private persons. If you find no cleanly documented statement, take a viral idea instead and say so in the summary.
${FORMAT}`,
};

function fenced(label: string, lines: ReadonlyArray<string>): string {
  return `<${label}>\n${lines.map((l) => neutralizeFences(l)).join('\n')}\n</${label}>`;
}

export function buildNightPrompt(input: NightPromptInput): string {
  const head = `Night shift. The person is asleep and nobody can answer: ask nothing. Work on exactly ONE thing, then stop.
You have ${input.minutes} minutes, until ${input.until}. Then you are stopped together with your helpers.`;
  // Said once and without contradiction: one place to write, with two named exceptions on a proposal night.
  const exceptions = input.mode === 'on' && input.kind === 'proposal'
    ? ' Two exceptions tonight: your own rules and skills (keep a copy of the old file in the night folder first), and Timon program code on a checked local branch (it stays local and is not installed).'
    : '';
  const limits = `Limits of every night:
- Write only into the night folder; reading elsewhere is fine.${exceptions}
- Delete nothing, anywhere. Never change your own hooks or any settings.json.
- Run long commands in the foreground: one left in the background is not seen as work and you may be stopped.
- Publish nothing. Upload, push, merge, send, buy and order nothing. No cost beyond what is already paid for. No Kaggle start.
- Do not create tasks and start no other agents; helpers of your own session are fine.
- Never call something finished that is not.
- ${input.browser
    ? 'The built-in browser only looks tonight, for you and your helpers: open, read, scroll, take screenshots. No click, no typing, no script (evaluate_script is refused). Watch a video by taking screenshots one after the other while it plays, before you write your own. If a page wants a sign-in, leave it.'
    : 'There is no browser tonight: say in the summary what you could only read about.'}
- Paused projects stay untouched: ${input.paused.length ? input.paused.map((p) => neutralizeFences(p)).join(', ') : 'none'}.`;
  const lists = [
    input.shown.length ? `Already shown lately, do not repeat:\n${fenced('shown-titles', input.shown)}` : '',
    input.rejected.length ? `Refused by the person, never again:\n${fenced('refused-titles', input.rejected)}` : '',
  ].filter(Boolean).join('\n');
  const book = input.channelBook.trim()
    ? `Rules of the person's video channel (a file of theirs; follow them for videos):\n${fenced('channel-rules', [input.channelBook])}`
    : '';

  if (input.mode === 'report') {
    return [
      head,
      'This is a report night: you may only read. Do nothing and write no file. Answer in at most 10 lines: what would you do tonight, and why.',
      `Answer in ${input.language}.`,
      `Tonight's kind would be "${input.kind}":\n${TASKS[input.kind]}`,
      limits, lists, book,
    ].filter(Boolean).join('\n\n');
  }

  const continuing = input.continues
    ? `An unfinished video from an earlier night lies in the night folder. Finish it, do not start a new one. This is its only second night.${input.continues.nextStep ? `\n${fenced('next-step-noted', [input.continues.nextStep])}` : ''}`
    : '';
  const handIn = `Night folder: ${input.folder}
Before you stop, write ergebnis.json into it, exactly:
{"kind":"${input.kind}","title":"...","summary":"at most 2 sentences","state":"done" or "partial","files":["paths relative to the night folder or inside your working folder"],"sources":["..."],"next":"what is still open"}
"done" only if it is complete and the files exist; else "partial". Without this file the night counts as not finished. Write title and summary in ${input.language}.`;
  return [head, continuing, TASKS[input.kind], handIn, limits, lists, book].filter(Boolean).join('\n\n');
}

/** The one message before the end. */
export function nightReminder(minutes: number, mode: NightMode): string {
  return mode === 'report'
    ? `Night shift: ${minutes} minutes left. Give your answer now.`
    : `Night shift: ${minutes} minutes left. Finish now and write ergebnis.json; if it is not complete, say "partial" and note in "next" what is open.`;
}
