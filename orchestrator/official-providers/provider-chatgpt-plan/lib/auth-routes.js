// @ts-check
/**
 * Sign-in routes for the ChatGPT Plan provider.
 *
 * POST /login     -> startLogin; returns authorizeUrl only (never tokens)
 * POST /callback  -> completeCallback (paste fallback); body `{ url }`
 * POST /logout    -> logout
 * GET  /status    -> status() (never a token)
 *
 * Only the signed-in person may call them (`ctx.user()`), same guard other
 * plugin routes use.
 *
 * @typedef {{
 *   router: (prefix?: string) => import('@timon-ai/sdk').Router | {
 *     use: (...args: unknown[]) => unknown;
 *     post: (path: string, handler: Function) => unknown;
 *     get: (path: string, handler: Function) => unknown;
 *   };
 *   user: () => { id: string } | undefined;
 * }} AuthRoutesContext
 */

/**
 * @param {AuthRoutesContext} ctx
 * @param {import('@timon-ai/sdk/provider').ProviderOAuthSession} session
 */
export function registerAuthRoutes(ctx, session) {
  const router = ctx.router();

  router.use((_req, res, next) => {
    if (!ctx.user()) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    next();
  });

  router.post('/login', async (_req, res) => {
    try {
      const { authorizeUrl } = await session.startLogin();
      res.json({ authorizeUrl });
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'login failed';
      res.status(500).json({ error: message });
    }
  });

  router.post('/callback', async (req, res) => {
    const url = req?.body && typeof req.body === 'object' ? req.body.url : undefined;
    if (typeof url !== 'string' || url.trim() === '') {
      res.status(400).json({ error: 'expected {"url":"<callback url>"}' });
      return;
    }
    try {
      const status = await session.completeCallback(url);
      res.json({
        state: status.state,
        sub: status.sub,
        expiresAt: status.expiresAt,
        scope: status.scope,
        lastErrorCode: status.lastErrorCode,
      });
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'callback failed';
      res.status(400).json({ error: message });
    }
  });

  router.post('/logout', async (_req, res) => {
    try {
      const result = await session.logout();
      res.json({ remoteConfirmed: result.remoteConfirmed });
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'logout failed';
      res.status(500).json({ error: message });
    }
  });

  router.get('/status', async (_req, res) => {
    try {
      const status = await session.status();
      res.json({
        state: status.state,
        sub: status.sub,
        expiresAt: status.expiresAt,
        scope: status.scope,
        lastErrorCode: status.lastErrorCode,
      });
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'status failed';
      res.status(500).json({ error: message });
    }
  });
}
