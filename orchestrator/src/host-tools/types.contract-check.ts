/**
 * Compile-time contract checks for host-tools/types.ts (S0). Nothing here
 * runs: `npx tsc --noEmit -p .` fails if a `@ts-expect-error` below stops
 * being an error, i.e. if the contract was loosened.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types.js';

// Wrong variant caught: `effect` made optional — a tool that does not say
// whether it reads, writes or deletes would then default to nothing and slip
// past the delete rule.
// @ts-expect-error effect is required
export const noEffect: ToolDefinition = {
  name: 'no_effect', version: 1, description: 'x', input: z.strictObject({}), class: 'SAFE',
};

// Wrong variant caught: `effect` typed as string — a typo ('delte') would compile.
export const typoEffect: ToolDefinition = {
  // @ts-expect-error effect is a closed union
  name: 'typo', version: 1, description: 'x', input: z.strictObject({}), class: 'SAFE', effect: 'delte',
};
