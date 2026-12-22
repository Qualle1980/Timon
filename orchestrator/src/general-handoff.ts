/**
 * The General's handoff before its context limit (`general-context-window.ts`): the check of the
 * file it writes, and where the request stands.
 *
 * Timon checks the form of the handoff, not its truth: a file written for this request, inside the
 * General's own handoff folder, of a sensible size, with the sections a fresh session needs to carry
 * on. The truth is the daemon's own facts, given to the fresh session beside the handoff.
 *
 * french-ok-file: the German headings the General writes its handoff with (its person works in German)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { dbApi, generalStore } from './db.js';
import { handoffPathOf } from './general-context-window.js';
import type { HandoffState } from './general-context-window.js';

/** The sections a handoff cannot do without; the three others the request names are welcome. */
export const REQUIRED_HANDOFF_SECTIONS = ['Stand', 'Offene Punkte', 'Nächste Schritte', 'Belege'] as const;
/** The section that must hold at least one list item: the fresh session starts from its first one. */
const STEPS_SECTION = 'Nächste Schritte';
export const HANDOFF_MIN_BYTES = 800;
export const HANDOFF_MAX_BYTES = 60 * 1024;
/** A file system clock and the daemon's may differ by a little: a file this much older still counts. */
const CLOCK_SLACK_MS = 2_000;

export type HandoffCheck =
  | { readonly ok: true; readonly path: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: string };

/** What `verifyHandoffFile` reads from the disk; the real file system by default. */
export type HandoffFs = {
  readonly stat: (path: string) => { isFile(): boolean; mtimeMs: number; size: number };
  readonly readdir: (dir: string) => string[];
  readonly read: (path: string) => string;
};

const realFs: HandoffFs = {
  stat: (path) => statSync(path),
  readdir: (dir) => readdirSync(dir),
  read: (path) => readFileSync(path, 'utf8'),
};

/** Lower case, umlauts spelled out, spaces folded: a heading matches with or without its umlauts. */
function sectionKey(text: string): string {
  return text.normalize('NFC').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
}

type Section = { readonly key: string; readonly lines: readonly string[] };

/** The headings of a Markdown text and the lines under each, down to the next heading of its level or above. */
export function handoffSectionsOf(markdown: string): Section[] {
  const lines = markdown.split(/\r?\n/);
  const heads: Array<{ index: number; depth: number; key: string }> = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return; }
    if (fenced) return;
    const m = /^(#{1,6})[ \t]+(.+?)[ \t#]*$/.exec(line);
    if (m) heads.push({ index, depth: m[1]!.length, key: sectionKey(m[2]!) });
  });
  return heads.map((head, i) => {
    const next = heads.slice(i + 1).find((h) => h.depth <= head.depth);
    return { key: head.key, lines: lines.slice(head.index + 1, next ? next.index : lines.length) };
  });
}

/** The section named `name`: its heading is the name, or the name followed by a remark ("Stand (heute)"). */
function sectionNamed(sections: readonly Section[], name: string): Section | undefined {
  const key = sectionKey(name);
  return sections.find((s) => s.key === key || (s.key.startsWith(key) && !/[\p{L}\p{N}]/u.test(s.key.charAt(key.length))));
}

/** The reason a handoff text fails the form, or null when it passes. */
export function handoffFormProblem(markdown: string): string | null {
  const sections = handoffSectionsOf(markdown);
  for (const name of REQUIRED_HANDOFF_SECTIONS) {
    const section = sectionNamed(sections, name);
    if (!section) return `missing_section:${name}`;
    const content = section.lines.filter((line) => line.trim() !== '' && !/^\s*#{1,6}\s/.test(line));
    if (content.length === 0) return `empty_section:${name}`;
    if (name === STEPS_SECTION && !content.some((line) => /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line))) {
      return `empty_section:${name}`;
    }
  }
  return null;
}

function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Whether the handoff the General was asked for is there and has the form a fresh session needs.
 * The path is the `HANDOFF:` line of its answer, or else the newest Markdown file of the folder
 * written since the request (never the safety copy a compaction hook writes, `precompact-*`).
 * Nothing outside the handoff folder is read.
 */
export function verifyHandoffFile(input: {
  readonly answer: string | null | undefined;
  readonly handoffDir: string;
  readonly requestedAt: number;
  readonly fs?: HandoffFs;
}): HandoffCheck {
  const fs = input.fs ?? realFs;
  const dir = resolve(input.handoffDir);
  const since = input.requestedAt - CLOCK_SLACK_MS;
  let path: string;
  const named = handoffPathOf(input.answer ?? null);
  if (named) {
    path = resolve(dir, named);
    if (!inside(dir, path) || extname(path).toLowerCase() !== '.md') return { ok: false, reason: 'outside_dir' };
  } else {
    let newest: { path: string; mtime: number } | null = null;
    let names: string[];
    try { names = fs.readdir(dir); } catch { return { ok: false, reason: 'no_file' }; }
    for (const name of names) {
      if (extname(name).toLowerCase() !== '.md' || basename(name).toLowerCase().startsWith('precompact-')) continue;
      const candidate = join(dir, name);
      try {
        const st = fs.stat(candidate);
        if (st.isFile() && st.mtimeMs >= since && (!newest || st.mtimeMs > newest.mtime)) newest = { path: candidate, mtime: st.mtimeMs };
      } catch { /* vanished meanwhile: not a candidate */ }
    }
    if (!newest) return { ok: false, reason: 'no_file' };
    path = newest.path;
  }
  let st: ReturnType<HandoffFs['stat']>;
  try { st = fs.stat(path); } catch { return { ok: false, reason: 'no_file' }; }
  if (!st.isFile()) return { ok: false, reason: 'no_file' };
  if (st.mtimeMs < since) return { ok: false, reason: 'stale' };
  if (st.size < HANDOFF_MIN_BYTES) return { ok: false, reason: 'too_small' };
  if (st.size > HANDOFF_MAX_BYTES) return { ok: false, reason: 'too_large' };
  let text: string;
  try { text = fs.read(path); } catch { return { ok: false, reason: 'unreadable' }; }
  const problem = handoffFormProblem(text);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, path, bytes: st.size };
}

/** Where a General's handoff stands, `normal` included (nothing asked in this session). */
export type HandoffPhase = 'normal' | HandoffState;

export type HandoffMachine = { readonly state: HandoffPhase; readonly reminders: number };

export type HandoffEvent =
  /** The context reached the threshold at a clean end of turn. */
  | 'threshold'
  /** The handoff turn ended and its file passed the check. */
  | 'verified'
  /** The handoff turn ended and its file failed the check. */
  | 'rejected'
  /** The deadline passed with no handoff while the General rested. */
  | 'deadline'
  /** The CLI compacted on its own: the existing safety net takes over. */
  | 'compact_boundary';

/** What the daemon does after a transition. */
export type HandoffAction = 'request' | 'remind' | 'fresh_session' | 'fail' | null;

/**
 * One step of the request: `normal → handoff_requested → handoff_verified`. A rejected or late
 * handoff gets one reminder, then `handoff_failed` (the safety net stays). A compaction wins from
 * any state: the handoff the compaction hook asks for is the one used.
 */
export function nextHandoffState(machine: HandoffMachine, event: HandoffEvent): HandoffMachine & { readonly action: HandoffAction } {
  if (event === 'compact_boundary') return { state: 'normal', reminders: 0, action: null };
  switch (machine.state) {
    case 'normal':
      return event === 'threshold' ? { state: 'handoff_requested', reminders: 0, action: 'request' } : { ...machine, action: null };
    case 'handoff_requested':
      if (event === 'verified') return { state: 'handoff_verified', reminders: machine.reminders, action: 'fresh_session' };
      if (event === 'rejected' || event === 'deadline') {
        return machine.reminders < 1
          ? { state: 'handoff_requested', reminders: machine.reminders + 1, action: 'remind' }
          : { state: 'handoff_failed', reminders: machine.reminders, action: 'fail' };
      }
      return { ...machine, action: null };
    default:
      // Verified (the fresh session is on its way) and failed (no further request in this session) are final.
      return { ...machine, action: null };
  }
}

/**
 * The folder the General writes its handoff into: `<working folder>/handoff`. The working folder the
 * CLI itself reported at start wins, because the mission fence starts the General in its own account
 * folder (W:\wg on the maintainers' machine), not in the agent's configured folder: checking the
 * configured one refused a handoff that sat in the right place (live test 2026-12-06). Then the
 * mission's own folder, then the agent's configured one; null when none is known.
 */
export function handoffDirFor(input: {
  readonly cliCwd?: string | null;
  readonly missionCwd?: string | null;
  readonly configCwd?: string | null;
}): string | null {
  const cwd = [input.cliCwd, input.missionCwd, input.configCwd].find((c) => typeof c === 'string' && c.trim() !== '');
  return cwd ? join(cwd, 'handoff') : null;
}

/** The marker every handoff request and reminder opens with: the daemon finds its turn by it. */
export function handoffRequestMarker(requestId: string): string {
  return `[TIMON-ÜBERGABE ${requestId}]`;
}

/** Whether the text of a turn is the handoff request `requestId` (or its reminder). */
export function isHandoffRequestText(text: string | null | undefined, requestId: string): boolean {
  return typeof text === 'string' && text.trimStart().startsWith(handoffRequestMarker(requestId));
}

export type HandoffRequestInput = {
  readonly requestId: string;
  /** Context size measured, in tokens. */
  readonly used: number;
  /** The General's context limit, in tokens. */
  readonly limit: number;
  /** `used` in percent of `limit`. */
  readonly pct: number;
  /** The folder the handoff is written to (`<working folder>/handoff`). */
  readonly handoffDir: string;
  /** Why it is asked; unset reads as the context threshold. */
  readonly reason?: 'handoff_threshold' | 'new_project';
};

function kTokens(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}

/**
 * What the General is asked at the threshold, in German like the handoffs it already writes for its
 * person. One fixed text: the seven headings (the four `verifyHandoffFile` requires among them) and
 * the closing `HANDOFF:` line the daemon reads.
 */
export function handoffRequestPrompt(input: HandoffRequestInput): string {
  const file = join(input.handoffDir, 'JJJJ-MM-TT-HHMM.md');
  const size = `${kTokens(input.used)} von ${kTokens(input.limit)} Tokens (${Math.round(input.pct)} %)`;
  const why = input.reason === 'new_project'
    ? `Ein neues Projekt beginnt. Damit es nicht auf dem Kontext deiner bisherigen Arbeit aufbaut (${size}), übergibst du jetzt an eine frische Sitzung.`
    : `Dein Kontext ist bei ${size}. Bevor er voll wird, übergibst du jetzt an eine frische Sitzung.`;
  return [
    `${handoffRequestMarker(input.requestId)} ${why} Keine neue Arbeit in diesem Zug, keine neuen Worker.`,
    '1. Laufende eigene Hintergrund-Befehle beenden oder abwarten und ihr Ergebnis notieren.',
    `2. Schreibe die Datei ${file} (Datum und Uhrzeit von jetzt) mit GENAU diesen Überschriften:`,
    '   ## Auftrag            (das Ziel deiner Person in ihren Worten, ihre Entscheidungen und Regeln aus dieser Arbeit, wörtlich)',
    '   ## Stand              (Erledigt + geprüft / Erledigt, nicht geprüft / In Arbeit – je Punkt eine Zeile)',
    '   ## Laufende Worker    (Missions-ID, Branch, Auftrag, erwartetes Ergebnis; „keine“, wenn keine)',
    '   ## Offene Punkte      (auch offene Fragen an deine Person und offene PRs)',
    '   ## Nächste Schritte   (nummeriert, der erste so genau, dass man ohne Rückfrage anfangen kann)',
    '   ## Nicht wiederholen  (was schon erledigt ist UND was versucht wurde und nicht ging, mit Grund)',
    '   ## Belege             (Commits, PR-Nummern, Testläufe, Dateipfade)',
    '3. Neue Lektionen per vault_remember, neue Entscheidungen deiner Person ins Gedächtnis.',
    '4. Beende den Zug. Letzte Zeile genau: HANDOFF: <voller Pfad>',
    'TIMON prüft die Datei und startet dich danach mit frischem Kontext.',
  ].join('\n');
}

/** What was wrong with the first handoff, in the words of the request. */
function reasonLine(reason: string): string {
  const [code, section] = reason.split(':', 2) as [string, string | undefined];
  switch (code) {
    case 'no_file': return 'Keine Übergabe-Datei gefunden.';
    case 'outside_dir': return 'Die genannte Datei liegt nicht im Übergabe-Ordner oder ist keine .md-Datei.';
    case 'stale': return 'Die genannte Datei ist älter als der Auftrag.';
    case 'too_small': return 'Die Datei ist zu kurz (unter 800 Bytes).';
    case 'too_large': return 'Die Datei ist zu lang (über 60 KB).';
    case 'missing_section': return `Abschnitt „${section ?? ''}“ fehlt.`;
    case 'empty_section': return section === 'Nächste Schritte'
      ? 'Abschnitt „Nächste Schritte“ hat keinen Listenpunkt.'
      : `Abschnitt „${section ?? ''}“ ist leer.`;
    case 'unreadable': return 'Die Datei ließ sich nicht lesen.';
    case 'deadline': return 'Nach 10 Minuten lag noch keine gültige Übergabe vor.';
    default: return `Die Übergabe wurde nicht angenommen (${reason}).`;
  }
}

/** The one reminder: the same marker, what was missing, then the request again. */
export function handoffReminderPrompt(input: HandoffRequestInput, reason: string): string {
  return [`${handoffRequestMarker(input.requestId)} ${reasonLine(reason)}`, handoffRequestPrompt(input)].join('\n');
}

/** The most the facts take in the first message of the fresh session. */
const FACTS_MAX_CHARS = 1_500;
const MAX_CARDS = 15;

/** One line, without line breaks, cut at `max` characters. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

/**
 * What Timon itself knows of the General's work, for the first message of its fresh session: the
 * mission, its project, the worker missions running now, the open Kanban cards of the project and
 * how many messages still wait for the General. Read from the database, never from the model, and
 * kept to about 1500 characters.
 */
export function handoffFactsFor(missionId: string, opts: { readonly workdir?: string | null } = {}): string {
  const mission = dbApi.getMission(missionId);
  const project = mission?.memory_project || null;
  const lines: string[] = [`- Mission: ${missionId}`, `- Project: ${project ?? 'none'}`];
  if (opts.workdir) lines.splice(2, 0, `- Working folder: ${opts.workdir}`);
  const workers = dbApi.listRunningMissions().filter((m) => m.id !== missionId && !generalStore.isGeneralMission(m.id));
  if (workers.length === 0) lines.push('- Running worker missions: none');
  else {
    const rows = workers.map((m) => {
      const branch = dbApi.getTaskByMission(m.id)?.branch_name ?? null;
      return `  - ${m.id.slice(0, 8)} ${oneLine(m.title ?? m.agent_name, 60)}${branch ? `, branch ${branch}` : ''}, ${m.status}`;
    });
    lines.push(`- Running worker missions (${workers.length}):`, ...rows);
  }
  const open = dbApi.listTasks().filter((t) => t.status !== 'DONE' && (!project || t.project === project));
  if (open.length === 0) lines.push('- Open Kanban cards: none');
  else {
    const rows = open.slice(0, MAX_CARDS).map((t) => `  - ${oneLine(t.title, 70)} (${t.status})`);
    const more = open.length > MAX_CARDS ? [`  - and ${open.length - MAX_CARDS} more`] : [];
    lines.push(`- Open Kanban cards (${open.length}):`, ...rows, ...more);
  }
  const generalId = generalStore.generalOfMission(missionId);
  const waiting = generalId ? generalStore.listInbox(generalId).filter((t) => t.userEventId === null).length : 0;
  lines.push(`- Messages waiting for you: ${waiting}`);
  let text = lines.join('\n');
  if (text.length > FACTS_MAX_CHARS) text = `${text.slice(0, FACTS_MAX_CHARS - 4)}\n...`;
  return text;
}
