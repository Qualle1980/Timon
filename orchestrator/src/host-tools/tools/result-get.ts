/**
 * P14 S1: `tool_result_get` — read a page of an earlier tool result the host
 * stored under a ref (src/context/result-store.ts).
 *
 * Effect `status`: it reads Timon's own store, no file, no git, no model. The
 * mission and its owner come from the daemon (the wiring), never from the
 * input, so a ref of another mission or another owner reads `not_found`.
 * Every refusal is a value (`ok: false`), never a throw.
 */
import { z } from 'zod';
import type { ContextResultStore, ResultPage } from '../../context/result-store.js';
import type { ToolDefinition } from '../types.js';

const toolResultGetInput = z.strictObject({
  ref: z.string().min(1).max(64),
  offset: z.number().int().nonnegative().optional(),
  length: z.number().int().positive().optional(),
});
export type ToolResultGetInput = z.output<typeof toolResultGetInput>;

export const toolResultGetTool: ToolDefinition<typeof toolResultGetInput> = {
  name: 'tool_result_get',
  version: 1,
  description: 'Read a page of an earlier tool result stored under a ref (offset/length in characters, at most 16000 per page). '
    + 'An unknown, foreign or expired ref returns ok:false.',
  input: toolResultGetInput,
  effect: 'status',
  class: 'SAFE',
};

export interface ToolResultGetContext {
  readonly missionId: string;
  readonly ownerUserId: string | null;
  readonly store: Pick<ContextResultStore, 'page'>;
  readonly now?: number;
}

export function toolResultGetEffect(input: ToolResultGetInput, ctx: ToolResultGetContext): ResultPage {
  return ctx.store.page({
    missionId: ctx.missionId,
    ownerUserId: ctx.ownerUserId,
    ref: input.ref,
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.length !== undefined ? { length: input.length } : {}),
    ...(ctx.now !== undefined ? { now: ctx.now } : {}),
  });
}
