/**
 * Whether a vault note is one of the person's confirmed rules, for the note panel's button.
 * The daemon lists the confirmed notes by vault path (`General/Regeln/x.md`); the graph names a
 * note by its path without `.md`, with the host's separator.
 */
import type { VaultProp } from '@/lib/vault-frontmatter';

export type RuleState = 'confirmed' | 'changed' | 'none';
export type ConfirmedList = { notes?: string[]; changed?: string[] };

/** The vault path the confirm routes take, from a graph note id. */
export function notePathOfId(noteId: string): string {
  return `${noteId.replace(/\\/g, '/')}.md`;
}

export function ruleStateOf(path: string, list: ConfirmedList | null): RuleState {
  if (!list?.notes?.includes(path)) return 'none';
  return list.changed?.includes(path) ? 'changed' : 'confirmed';
}

/**
 * The button shows on a note written as a rule (`typ: regel` / `type: rule`) and on any note
 * already confirmed, so a confirmation can always be taken back. Other notes stay uncluttered.
 */
export function showsRuleControl(props: Pick<VaultProp, 'key' | 'values'>[], state: RuleState): boolean {
  if (state !== 'none') return true;
  return props.some((p) => ['typ', 'type'].includes(p.key.toLowerCase())
    && p.values.some((v) => ['regel', 'rule'].includes(v.trim().toLowerCase())));
}
