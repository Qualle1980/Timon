/**
 * "Remember at once", the part that does not depend on the model: when a person answers a card of
 * the General's mission, or decides one of its plans, Timon writes the note into the vault inbox
 * itself (`rememberNote`, a new file only).
 *
 * Nothing here may fail the answer it follows: every entry point catches and logs. Each card and
 * each plan decision is stored once (a ledger under `<TIMON_HOME>/vault/`). Without a configured
 * vault nothing is stored: there is no other store that is safe to write (an agent's identity docs
 * are sent to the model as instructions, so a card's text must never be appended there).
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isGeneralConversation } from './general-conversation.js';
import { VAULT_DIR } from './paths.js';
import { formatAskAnswer, type PermissionDecision } from './permissions.js';
import type { QuestionActor } from './question-bus.js';
import { redactText } from './secrets/redact.js';
import { VaultError, configuredVaultRoot } from './vault.js';
import { rememberNote, type RememberedNote } from './vault-remember.js';
import type { Plan } from './general/types.js';
import {
  DETAIL_MAX, cardKey, cardNote, clip, planDecisionKey, planDecisionNote, type RememberDraft,
} from './general/remember.js';

const ledgerFile = (): string => join(VAULT_DIR, 'general-remembered.jsonl');

/** Whether `key` was stored before. Read each time: answers are rare and the file is small. */
function alreadyKept(key: string): boolean {
  let text = '';
  try { text = readFileSync(ledgerFile(), 'utf8'); } catch { return false; }
  return text.split('\n').some((line) => {
    try { return (JSON.parse(line) as { key?: unknown }).key === key; } catch { return false; }
  });
}

/**
 * Stores one note for `key`, once. `draft(false)` is the same note without the quoted request or
 * answer: when the secret scan refuses the full note, the fact that the person decided is still
 * kept, without the text that tripped the scan.
 */
function keep(key: string, draft: (withDetail: boolean) => RememberDraft | null, by: string | null): void {
  try {
    const root = configuredVaultRoot();
    if (!root || alreadyKept(key)) return;
    const full = draft(true);
    if (!full) return;
    let note: RememberedNote;
    try {
      note = rememberNote(root, { ...full, tags: [...full.tags] }, by);
    } catch (err) {
      const bare = err instanceof VaultError && err.code.startsWith('secret') ? draft(false) : null;
      if (!bare) throw err;
      note = rememberNote(root, { ...bare, tags: [...bare.tags] }, by);
    }
    // After the note: a crash in between stores a card twice rather than never.
    mkdirSync(VAULT_DIR, { recursive: true });
    appendFileSync(ledgerFile(), `${JSON.stringify({ key, path: note.path, at: note.created })}\n`);
  } catch (err) {
    // The message of a refusal names the kind of secret, never its value.
    console.warn(`[general-remember] ${key}: not stored (${(err as Error).message})`);
  }
}

/** What the card asked for, masked and bounded; undefined when there is nothing to quote. */
function requestDetail(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object') return undefined;
  const command = (input as { command?: unknown }).command;
  let text: string;
  try { text = typeof command === 'string' ? command : JSON.stringify(input); } catch { return undefined; }
  return text && text !== '{}' ? redactText(clip(text, DETAIL_MAX)) : undefined;
}

/** The card as `resolvePermission` holds it (its `Pending`), the fields a note needs. */
export interface AnsweredGeneralCard {
  readonly id: string;
  readonly mission_id: string;
  readonly tool_name: string;
  readonly input: unknown;
  readonly remembers?: string;
}

/**
 * Called once a card is resolved. Only two answers on a card of a General mission are worth a note
 * (the owner's decision, 2026-12-02):
 * - an answered question of the General (`ask_user`): its questions are the person's decisions,
 *   kept whoever relays the answer (the app or the operator's token), never a plugin's or the
 *   system's;
 * - a standing rule a signed-in person allowed (`always`). A one-off or session allow and a deny
 *   are not kept: they would fill the inbox with what matters only to that turn.
 * `answered` is the button, `final` what the agent got: when they differ (a pasted command, a
 * script changed since the card) nothing was decided.
 */
export function rememberGeneralCard(
  card: AnsweredGeneralCard,
  answered: 'allow' | 'deny' | 'paste',
  final: PermissionDecision,
  resolvedBy: QuestionActor | undefined,
  rememberedScope: 'session' | 'always' | undefined,
  now: Date = new Date(),
): void {
  try {
    if (answered !== final.behavior) return;
    const form = card.tool_name === 'ask_user';
    if (form ? resolvedBy?.kind === 'plugin' || resolvedBy?.kind === 'system' : resolvedBy?.kind !== 'user') return;
    if (!isGeneralConversation(card.mission_id)) return;
    const given = final.behavior === 'allow' && form
      ? (final.updatedInput as { answers?: Record<string, unknown> } | undefined)?.answers ?? {}
      : {};
    const answers = Object.entries(given).map(([question, a]) => ({ question, answer: redactText(formatAskAnswer(a)) }));
    const scope = rememberedScope ?? (final.behavior === 'allow' ? final.scope : undefined);
    if (!form && !(final.behavior === 'allow' && scope === 'always')) return;
    const detail = form ? undefined : requestDetail(card.input);
    keep(cardKey(card.id), (withDetail) => cardNote({
      cardId: card.id,
      missionId: card.mission_id,
      toolName: card.tool_name,
      behavior: final.behavior,
      ...(scope ? { scope } : {}),
      ...(card.remembers && withDetail ? { covers: card.remembers } : {}),
      ...(withDetail ? (detail === undefined ? {} : { detail }) : { detail: null }),
      ...(final.behavior === 'deny' && withDetail ? { reason: final.message } : {}),
      answers,
      at: now,
    }), resolvedBy?.id ?? null);
  } catch (err) {
    console.warn(`[general-remember] card ${card.id}: not stored (${(err as Error).message})`);
  }
}

/**
 * Called once a person's decision on a plan of the General is recorded (`decideAsPerson`). A
 * shadow decision is a trial run and is not kept (the owner's decision, 2026-12-02): only a
 * decision taken while the General is on is.
 */
export function rememberPlanDecision(
  plan: Plan,
  decision: 'approve' | 'reject',
  shadow: boolean,
  userId: string,
  now: Date = new Date(),
): void {
  try {
    if (shadow) return;
    // A goal that trips the secret scan has no shorter form worth keeping: the note is skipped.
    keep(planDecisionKey(plan.id, plan.version, decision), (withDetail) => (withDetail ? planDecisionNote({
      planId: plan.id,
      version: plan.version,
      goal: plan.goal,
      stepTitles: plan.steps.map((s) => s.title),
      decision,
      shadow,
      at: now,
    }) : null), userId);
  } catch (err) {
    console.warn(`[general-remember] plan ${plan.id}: not stored (${(err as Error).message})`);
  }
}
