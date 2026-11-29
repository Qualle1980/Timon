/**
 * P16d-1 (HTTP) — operator-only routes a mission API token must not reach.
 *
 * A spawned agent holds a per-mission `api_tokens` row (`req.auth.kind ===
 * 'api-token'`, `req.auth.missionId` set). That token carries the launcher's
 * permissions, so without this list a worker could call terminal, sign-in,
 * installer, config, users, setup, vault approval, and other operator surfaces.
 *
 * Closed refuse list (blocklist): a route not listed stays allowed for missions.
 * Paths are normalised before match so trailing slash, double slash, case and
 * encoded slash cannot bypass. Called from the auth middleware after the
 * conversion and General guards, only when `missionId` is set.
 */
import type { Request, Response } from 'express';
import { auditRequest } from './users/audit-actor.js';

/** One operator-only family; the 403 reason names this string. */
export type OperatorRouteCategory =
  | 'terminal'
  | 'account-sign-in'
  | 'plugin-installer'
  | 'deploy-hooks'
  | 'config-settings'
  | 'users-invitations'
  | 'setup-onboarding'
  | 'vault-secrets-admin'
  | 'operator-approvals'
  | 'host-tools-write';

type OperatorRoute = {
  category: OperatorRouteCategory;
  method: string;
  /** Matched against the normalised path (no trailing slash, collapsed slashes). */
  path: RegExp;
};

/**
 * OPERATOR-ONLY routes. Grouped by category; each line is a real daemon path
 * from plugins-bundled route modules (`routes*.ts` and `*-routes.ts`).
 */
const OPERATOR_ROUTES: readonly OperatorRoute[] = [
  // --- terminal ---
  { category: 'terminal', method: 'POST', path: /^\/api\/terminal\/open$/ },
  { category: 'terminal', method: 'GET', path: /^\/api\/terminal$/ },
  { category: 'terminal', method: 'GET', path: /^\/api\/terminal\/web$/ },
  { category: 'terminal', method: 'POST', path: /^\/api\/terminal\/web\/sessions$/ },
  { category: 'terminal', method: 'DELETE', path: /^\/api\/terminal\/web\/sessions\/[^/]+$/ },
  { category: 'terminal', method: 'GET', path: /^\/api\/terminal\/web\/sessions\/[^/]+\/ws$/ },

  // --- account sign-in / backend login ---
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/login$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/logout$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/password$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/password-reset$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/password-reset\/resend$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/password-reset\/confirm$/ },
  { category: 'account-sign-in', method: 'PATCH', path: /^\/api\/auth\/profile$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/email$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/email\/confirm$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/email-verification$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/email-verification\/resend$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/email-verification\/confirm$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/auth\/welcome\/done$/ },
  { category: 'account-sign-in', method: 'GET', path: /^\/api\/backends\/host-sign-in\/[^/]+$/ },
  { category: 'account-sign-in', method: 'DELETE', path: /^\/api\/backends\/host-sign-in\/[^/]+$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/backends\/host-sign-in\/[^/]+\/(login|token)$/ },
  { category: 'account-sign-in', method: 'GET', path: /^\/api\/backends\/host-sign-in\/[^/]+\/(login|token)$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/backends\/host-sign-in\/[^/]+\/(login|token)\/code$/ },
  { category: 'account-sign-in', method: 'DELETE', path: /^\/api\/backends\/host-sign-in\/[^/]+\/(login|token)$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/backends\/accounts\/[^/]+\/login$/ },
  { category: 'account-sign-in', method: 'GET', path: /^\/api\/backends\/accounts\/[^/]+\/login$/ },
  { category: 'account-sign-in', method: 'POST', path: /^\/api\/backends\/accounts\/[^/]+\/login\/code$/ },
  { category: 'account-sign-in', method: 'DELETE', path: /^\/api\/backends\/accounts\/[^/]+\/login$/ },

  // --- plugin / package installer ---
  { category: 'plugin-installer', method: 'GET', path: /^\/api\/plugins\/-\/install\/candidates$/ },
  { category: 'plugin-installer', method: 'POST', path: /^\/api\/plugins\/-\/install\/stage$/ },
  { category: 'plugin-installer', method: 'POST', path: /^\/api\/plugins\/-\/install\/upload$/ },
  { category: 'plugin-installer', method: 'POST', path: /^\/api\/plugins\/-\/install\/confirm$/ },
  { category: 'plugin-installer', method: 'DELETE', path: /^\/api\/plugins\/-\/install\/staged\/[^/]+$/ },
  { category: 'plugin-installer', method: 'POST', path: /^\/api\/plugins\/-\/providers\/acp-registry\/install$/ },
  { category: 'plugin-installer', method: 'DELETE', path: /^\/api\/plugins\/-\/providers\/acp-registry\/[^/]+$/ },
  { category: 'plugin-installer', method: 'POST', path: /^\/api\/plugins\/[^/]+\/enabled$/ },
  { category: 'plugin-installer', method: 'POST', path: /^\/api\/admin\/service\/install$/ },

  // --- deploy hooks ---
  { category: 'deploy-hooks', method: 'POST', path: /^\/api\/orchestrator\/self\/restart$/ },
  { category: 'deploy-hooks', method: 'POST', path: /^\/api\/orchestrator\/self\/rebuild$/ },
  { category: 'deploy-hooks', method: 'POST', path: /^\/api\/docker\/[^/]+\/rebuild$/ },
  { category: 'deploy-hooks', method: 'POST', path: /^\/api\/docker\/[^/]+\/[^/]+$/ },

  // --- config / settings writes ---
  { category: 'config-settings', method: 'PUT', path: /^\/api\/settings\/[^/]+$/ },
  { category: 'config-settings', method: 'POST', path: /^\/api\/settings\/resource-memory-preset$/ },
  { category: 'config-settings', method: 'PUT', path: /^\/api\/layout$/ },
  { category: 'config-settings', method: 'DELETE', path: /^\/api\/layout$/ },
  { category: 'config-settings', method: 'PUT', path: /^\/api\/plugins\/-\/developer$/ },
  { category: 'config-settings', method: 'PUT', path: /^\/api\/plugins\/[^/]+\/settings$/ },
  { category: 'config-settings', method: 'PUT', path: /^\/api\/admin\/isolation$/ },
  { category: 'config-settings', method: 'POST', path: /^\/api\/admin\/export$/ },
  { category: 'config-settings', method: 'POST', path: /^\/api\/admin\/service\/session-mode$/ },

  // --- users and invitations ---
  // Not listed: GET/POST /api/users, POST /api/users/first-admin, /api/users/:id/reset-password.
  // The users plugin already answers 404 to any mission token there (the account list is the
  // operator's recovery, daemon token only; plugins-bundled/users/mission-token.test.ts), and
  // that route stays invisible rather than turning into a 403.
  { category: 'users-invitations', method: 'GET', path: /^\/api\/users\/directory$/ },
  { category: 'users-invitations', method: 'PUT', path: /^\/api\/users\/[^/]+\/groups$/ },
  { category: 'users-invitations', method: 'GET', path: /^\/api\/invitations$/ },
  { category: 'users-invitations', method: 'POST', path: /^\/api\/invitations$/ },
  { category: 'users-invitations', method: 'DELETE', path: /^\/api\/invitations\/[^/]+$/ },
  { category: 'users-invitations', method: 'GET', path: /^\/api\/roles$/ },
  { category: 'users-invitations', method: 'POST', path: /^\/api\/roles$/ },
  { category: 'users-invitations', method: 'GET', path: /^\/api\/groups$/ },
  { category: 'users-invitations', method: 'POST', path: /^\/api\/groups$/ },

  // --- setup / onboarding ---
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/auth\/setup-token$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/auth\/setup$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/auth\/setup\/email-code$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/auth\/setup\/email-code\/resend$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/setup$/ },
  { category: 'setup-onboarding', method: 'GET', path: /^\/api\/setup\/resume$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/setup\/resume$/ },
  { category: 'setup-onboarding', method: 'GET', path: /^\/api\/setup\/main-agent$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/setup\/main-agent$/ },
  { category: 'setup-onboarding', method: 'GET', path: /^\/api\/setup\/restart$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/setup\/restart$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/setup\/restart\/skip$/ },
  { category: 'setup-onboarding', method: 'GET', path: /^\/api\/setup\/team$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/setup\/team$/ },
  { category: 'setup-onboarding', method: 'POST', path: /^\/api\/onboarding$/ },
  { category: 'setup-onboarding', method: 'GET', path: /^\/api\/onboarding\/profile$/ },
  { category: 'setup-onboarding', method: 'PUT', path: /^\/api\/onboarding\/profile$/ },
  { category: 'setup-onboarding', method: 'GET', path: /^\/api\/onboarding\/usage-kind$/ },
  { category: 'setup-onboarding', method: 'PUT', path: /^\/api\/onboarding\/usage-kind$/ },

  // --- vault proposal approval and secrets admin ---
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/vault\/proposals\/[^/]+\/approve$/ },
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/vault\/proposals\/[^/]+\/reject$/ },
  { category: 'vault-secrets-admin', method: 'GET', path: /^\/api\/secrets$/ },
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/secrets$/ },
  { category: 'vault-secrets-admin', method: 'GET', path: /^\/api\/secrets\/[^/]+$/ },
  { category: 'vault-secrets-admin', method: 'PUT', path: /^\/api\/secrets\/[^/]+$/ },
  { category: 'vault-secrets-admin', method: 'DELETE', path: /^\/api\/secrets\/[^/]+$/ },
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/secrets\/[^/]+\/reveal$/ },
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/secrets\/[^/]+\/grants$/ },
  { category: 'vault-secrets-admin', method: 'DELETE', path: /^\/api\/secrets\/[^/]+\/grants$/ },
  { category: 'vault-secrets-admin', method: 'GET', path: /^\/api\/secrets\/[^/]+\/access$/ },
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/secrets\/rekey$/ },
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/secrets\/import-env$/ },
  // Not listed: POST /api/secrets/broker/http and /broker/git. A mission USES a credential
  // through them (timon-mcp-catalog http tool, the `timon` git credential helper on push);
  // the broker itself checks the grant. Blocking them breaks every mission with a credential.
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/secrets\/requests\/[^/]+\/provide$/ },
  { category: 'vault-secrets-admin', method: 'POST', path: /^\/api\/secrets\/requests\/[^/]+\/refuse$/ },

  // --- operator approvals (permission cards / approvals decided by the person) ---
  // Not listed: POST /api/permissions/:id/resolve. A mission may withdraw (deny) its own card;
  // the route itself refuses `allow`/`paste` from anyone but a person (mission-token-first-run.test.ts).
  { category: 'operator-approvals', method: 'GET', path: /^\/api\/permissions$/ },
  { category: 'operator-approvals', method: 'POST', path: /^\/api\/triggers\/[^/]+\/approve-script$/ },
  { category: 'operator-approvals', method: 'POST', path: /^\/api\/terminal\/web\/proposals\/[^/]+\/resolve$/ },
  { category: 'operator-approvals', method: 'POST', path: /^\/api\/general\/plans\/[^/]+\/decide$/ },

  // --- host tools that write ---
  { category: 'host-tools-write', method: 'POST', path: /^\/api\/host\/binaries\/recheck$/ },
  { category: 'host-tools-write', method: 'PUT', path: /^\/api\/host\/binaries\/[^/]+$/ },
  { category: 'host-tools-write', method: 'DELETE', path: /^\/api\/host\/binaries\/[^/]+$/ },
  { category: 'host-tools-write', method: 'POST', path: /^\/api\/host\/provider-clis\/check$/ },
  { category: 'host-tools-write', method: 'POST', path: /^\/api\/host\/provider-clis\/[^/]+\/install$/ },
];

/**
 * Collapse path tricks so a blocklist entry cannot be skipped: decode, fold
 * case of the path for matching against lowercase patterns, collapse slashes,
 * strip a trailing slash.
 */
export function normalizeMissionScopePath(path: string): string {
  let p = path.split('?')[0] ?? path;
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep raw when malformed */
  }
  p = p.toLowerCase().replace(/\/+/g, '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * Category name when `method`+`path` is operator-only, otherwise null.
 * Case-insensitive on the method; path is normalised first.
 */
export function missionRouteRefused(method: string, path: string): string | null {
  const m = method.toUpperCase();
  const p = normalizeMissionScopePath(path);
  for (const route of OPERATOR_ROUTES) {
    if (route.method === m && route.path.test(p)) return route.category;
  }
  return null;
}

const MISSION_SCOPE_HINT =
  'Do this from a signed-in session or with the daemon token; a mission token cannot call operator routes.';

/**
 * 403 `mission_scope` when a mission token hits an operator-only route.
 * Returns true when the response has been sent. Same JSON shape as the
 * conversion refusal (`forbidden` body), with code `mission_scope`.
 */
export function rejectOperatorRouteForMission(req: Request, res: Response): boolean {
  const auth = req.auth;
  if (!auth || auth.kind !== 'api-token' || !auth.missionId) return false;
  const category = missionRouteRefused(req.method, req.path);
  if (category === null) return false;
  auditRequest(req, 'authz.denied', 'mission_scope');
  res.status(403).json({
    error: 'forbidden',
    code: 'mission_scope',
    permission: null,
    reason: `a mission token may not call ${category} routes`,
    hint: MISSION_SCOPE_HINT,
    caller: 'mission',
  });
  return true;
}
