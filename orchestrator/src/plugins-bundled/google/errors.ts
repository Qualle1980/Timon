/** One error type for everything that can go wrong with Google. The texts never hold a token, a secret or a document's content. */
export type GoogleErrorCode =
  | 'google_not_configured'      // no folder, or the two files cannot be read
  | 'google_relogin'             // the refresh token is no longer valid (invalid_grant): the person signs in again
  | 'google_denied'              // 401 after one renewal, or 403
  | 'google_not_found'
  | 'google_conflict'            // 409 / 412 / a stale revision: somebody changed it
  | 'google_rate_limited'
  | 'google_unavailable'         // a read that failed twice
  | 'google_unknown_outcome'     // a write whose arrival is unclear
  | 'google_too_large'
  | 'google_invalid_response'
  | 'google_bad_request'
  | 'google_backup_failed'       // the copy made before a change could not be saved: nothing was changed
  | 'google_locked';             // the item has other people on it, or is not the person's to change

export class GoogleError extends Error {
  constructor(
    public readonly code: GoogleErrorCode,
    message: string,
    public readonly status?: number,
  ) { super(message); this.name = 'GoogleError'; }
}

/** The HTTP status a route answers with for each code. */
export const ERROR_HTTP: Record<GoogleErrorCode, number> = {
  google_not_configured: 409, google_relogin: 409, google_denied: 403, google_not_found: 404, google_conflict: 409,
  google_rate_limited: 429, google_unavailable: 502, google_unknown_outcome: 502, google_too_large: 502,
  google_invalid_response: 502, google_bad_request: 400, google_backup_failed: 500, google_locked: 409,
};
