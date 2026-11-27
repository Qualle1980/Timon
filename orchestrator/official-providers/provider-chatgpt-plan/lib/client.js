// @ts-check
/**
 * Browser half of the ChatGPT Plan provider: a `settings.provider.section`
 * on this provider's page for sign-in (OAuth via the plugin's own routes).
 *
 * Never renders a token — status and errors show `lastErrorCode` only.
 */
import React from 'react'
import {
  Button,
  Input,
  ProviderSection,
  ProviderSettingRow,
  createTranslator,
  useProviderPage,
} from '@timon/ui'
import {
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_POLL_MAX_MS,
  isLoginInFlight,
  settingValue,
  shouldStopLoginPoll,
  statusKind,
} from './client-logic.js'

const h = React.createElement

const t = createTranslator({
  en: {
    title: 'ChatGPT sign-in',
    account: 'Account',
    signedOut: 'Signed out',
    signedIn: 'Signed in as {sub}',
    needsLogin: 'Needs sign-in again',
    pending: 'Pending verification',
    signIn: 'Sign in with ChatGPT',
    signOut: 'Sign out',
    callbackPlaceholder: 'Paste callback URL',
    callbackSubmit: 'Submit callback',
    enabledOff: 'ChatGPT Plan is off. Turn on “Enable ChatGPT Plan provider” in Settings › Plugins › ChatGPT Plan, then sign in here.',
    backgroundHint: 'Autonomous missions use the ChatGPT plan only when “Allow background use…” is on — find that switch in Settings › Plugins › ChatGPT Plan.',
    lastError: 'Error: {code}',
    busy: 'Working…',
  },
  de: {
    title: 'ChatGPT-Anmeldung',
    account: 'Konto',
    signedOut: 'Abgemeldet',
    signedIn: 'Angemeldet als {sub}',
    needsLogin: 'Erneut anmelden',
    pending: 'Verifizierung ausstehend',
    signIn: 'Mit ChatGPT anmelden',
    signOut: 'Abmelden',
    callbackPlaceholder: 'Callback-URL einfügen', // french-ok: German UI string of the plugin's own de locale
    callbackSubmit: 'Callback senden',
    enabledOff: 'ChatGPT Plan ist aus. Schalten Sie „Enable ChatGPT Plan provider“ unter Einstellungen › Plugins › ChatGPT Plan ein, und melden Sie sich hier an.',
    backgroundHint: 'Autonome Missionen nutzen den ChatGPT-Plan nur, wenn „Allow background use…“ an ist — diesen Schalter finden Sie unter Einstellungen › Plugins › ChatGPT Plan.',
    lastError: 'Fehler: {code}',
    busy: 'Bitte warten…',
  },
})

/**
 * @param {StatusPayload | null} status
 * @returns {string}
 */
function statusLine(status) {
  if (!status) return t('busy')
  const kind = statusKind(status.state)
  if (kind === 'signed_in') return t('signedIn', { sub: status.sub || '—' })
  if (kind === 'needs_login') return t('needsLogin')
  if (kind === 'pending') return t('pending')
  return t('signedOut')
}

/**
 * @typedef {{
 *   state: string;
 *   sub: string | null;
 *   expiresAt: number | null;
 *   scope: string | null;
 *   lastErrorCode: string | null;
 * }} StatusPayload
 */

/**
 * @param {import('@timon-ai/sdk').ClientContext} ctx
 */
function makeSection(ctx) {
  return function ChatgptSignInSection() {
    const page = useProviderPage()
    const [enabled, setEnabled] = React.useState(/** @type {boolean | null} */ (null))
    const [status, setStatus] = React.useState(/** @type {StatusPayload | null} */ (null))
    const [loginOpen, setLoginOpen] = React.useState(false)
    const [seenProgress, setSeenProgress] = React.useState(false)
    const [loginStartedAt, setLoginStartedAt] = React.useState(/** @type {number | null} */ (null))
    const [callbackUrl, setCallbackUrl] = React.useState('')
    const [busy, setBusy] = React.useState(false)
    const [actionError, setActionError] = React.useState(/** @type {string | null} */ (null))

    const loadSettings = React.useCallback(async () => {
      try {
        const payload = await ctx.settings.get()
        setEnabled(settingValue(payload, 'enabled', false) === true)
      } catch {
        setEnabled(false)
      }
    }, [])

    const loadStatus = React.useCallback(async () => {
      try {
        const response = await ctx.api('status')
        if (!response.ok) {
          setStatus(null)
          return null
        }
        const body = /** @type {StatusPayload} */ (await response.json())
        // Never keep anything that looks like a token field.
        const next = {
          state: String(body.state ?? ''),
          sub: typeof body.sub === 'string' ? body.sub : null,
          expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : null,
          scope: typeof body.scope === 'string' ? body.scope : null,
          lastErrorCode: typeof body.lastErrorCode === 'string' ? body.lastErrorCode : null,
        }
        setStatus(next)
        return next
      } catch {
        setStatus(null)
        return null
      }
    }, [])

    React.useEffect(() => {
      void loadSettings()
      void loadStatus()
    }, [loadSettings, loadStatus])

    // Poll every 3 s while a login is open; stop on active / needs_login (after
    // progress) / 10 min.
    React.useEffect(() => {
      if (!loginOpen || loginStartedAt === null) return undefined
      let cancelled = false
      const tick = async () => {
        const next = await loadStatus()
        if (cancelled) return
        const elapsed = Date.now() - loginStartedAt
        const state = next?.state
        const progress = seenProgress || isLoginInFlight(state)
        if (progress && !seenProgress) setSeenProgress(true)
        if (shouldStopLoginPoll(state, elapsed, { requireProgress: true, seenProgress: progress })) {
          setLoginOpen(false)
          setSeenProgress(false)
          setLoginStartedAt(null)
          if (page) void page.refresh()
        }
      }
      void tick()
      const id = setInterval(() => { void tick() }, LOGIN_POLL_INTERVAL_MS)
      const maxId = setTimeout(() => {
        if (!cancelled) {
          setLoginOpen(false)
          setSeenProgress(false)
          setLoginStartedAt(null)
        }
      }, LOGIN_POLL_MAX_MS)
      return () => {
        cancelled = true
        clearInterval(id)
        clearTimeout(maxId)
      }
    }, [loginOpen, loginStartedAt, loadStatus, page, seenProgress])

    if (!page) return null

    const providerOn = enabled === true
    const signedIn = statusKind(status?.state) === 'signed_in'
    const errorCode = actionError || status?.lastErrorCode || null

    const startLogin = async () => {
      setBusy(true)
      setActionError(null)
      try {
        const response = await ctx.api('login', { method: 'POST' })
        const body = await response.json().catch(() => ({}))
        if (!response.ok) {
          setActionError(typeof body.error === 'string' ? body.error : `login_${response.status}`)
          return
        }
        const authorizeUrl = typeof body.authorizeUrl === 'string' ? body.authorizeUrl : ''
        if (!authorizeUrl) {
          setActionError('missing_authorize_url')
          return
        }
        window.open(authorizeUrl, '_blank', 'noopener,noreferrer')
        setSeenProgress(false)
        setLoginStartedAt(Date.now())
        setLoginOpen(true)
      } catch (err) {
        setActionError(err instanceof Error && err.message ? err.message : 'login_failed')
      } finally {
        setBusy(false)
      }
    }

    const submitCallback = async () => {
      const url = callbackUrl.trim()
      if (!url) return
      setBusy(true)
      setActionError(null)
      try {
        const response = await ctx.api('callback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url }),
        })
        const body = await response.json().catch(() => ({}))
        if (!response.ok) {
          setActionError(typeof body.error === 'string' ? body.error : `callback_${response.status}`)
          return
        }
        setCallbackUrl('')
        setStatus({
          state: String(body.state ?? ''),
          sub: typeof body.sub === 'string' ? body.sub : null,
          expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : null,
          scope: typeof body.scope === 'string' ? body.scope : null,
          lastErrorCode: typeof body.lastErrorCode === 'string' ? body.lastErrorCode : null,
        })
        if (body.state === 'active' || body.state === 'needs_login') {
          setLoginOpen(false)
          setSeenProgress(false)
          setLoginStartedAt(null)
        }
        void page.refresh()
      } catch (err) {
        setActionError(err instanceof Error && err.message ? err.message : 'callback_failed')
      } finally {
        setBusy(false)
      }
    }

    const signOut = async () => {
      setBusy(true)
      setActionError(null)
      try {
        const response = await ctx.api('logout', { method: 'POST' })
        if (!response.ok) {
          const body = await response.json().catch(() => ({}))
          setActionError(typeof body.error === 'string' ? body.error : `logout_${response.status}`)
          return
        }
        setLoginOpen(false)
        setSeenProgress(false)
        setLoginStartedAt(null)
        await loadStatus()
        void page.refresh()
      } catch (err) {
        setActionError(err instanceof Error && err.message ? err.message : 'logout_failed')
      } finally {
        setBusy(false)
      }
    }

    const mainAction = !providerOn
      ? null
      : signedIn
        ? h(Button, {
          type: 'button',
          size: 'sm',
          variant: 'outline',
          disabled: busy,
          onClick: () => { void signOut() },
          'data-chatgpt-signout': '',
        }, t('signOut'))
        : h(Button, {
          type: 'button',
          size: 'sm',
          disabled: busy || enabled === null,
          onClick: () => { void startLogin() },
          'data-chatgpt-signin': '',
        }, t('signIn'))

    return h(ProviderSection, {
      title: t('title'),
      description: t('backgroundHint'),
    },
    !providerOn && enabled !== null
      ? h('p', { className: 'm-0 px-3 py-2 text-xs text-muted-foreground', 'data-chatgpt-enabled-off': '' }, t('enabledOff'))
      : null,
    h(ProviderSettingRow, {
      title: t('account'),
      status: h(React.Fragment, null,
        h('span', { 'data-chatgpt-status': status?.state ?? 'unknown' }, statusLine(status)),
        errorCode
          ? h('span', { className: 'mt-0.5 block text-destructive', 'data-chatgpt-error': errorCode }, t('lastError', { code: errorCode }))
          : null),
      action: mainAction,
      // Paste fallback unfolds after "Sign in" starts an attempt (needs that attempt).
      children: providerOn && loginOpen
        ? h('form', {
          className: 'flex flex-col gap-2 sm:flex-row sm:items-center',
          onSubmit: (event) => { event.preventDefault(); void submitCallback() },
          'data-chatgpt-callback': '',
        },
        h(Input, {
          type: 'url',
          value: callbackUrl,
          onChange: (event) => setCallbackUrl(event.target.value),
          placeholder: t('callbackPlaceholder'),
          disabled: busy,
          className: 'h-8 flex-1',
          'aria-label': t('callbackPlaceholder'),
        }),
        h(Button, {
          type: 'submit',
          size: 'sm',
          variant: 'secondary',
          disabled: busy || !callbackUrl.trim(),
        }, t('callbackSubmit')))
        : null,
    }))
  }
}

/** @param {import('@timon-ai/sdk').ClientContext} ctx */
export function apply(ctx) {
  return ctx.slots.register(
    { slot: 'settings.provider.section', key: 'chatgptSignIn', order: 150 },
    makeSection(ctx),
  )
}

export {
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_POLL_MAX_MS,
  isLoginInFlight,
  settingValue,
  shouldStopLoginPoll,
  statusKind,
} from './client-logic.js'
