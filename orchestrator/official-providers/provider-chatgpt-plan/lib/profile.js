// @ts-check
/**
 * Product profile for the ChatGPT Plan provider. No API-key env: inference uses
 * the OAuth access token from `ctx.provider.oauthSession` only.
 */
import { DISPLAY_NAME } from './contract.js';
import { manifestBackend } from './manifest.js';

/** Static model list — never fetched at boot. */
export const CHATGPT_PLAN_MODELS = Object.freeze(['gpt-5', 'gpt-5-mini']);

/** @type {import('@timon-ai/sdk/provider').BackendProfile} */
export const CHATGPT_PLAN_PROFILE = {
  id: 'chatgpt-plan',
  dialect: 'chatgpt-plan',
  label: DISPLAY_NAME,
  vendor: 'OpenAI',
  brand: 'openai', // the ChatGPT logo is OpenAI's mark; 'chatgpt' had no logo (letter pill)
  custom: true,
  // Same ChatGPT pool as Codex: the quota list reuses the Codex probe, no second reader.
  usageFrom: 'codex',
  credentialDirs: manifestBackend('chatgpt-plan').credentialDirs,
  // No vault key and no envFrom: OPENAI_API_KEY must never authorize a turn.
  env: {},
  defaultModel: CHATGPT_PLAN_MODELS[0],
  models: CHATGPT_PLAN_MODELS.map((slug) => ({ slug, label: slug })),
};
