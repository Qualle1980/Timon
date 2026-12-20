import { daemonMessage } from './daemon-message.js';
import { configuredVaultRoot } from './vault-root.js';
/**
 * Dreaming — an agent "dreams" at night and proposes leads to VALIDATE (never to
 * run). Nightly job in 2 phases, after synthesis (3am) + scoring (5am), in
 * a dedicated window so as not to pile the Sonnet/Opus passes on an
 * OOM-prone orchestrator.
 *
 *  - IMPROVE phase: over the top-N projects by score (priority = profitability ×
 *    progress — we do not dream about cold client sites), grounded on the
 *    vault note + the score + the curated rules/pitfalls → improvement axes towards
 *    the user's objectives.
 *  - OPPORTUNITY phase: objectives + vault ideas folder (`wiki/idees`) +
 *    WEB signals (WebSearch/WebFetch) → new veins aligned
 *    with the user's objectives.
 *
 * Guards (inspired by Anthropic "Claude Dreaming", OpenClaw, Stanford
 * Generative Agents): `dream_proposals` review queue, DEDUP against past
 * dreams (otherwise identical re-proposal every night), CAP per night,
 * credit spacing, and above all ZERO auto-task — the agent proposes, the user curates.
 *
 * "The agent dreams": we spawn under its identity (cwd/model), but with a dedicated
 * Dreaming system prompt. Since it is the anti-dispersion agent, its dreams
 * already come out filtered by its discipline (not a firehose of ideas).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dbApi, type ProjectRow } from './db.js';
import { resolveAnchor } from './notifications.js';
import { loadConfig, type AgentConfig } from './agent.js';
import { mainAgentName } from './main-agent.js';
import { oneShotPrompt } from './summary.js';
import { GLOBAL_MEMORY_DIR } from './paths.js';
import { settingBool, settingNum, settingStr } from './settings.js';
import { oneShotTarget } from './backends/index.js';
import { isObjectivesPlaceholder } from './global-digest.js';
import {
  BackgroundCallWithdrawnError,
  backgroundCallAllowed,
  countedOneShot,
  type ModelCallRequester,
  type NightlyJobClock,
} from './background-model-calls.js';
import {
  catchUpDue,
  holdNightlyJob,
  markPassAttempt,
  markPassSucceeded,
} from './nightly-passes.js';
import { recentlyWorkedProjects } from './recent-project-work.js';

// Anti-hang guards (oneShotPrompt is not a tracked mission → no
// reaper). The opportunity runs a web research loop → longer.
const TICK_MS = 30 * 60_000;


const INSTRUCTIONS_FILE = join(GLOBAL_MEMORY_DIR, 'dream-instructions.md');
const CONFIG_FILE = join(GLOBAL_MEMORY_DIR, 'dream-config.json');

const INSTRUCTIONS_TEMPLATE = `# Dreaming directives

<!-- Read EVERY night (and editable from the Dreams tab). Steers the CONTENT of
     the agent's dreams: current focus, angles to dig into, what to avoid. The
     JSON output format stays fixed — you steer the substance, not the plumbing.
     Empty sections, or sections left in (parentheses), are ignored. -->

## General
(directives applied to BOTH phases — e.g. "this month, focus on this market; avoid that topic")

## Improvements
(specific to improving existing projects — e.g. "favour moves doable within 2 weeks")

## Opportunities
(specific to hunting opportunities — e.g. "explore this niche, ignore that sector")
`;
const OBJECTIVES_FILE = join(GLOBAL_MEMORY_DIR, 'objectives.md');
const INDEX_CAP = 2800;
const IDEAS_CAP = 2500;

type Cand = { title: string; body: string; rationale?: string; effort?: string; conviction?: number; sources?: string[]; project?: string };

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The agent and model a thinking job asks (the dreaming's own settings); also used by the release-notes review. */
export function baseCfg(): { name: string; cfg: AgentConfig } {
  // No agent named: the main agent dreams, whatever its owner called it.
  const name = settingStr('TIMON_DREAM_AGENT') || mainAgentName() || '';
  let cfg: AgentConfig;
  try { cfg = loadConfig(name); } catch { cfg = {}; }
  return { name, cfg: { ...cfg, ...oneShotTarget(settingStr('TIMON_DREAM_MODEL')) } };
}

/** The person's objectives grid, or "(not filled in)"; also shown to the release-notes review. */
export function readObjectives(): string {
  try {
    if (!existsSync(OBJECTIVES_FILE)) return '(not filled in)';
    const b = readFileSync(OBJECTIVES_FILE, 'utf8').replace(/<!--[\s\S]*?-->/g, '').trim();
    return b && !isObjectivesPlaceholder(b) ? b : '(not filled in)';
  } catch { return '(not filled in)'; }
}

function readBrainIndex(slug: string): string {
  try {
    const root = configuredVaultRoot();
    if (!root) return '(vault not configured)';
    const p = join(root, 'wiki', 'projects', slug, '_index.md');
    if (!existsSync(p)) return '(no vault note)';
    const raw = readFileSync(p, 'utf8');
    return raw.length > INDEX_CAP ? raw.slice(0, INDEX_CAP) + '\n… [truncated]' : raw;
  } catch { return '(no vault note)'; }
}

/** Concatenates titles + first paragraphs of the `wiki/idees` notes, capped. */
function readIdeasFolder(): string {
  try {
    const root = configuredVaultRoot();
    if (!root) return '(vault not configured)';
    const IDEAS_DIR = join(root, 'wiki', 'idees');
    if (!existsSync(IDEAS_DIR)) return '(ideas folder empty or missing)';
    const files = readdirSync(IDEAS_DIR).filter((f) => f.endsWith('.md') && !f.startsWith('_'));
    if (!files.length) return '(ideas folder empty)';
    const chunks: string[] = [];
    let total = 0;
    for (const f of files) {
      try {
        const raw = readFileSync(join(IDEAS_DIR, f), 'utf8').replace(/^---\s*\n[\s\S]*?\n---\s*\n/, '');
        const excerpt = raw.replace(/\s+/g, ' ').trim().slice(0, 280);
        const entry = `- **${f.replace(/\.md$/, '')}** : ${excerpt}`;
        if (total + entry.length > IDEAS_CAP) break;
        chunks.push(entry);
        total += entry.length;
      } catch { /* skip */ }
    }
    return chunks.length ? chunks.join('\n') : '(ideas folder empty)';
  } catch { return '(ideas folder unreadable)'; }
}

function priority(r: ProjectRow): number {
  return Math.round(((r.revenue_potential ?? 0) * (r.progress ?? 0)) / 100);
}

const RATIONALE_MAX = 1200;

/**
 * The text within `max` characters, ended where a reader would end it: at the last finished sentence,
 * or at the last whole word with an ellipsis when no sentence ends in the second half.
 */
export function endAtSentence(text: string, max: number): string {
  const whole = text.trim();
  if (whole.length <= max) return whole;
  let end = 0;
  // A stop ends a sentence only before a blank: "4.5" and "app.ts" are no end.
  for (const m of whole.slice(0, max + 1).matchAll(/[.!?…]["'\u00bb\u201d)\]]*(?=\s)/g)) end = m.index + m[0].length;
  if (end >= max / 2) return whole.slice(0, end);
  const cut = whole.slice(0, max);
  const blank = cut.search(/\s\S*$/);
  return `${(blank > 0 ? cut.slice(0, blank) : cut.slice(0, max - 1)).trimEnd()}…`;
}

function parseCands(out: string, max: number): Cand[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(out);
  const body = (fenced ? fenced[1]! : out).trim();
  const s = body.indexOf('['); const e = body.lastIndexOf(']');
  if (s < 0 || e < s) return [];
  let arr: unknown;
  try { arr = JSON.parse(body.slice(s, e + 1)); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  const out2: Cand[] = [];
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const o = it as Record<string, unknown>;
    const title = typeof o.title === 'string' ? o.title.trim() : '';
    const text = typeof o.body === 'string' ? o.body.trim() : '';
    if (!title || !text) continue;
    out2.push({
      title: title.slice(0, 160),
      body: text.slice(0, 1200),
      rationale: typeof o.rationale === 'string' ? endAtSentence(o.rationale, RATIONALE_MAX) : undefined,
      effort: typeof o.effort === 'string' && /^[SML]$/i.test(o.effort.trim()) ? o.effort.trim().toUpperCase() : undefined,
      conviction: typeof o.conviction === 'number' ? Math.max(0, Math.min(100, Math.round(o.conviction))) : undefined,
      sources: Array.isArray(o.sources) ? (o.sources.filter((u) => typeof u === 'string') as string[]).slice(0, 6) : undefined,
      project: typeof o.project === 'string' ? o.project.trim().slice(0, 60) : undefined,
    });
    if (out2.length >= max) break;
  }
  return out2;
}

const IMPROVE_SYSTEM = `You are the user's strategic advisor (their ultimate goal is described in their objectives grid). This is your nightly "dreaming" phase: you think hard about ONE project to propose its next highest-leverage moves towards their objectives.

You are given: the user's objectives grid, the project sheet (vault note + revenue/progress score + curated rules/pitfalls), and the list of ideas ALREADY proposed (do NOT repeat them).

Propose 1 to ${settingNum('TIMON_DREAM_IMPROVE_PER_PROJECT')} CONCRETE, actionable improvement axes that bring the project closer to its objectives. No generalities ("improve the UX"): precise moves ("add the Stripe paywall on X to monetise the current Y users"). Each axis must pass your own anti-dispersion test: does it serve the ultimate goal, is it worth the cost? If nothing new deserves proposing, answer "[]".

Write the texts in the language the objectives are written in.

Answer ONLY with a JSON array, nothing else:
[{"title":"short title","body":"the what + the how, concrete","rationale":"why it brings them closer to their objectives","effort":"S|M|L","conviction":0-100}]`;

const OPP_SYSTEM = `You are the user's strategic advisor (their ultimate goal is described in their objectives grid). This is your nightly EXPLORATION "dreaming" phase: you hunt for NEW opportunities aligned with their objectives.

You are given: their objectives, their vault ideas folder, and the opportunities ALREADY proposed (do NOT repeat them). You can and MUST use the web (WebSearch/WebFetch) to rely on real signals (trends, niches, tools, market demand) — not just introspection. Cite your sources.

Propose up to ${settingNum('TIMON_DREAM_OPP_MAX')} opportunities. Each one: a precise and plausible vein, aligned with the ultimate goal, with a realistic first step. Stay DISCIPLINED (you are the anti-dispersion agent): prefer 2 solid tracks to ${settingNum('TIMON_DREAM_OPP_MAX')} hazy ones. If nothing new, answer "[]".

Write the texts in the language the objectives are written in.

Answer ONLY with a JSON array, nothing else:
[{"title":"short title","body":"the vein + the concrete first step","rationale":"why it is aligned with their objectives","effort":"S|M|L","conviction":0-100,"project":"suggested slug or name","sources":["url"]}]`;

function knownBlock(titles: string[]): string {
  if (!titles.length) return '';
  return `\n\n# Already proposed — do NOT repeat:\n${titles.slice(0, 40).map((t) => `- ${t}`).join('\n')}`;
}

// ── Custom directives (hot-editable, file or Dreams tab) ──
/** Creates the dream-instructions.md template if it does not exist. Called at boot. */
export function seedDreamInstructions(): void {
  try {
    if (existsSync(INSTRUCTIONS_FILE)) return;
    mkdirSync(GLOBAL_MEMORY_DIR, { recursive: true });
    writeFileSync(INSTRUCTIONS_FILE, INSTRUCTIONS_TEMPLATE);
  } catch { /* best-effort */ }
}
/** Raw read of the file (for the UI editor). */
export function readDreamInstructionsRaw(): string {
  try { return existsSync(INSTRUCTIONS_FILE) ? readFileSync(INSTRUCTIONS_FILE, 'utf8') : INSTRUCTIONS_TEMPLATE; }
  catch { return INSTRUCTIONS_TEMPLATE; }
}
/** Write (from the UI editor). */
export function writeDreamInstructions(text: string): void {
  mkdirSync(GLOBAL_MEMORY_DIR, { recursive: true });
  writeFileSync(INSTRUCTIONS_FILE, text);
}

/** ON/OFF toggle of dreaming, persistent and read EVERY night (runtime, without
 *  restart) — e.g. disable it during holidays so as not to pile up
 *  leads to handle. Default: enabled (missing file → true). */
export function isDreamEnabled(): boolean {
  try {
    if (!existsSync(CONFIG_FILE)) return true;
    return JSON.parse(readFileSync(CONFIG_FILE, 'utf8')).enabled !== false;
  } catch { return true; }
}
export function setDreamEnabled(enabled: boolean): void {
  mkdirSync(GLOBAL_MEMORY_DIR, { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify({ enabled }, null, 2));
}
/** A section content is "real" if it is neither empty nor a placeholder in (parentheses). */
function realSection(s: string): string {
  const t = s.replace(/<!--[\s\S]*?-->/g, '').trim();
  return !t || /^\(.*\)$/s.test(t) ? '' : t;
}
/** Parses the file into {general, improve, opportunity}. Tolerates missing sections. */
function parseInstructions(): { general: string; improve: string; opportunity: string } {
  const raw = readDreamInstructionsRaw().replace(/<!--[\s\S]*?-->/g, '');
  const out = { general: '', improve: '', opportunity: '' };
  // Split on ## headings; what precedes the 1st heading = general.
  const parts = raw.split(/^##\s+/m);
  const preamble = parts.shift() ?? '';
  out.general = realSection(preamble.replace(/^#\s+.*$/m, ''));
  for (const part of parts) {
    const nl = part.indexOf('\n');
    const head = (nl < 0 ? part : part.slice(0, nl)).toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').trim();
    const content = realSection(nl < 0 ? '' : part.slice(nl + 1));
    if (!content) continue;
    if (head.startsWith('general')) out.general = [out.general, content].filter(Boolean).join('\n\n');
    else if (head.startsWith('amelior') || head.startsWith('improve')) out.improve = content;
    else if (head.startsWith('opportun')) out.opportunity = content;
  }
  return out;
}
/** Appends the user's directives block to a phase's system prompt. */
function withCustom(base: string, phase: 'improve' | 'opportunity'): string {
  const ins = parseInstructions();
  const blocks = [ins.general, phase === 'improve' ? ins.improve : ins.opportunity].filter(Boolean);
  if (!blocks.length) return base;
  return base +
    `\n\n# THE USER'S CUSTOM DIRECTIVES — they OVERRIDE the general instructions above, BUT you MUST keep the requested JSON output format strictly.\n${blocks.join('\n\n')}`;
}

/** What one phase of a pass did. `skipped` says why no call was made; it is null once a call was. */
export type DreamPhaseResult = {
  skipped: null | 'not_allowed' | 'no_recent_work' | 'objectives_missing' | 'disabled';
  /** How the projects were chosen: by score, or by work done in the last 7 days. */
  basis: 'priority' | 'recent_work' | null;
  /** Calls started (answered or failed), failed ones among them. */
  calls: number;
  failed: number;
  proposals: number;
  /** Projects that got at least one proposal (improve phase only). */
  projects: number;
  /** Projects chosen to think about (improve phase only). */
  planned: number;
};

export type DreamPassControl = {
  requestedBy?: ModelCallRequester;
  /** Asked between two calls: true ends the pass before the next one. */
  stopped?: () => boolean;
  /** Pause between two calls; the setting when absent. */
  spacingMs?: number;
};

export type DreamOutcome = {
  /** Another pass of the job was running: nothing was done. */
  busy: boolean;
  improve: DreamPhaseResult;
  opportunity: DreamPhaseResult;
  /** The pass ended before it was done because `stopped` said so. */
  stoppedEarly: boolean;
};

const emptyPhase = (skipped: DreamPhaseResult['skipped'] = null, basis: DreamPhaseResult['basis'] = null): DreamPhaseResult =>
  ({ skipped, basis, calls: 0, failed: 0, proposals: 0, projects: 0, planned: 0 });

/**
 * The projects to think about: the ones that reach the minimum priority; when none does (no score was
 * ever set), the ones worked on in the last 7 days, never more than TIMON_DREAM_IMPROVE_TOP_N.
 */
export function chooseImproveProjects(now: number = Date.now()): { projects: ProjectRow[]; basis: 'priority' | 'recent_work' | null } {
  const top = settingNum('TIMON_DREAM_IMPROVE_TOP_N');
  const rows = dbApi.listProjectRows().filter((r) => (r.status ?? 'active') === 'active');
  const scored = rows
    .filter((r) => priority(r) >= settingNum('TIMON_DREAM_MIN_PRIORITY'))
    .sort((a, b) => priority(b) - priority(a))
    .slice(0, top);
  if (scored.length) return { projects: scored, basis: 'priority' };
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const recent = recentlyWorkedProjects(now)
    .map((w) => bySlug.get(w.slug))
    .filter((r): r is ProjectRow => r !== undefined)
    .slice(0, top);
  return recent.length ? { projects: recent, basis: 'recent_work' } : { projects: [], basis: null };
}

async function dreamImprove(runId: string, control: DreamPassControl): Promise<DreamPhaseResult> {
  const requestedBy = control.requestedBy ?? 'background';
  const objectives = readObjectives();
  const { projects, basis } = chooseImproveProjects();
  if (!projects.length) { console.log('[dream] improve: no eligible project'); return emptyPhase('no_recent_work'); }
  const result = { ...emptyPhase(null, basis), planned: projects.length };
  const spacing = control.spacingMs ?? settingNum('TIMON_DREAM_SPACING_MS');
  const { name, cfg } = baseCfg();
  for (const [i, p] of projects.entries()) {
    if (control.stopped?.()) break;
    const known = dbApi.recentDreamTitles('improve', settingNum('TIMON_DREAM_DEDUP_DAYS'), p.slug).map(norm);
    const rules = dbApi.listRules({ scope: 'project', project: p.slug }).slice(0, 12).map((r) => `- ${r.text}`).join('\n') || '(none)';
    const pitfalls = dbApi.recentPitfalls(p.slug, 5).map((l) => `- ${l.text}`).join('\n') || '(none)';
    const userMsg =
      `# The user's objectives grid\n${objectives}\n\n` +
      `# Project: ${p.slug} — revenue score ${p.revenue_potential ?? '?'}/100, progress ${p.progress ?? '?'}% (priority ${priority(p)})\n\n` +
      `## Vault note\n${readBrainIndex(p.slug)}\n\n## Curated rules\n${rules}\n\n## Recent pitfalls\n${pitfalls}` +
      knownBlock(dbApi.recentDreamTitles('improve', settingNum('TIMON_DREAM_DEDUP_DAYS'), p.slug));
    // Before every call, not once per pass: the setting may be withdrawn meanwhile.
    if (requestedBy !== 'person' && !backgroundCallAllowed('dream_improve')) {
      if (result.calls === 0) result.skipped = 'not_allowed';
      break;
    }
    let out: string;
    result.calls++;
    try {
      out = await countedOneShot('dream_improve', requestedBy, (beforeLaunch) =>
        oneShotPrompt(name, cfg, userMsg, withCustom(IMPROVE_SYSTEM, 'improve'), undefined, settingNum('TIMON_DREAM_IMPROVE_TIMEOUT_MS'), beforeLaunch));
    }
    catch (err) {
      if (err instanceof BackgroundCallWithdrawnError) {
        // Withdrawn while the call was set up: nothing started, so it is no call and no failure.
        result.calls--;
        if (result.calls === 0) result.skipped = 'not_allowed';
        break;
      }
      result.failed++;
      console.warn(`[dream] improve ${p.slug}: ${(err as Error).message}`);
      if (i < projects.length - 1 && !control.stopped?.()) await delay(spacing);
      continue;
    }
    let added = 0;
    for (const c of parseCands(out, settingNum('TIMON_DREAM_IMPROVE_PER_PROJECT'))) {
      if (known.includes(norm(c.title))) continue;
      known.push(norm(c.title));
      dbApi.insertDreamProposal({ kind: 'improve', project: p.slug, title: c.title, body: c.body, rationale: c.rationale, effort: c.effort, conviction: c.conviction, runId });
      added++;
    }
    result.proposals += added;
    if (added > 0) result.projects++;
    console.log(`[dream] improve ${p.slug}: +${added}`);
    if (i < projects.length - 1 && !control.stopped?.()) await delay(spacing);
  }
  return result;
}

/** True when the ideas text holds at least one note (the empty cases are all written in parentheses). */
function hasIdeas(text: string): boolean {
  return !text.startsWith('(');
}

async function dreamOpportunity(runId: string, control: DreamPassControl): Promise<DreamPhaseResult> {
  const requestedBy = control.requestedBy ?? 'background';
  if (settingNum('TIMON_DREAM_OPP_MAX') <= 0) { console.log('[dream] opportunity: disabled (TIMON_DREAM_OPP_MAX=0)'); return emptyPhase('disabled'); }
  // Business ideas are hunted from the objectives and the ideas folder: with neither there is nothing to go on.
  const objectives = readObjectives();
  const ideas = readIdeasFolder();
  if (objectives === '(not filled in)' && !hasIdeas(ideas)) {
    console.log('[dream] opportunity: no objectives and no ideas, nothing to go on');
    return emptyPhase('objectives_missing');
  }
  if (control.stopped?.()) return emptyPhase();
  if (requestedBy !== 'person' && !backgroundCallAllowed('dream_opportunity')) return emptyPhase('not_allowed');
  const known = dbApi.recentDreamTitles('opportunity', settingNum('TIMON_DREAM_DEDUP_DAYS')).map(norm);
  const userMsg =
    `# Your objectives (ultimate goal)\n${objectives}\n\n` +
    `# Your vault ideas folder (wiki/idees)\n${ideas}` +
    knownBlock(dbApi.recentDreamTitles('opportunity', settingNum('TIMON_DREAM_DEDUP_DAYS')));
  const { name, cfg } = baseCfg();
  const result = emptyPhase();
  let out: string;
  result.calls = 1;
  try {
    out = await countedOneShot('dream_opportunity', requestedBy, (beforeLaunch) =>
      oneShotPrompt(name, cfg, userMsg, withCustom(OPP_SYSTEM, 'opportunity'), ['WebSearch', 'WebFetch'], settingNum('TIMON_DREAM_OPP_TIMEOUT_MS'), beforeLaunch));
  }
  catch (err) {
    if (err instanceof BackgroundCallWithdrawnError) return emptyPhase('not_allowed');
    console.warn(`[dream] opportunity:${(err as Error).message}`);
    result.failed = 1;
    return result;
  }
  for (const c of parseCands(out, settingNum('TIMON_DREAM_OPP_MAX'))) {
    if (known.includes(norm(c.title))) continue;
    known.push(norm(c.title));
    dbApi.insertDreamProposal({ kind: 'opportunity', project: c.project ?? null, title: c.title, body: c.body, rationale: c.rationale, effort: c.effort, conviction: c.conviction, sources: c.sources, runId });
    result.proposals++;
  }
  console.log(`[dream] opportunity: +${result.proposals}`);
  return result;
}

/** Anchor of the "ideas on the Dreams page" note; the review routes close it when the queue is empty. */
export const DREAMS_ANCHOR = '/dreams';

/**
 * Leaves the calm "ideas on the Dreams page" note of a finished pass. Older ones of the same kind
 * are closed first, the "needs you" cards earlier versions raised included: the bell shows the
 * newest only, not one entry per night (live 2026-12-18: an old action card and a new report side by side).
 */
export function postDreamsNote(total: number, improve: number, opportunity: number): void {
  resolveAnchor(DREAMS_ANCHOR);
  resolveAnchor(DREAMS_ANCHOR, 'report');
  dbApi.createNotification({
    id: randomUUID(),
    // A calm note, not a "needs you" card: whether an idea is adopted or built stays the owner's
    // decision, taken on the Dreams page when there is time (the evening adviser never adopts one).
    type: 'report',
    title: `Dreaming: ${total} idea(s) on the Dreams page`,
    body: `${improve} improvement(s) + ${opportunity} opportunity(ies). Nothing is urgent.`,
    anchor: DREAMS_ANCHOR,
    message: daemonMessage('dreams_to_review', { total, improve, opportunity }),
  });
}

/** The card has nothing left to ask once no track is waiting for a decision. */
export function closeDreamsCardIfDone(): void {
  if (dbApi.countActiveDreams() === 0) {
    resolveAnchor(DREAMS_ANCHOR);
    // The calm note a pass leaves (and the action card older passes left) is done with as well.
    resolveAnchor(DREAMS_ANCHOR, 'report');
  }
}

/** A pass did its work: nothing refused it, not every call failed, and nothing cut it short. */
export function dreamPassSucceeded(o: DreamOutcome): boolean {
  if (o.busy || o.stoppedEarly) return false;
  return [o.improve, o.opportunity].every((p) => p.skipped !== 'not_allowed' && !(p.calls > 0 && p.failed === p.calls));
}

/** One pass with its outcome in detail. A background pass never overlaps another pass of the same job. */
export async function runDreamPassDetailed(control: DreamPassControl = {}): Promise<DreamOutcome> {
  const requestedBy = control.requestedBy ?? 'background';
  const release = requestedBy === 'person' ? () => { /* a person's own request is not queued behind a timer */ } : holdNightlyJob('dream');
  if (!release) return { busy: true, improve: emptyPhase(), opportunity: emptyPhase(), stoppedEarly: false };
  try {
    const runId = randomUUID().slice(0, 8);
    console.log(`[dream] nightly pass ${runId} (model ${settingStr('TIMON_DREAM_MODEL')})`);
    const improve = await dreamImprove(runId, control);
    let opportunity = emptyPhase();
    let stoppedEarly = control.stopped?.() === true;
    if (!stoppedEarly) {
      if (improve.calls > 0) await delay(control.spacingMs ?? settingNum('TIMON_DREAM_SPACING_MS'));
      if (control.stopped?.()) stoppedEarly = true;
      else opportunity = await dreamOpportunity(runId, control);
    }
    const total = improve.proposals + opportunity.proposals;
    if (total > 0) postDreamsNote(total, improve.proposals, opportunity.proposals);
    console.log(`[dream] pass ${runId} finished: ${improve.proposals} improve + ${opportunity.proposals} opportunity`);
    const outcome: DreamOutcome = { busy: false, improve, opportunity, stoppedEarly: stoppedEarly || control.stopped?.() === true };
    if (dreamPassSucceeded(outcome)) markPassSucceeded('dream');
    return outcome;
  } finally {
    release();
  }
}

export async function runDreamPass(
  opts: { requestedBy?: ModelCallRequester } = {},
): Promise<{ improve: number; opportunity: number }> {
  const o = await runDreamPassDetailed({ requestedBy: opts.requestedBy });
  return { improve: o.improve.proposals, opportunity: o.opportunity.proposals };
}

export function startDreamer(deps: NightlyJobClock = {}): () => void {
  if (!settingBool('TIMON_DREAM_ENABLED')) { console.log('[dream] disabled (TIMON_DREAM_ENABLED=0)'); return () => { /* nothing was started */ }; }
  const nowFn = deps.now ?? (() => new Date());
  const setInt = deps.setInterval ?? setInterval;
  const clearInt = deps.clearInterval ?? clearInterval;
  const tickMs = deps.tickMs ?? TICK_MS;
  let lastRunDay = '';
  const tick = () => {
    const now = nowFn();
    const day = now.toISOString().slice(0, 10);
    const h = now.getHours();
    if (day === lastRunDay) return;
    const inWindow = h >= settingNum('TIMON_DREAM_HOUR') && h < settingNum('TIMON_DREAM_HOUR') + settingNum('TIMON_DREAM_WINDOW_H');
    // Runtime toggle (e.g. holidays) — read every night, without restart.
    if (inWindow && !isDreamEnabled()) { console.log('[dream] disabled (toggle) — pass skipped'); return; }
    // Outside the night window only the catch-up may start a pass (the PC was off at night).
    if (!inWindow && (!isDreamEnabled() || !catchUpDue('dream', now.getTime(), day, deps.catchUp))) return;
    lastRunDay = day;
    markPassAttempt('dream', day);
    runDreamPass({ requestedBy: 'background' }).catch((err) => console.error(`[dream] pass failed: ${(err as Error).message}`));
  };
  const timer = setInt(tick, tickMs);
  console.log(`[dream] active (window ${settingNum('TIMON_DREAM_HOUR')}h–${settingNum('TIMON_DREAM_HOUR') + settingNum('TIMON_DREAM_WINDOW_H')}h, model ${settingStr('TIMON_DREAM_MODEL')})`);
  return () => clearInt(timer);
}

/** Triggers an immediate pass (test / backfill via endpoint). Person HTTP. */
export async function runDreamNow(): Promise<{ improve: number; opportunity: number }> {
  return runDreamPass({ requestedBy: 'person' });
}
