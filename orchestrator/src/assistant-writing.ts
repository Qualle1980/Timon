/**
 * "Claudi is writing": the assistant beside Timon runs outside the daemon, so nobody could tell
 * whether it had seen a message until its answer stood there. It says so itself, and its line ends
 * it. In memory only and always with an end: an assistant that dies must not leave it standing.
 */
import { bus } from './bus.js';

export const ASSISTANT_WRITING_MS = 5 * 60_000;

const writingUntil = new Map<string, number>();

/** How much longer the assistant is writing in this conversation, 0 when it is not. */
export function assistantWritingLeft(missionId: string): number {
  const left = (writingUntil.get(missionId) ?? 0) - Date.now();
  if (left <= 0) writingUntil.delete(missionId);
  return Math.max(0, left);
}

export function setAssistantWriting(missionId: string, writing: boolean): void {
  if (!writing && !writingUntil.has(missionId)) return;
  if (writing) writingUntil.set(missionId, Date.now() + ASSISTANT_WRITING_MS);
  else writingUntil.delete(missionId);
  bus.publish({ kind: 'assistant_writing', missionId, leftMs: writing ? ASSISTANT_WRITING_MS : 0 });
}
