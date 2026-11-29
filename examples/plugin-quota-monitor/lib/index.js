/**
 * Host half of the quota monitor — reference template for the `usage`
 * capability (§10.15).
 *
 * This plugin used to be a BUNDLED module: a daemon route, an entry in the
 * kernel catalogue, an aggregator in `usage.ts`. It is the same product
 * feature, written entirely against the SDK — which is the whole point: if a
 * community author cannot reproduce a first-party surface, the SDK is
 * incomplete, and nobody notices until they try.
 *
 * Everything below uses only `ctx`: quotas (`ctx.usage`, permission
 * `usage:read`), history (`ctx.storage.kv`, `storage`), thresholds
 * (`ctx.settings`, `settings`) and its own routes (`ctx.router()`).
 */

const HISTORY_PREFIX = 'history:'
const LATEST_PREFIX = 'latest:'
/** One point per backend per quarter hour: enough to draw a week, small
 *  enough that 90 days stay a few thousand rows. */
const BUCKET_MS = 15 * 60_000
const DAY_MS = 24 * 60 * 60_000

export const name = 'quota-monitor'

/** Highest real utilisation across every window and the credit pool. `null`
 *  when nothing is known — never 0, which would read as "plenty left". */
export function usageRisk(usage) {
  if (!usage) return null
  const values = Object.values(usage.windows ?? {})
    .filter((window) => window && Number.isFinite(window.utilization))
    .map((window) => window.utilization)
  if (usage.extra?.is_enabled && Number.isFinite(usage.extra.utilization)) values.push(usage.extra.utilization)
  return values.length ? Math.max(...values) : null
}

/** Where a row's readings are stored: a shared row under its source too, so a
 *  row pointed at another account later starts afresh and never hands the old
 *  account's last reading or trend to the new one's viewers. */
export function storageRow(entry) {
  return entry.sharedWith ? `${entry.backend}@${entry.sharedWith}` : entry.backend
}

/** A transient probe failure must not erase the last trustworthy reading. */
export async function preserveLastUsage(ctx, entry, at) {
  const risk = usageRisk(entry.usage)
  const key = `${LATEST_PREFIX}${storageRow(entry)}`
  if (entry.available && risk !== null) {
    // The provider's read time when it says one (a cached reading keeps the
    // time it was read): a stale entry later shows when the figures were
    // true, not when the monitor last collected them.
    // A storage failure never costs the reading just taken (nor the others in /all).
    // An older reading (the server's stand-in while a probe runs) never
    // overwrites a newer one stored meanwhile, nor goes into the trend again.
    const readAt = readTime(entry) ?? at
    const previous = await ctx.storage.kv.get(key).catch(() => undefined)
    const older = typeof previous?.at === 'number' && previous.at > readAt
    if (!older) await ctx.storage.kv.set(key, { at: readAt, usage: entry.usage, risk }).catch(() => undefined)
    return { ...entry, risk, state: 'available', stale: false, ...(older ? { superseded: true } : {}) }
  }
  if (entry.error) {
    const previous = await ctx.storage.kv.get(key).catch(() => undefined)
    if (previous && typeof previous.at === 'number' && previous.usage && typeof previous.risk === 'number') {
      return {
        ...entry,
        usage: previous.usage,
        risk: previous.risk,
        state: 'stale',
        stale: true,
        staleAt: previous.at,
      }
    }
  }
  return {
    ...entry,
    risk,
    state: entry.available ? 'available'
      : entry.connected === false ? 'disconnected'
      // The pool is read through another backend that is not here. Not
      // "disconnected": no sign-in brings it back, and the polling of every
      // other entry must go on.
      : entry.reason === 'usage_source_unavailable' ? 'source_unavailable'
      // The probe outlasted the bulk wait and is still filling its cache: the
      // next poll has the figures. Not an outage.
      : entry.reason === 'usage_still_measuring' ? 'measuring'
      : entry.error ? 'unavailable' : 'unsupported',
    stale: false,
  }
}

/** Epoch ms of the reading an entry carries (`readAt` of a shared entry, else
 *  the probe's `read_at`), or null when it names none. */
function readTime(entry) {
  const value = Date.parse(entry.readAt ?? entry.usage?.read_at ?? '')
  return Number.isFinite(value) ? value : null
}

/** Keep polling while a probe can still change. A missing CLI session will
 *  not appear by retrying: stop as soon as any visible entry is disconnected,
 *  even when another backend is only unsupported. The browser half applies
 *  the same rule (it cannot import this file: the client is served as a
 *  single module). */
export function quotaShouldKeepPolling(entries) {
  // A gauge still measuring is about to have figures, whatever another row says.
  if (entries.some((entry) => entry.state === 'measuring')) return true
  return !entries.some((entry) => entry.state === 'disconnected')
}

function readSettings(ctx) {
  const number = (key, fallback, min, max) => {
    const value = Number(ctx.settings.get(key))
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback
  }
  const warningAt = number('warningAt', 70, 1, 99)
  const criticalAt = number('criticalAt', 90, 2, 100)
  return {
    // A warning threshold above the critical one would paint everything
    // orange and nothing red: fall back rather than display a lie.
    warningAt: warningAt < criticalAt ? warningAt : 70,
    criticalAt: warningAt < criticalAt ? criticalAt : 90,
    historyDays: number('historyDays', 90, 1, 365),
    hidden: String(ctx.settings.get('hiddenBackends') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  }
}

async function recordSnapshot(ctx, entries, at, historyDays) {
  const bucket = Math.floor(at / BUCKET_MS) * BUCKET_MS
  for (const entry of entries) {
    if (entry.risk === null || entry.superseded) continue
    await ctx.storage.kv.set(`${HISTORY_PREFIX}${bucket}:${storageRow(entry)}`, {
      at, backend: entry.backend, row: storageRow(entry), risk: entry.risk,
    })
  }
  const cutoff = at - historyDays * DAY_MS
  for (const row of await ctx.storage.kv.list(HISTORY_PREFIX)) {
    const bucketAt = Number(row.key.slice(HISTORY_PREFIX.length).split(':')[0])
    if (Number.isFinite(bucketAt) && bucketAt < cutoff) await ctx.storage.kv.del(row.key)
  }
}

/** The storage is the plugin's, shared by every user: only the backends the
 *  caller can see right now come out of it, so one user's subscription
 *  accounts never show in another's trend. */
export function historyRows(entries) {
  // Only a row the caller can measure has a trend for them. A shared row whose
  // source they may not see comes back with no figure, no error and no reason
  // (the server names nothing of it), and one whose source is gone with
  // `usage_source_unavailable`: either trend is someone else's account.
  return new Set(entries
    .filter((entry) => entry.reason !== 'usage_source_unavailable'
      && (entry.available || entry.error !== undefined || entry.reason !== undefined))
    .map(storageRow))
}

export async function readHistory(ctx, visible) {
  const points = []
  for (const row of await ctx.storage.kv.list(HISTORY_PREFIX)) {
    const value = row.value
    if (value && typeof value.at === 'number' && typeof value.backend === 'string' && typeof value.risk === 'number'
      // A point stored before rows carried their source has no `row`: a shared
      // row's old trend no longer matches, and stays out.
      && visible.has(typeof value.row === 'string' ? value.row : value.backend)) {
      points.push({ at: value.at, backend: value.backend, risk: value.risk })
    }
  }
  return points.sort((a, b) => a.at - b.at)
}

/** @param {import('@timon-ai/sdk').PluginContext} ctx */
export function apply(ctx) {
  const router = ctx.router()

  // `?refresh=1` comes from the ↻ button only, never from the polling loop:
  // it asks the probes to skip their cache (a stale failure included).
  router.get('/all', async (request, response) => {
    try {
      const settings = readSettings(ctx)
      const collectedAt = Date.now()
      const force = request.query?.refresh === '1'
      const entries = await Promise.all((await ctx.usage.list(force ? { force: true } : undefined))
        .map((entry) => preserveLastUsage(ctx, entry, collectedAt)))
      // The trend is a side matter: a storage failure (a malformed stored point
      // included) never costs the gauges just read.
      await recordSnapshot(ctx, entries, collectedAt, settings.historyDays).catch(() => undefined)
      const visible = entries.filter((entry) => !settings.hidden.includes(entry.backend))
      const riskiest = visible.filter((entry) => entry.risk !== null).sort((a, b) => b.risk - a.risk)[0]
      // The history comes along: a second request would measure every backend
      // again and hold the ready gauges back behind a slow one.
      // A failed history read never costs the gauges already read: the answer
      // goes out without it (the widget keeps the trend it has).
      const history = await readHistory(ctx, historyRows(entries))
        .then((points) => ({ retentionDays: settings.historyDays, points }), () => undefined)
      response.json({
        collectedAt,
        history,
        entries: visible,
        highestRisk: riskiest ? { backend: riskiest.backend, utilization: riskiest.risk } : null,
        thresholds: { warning: settings.warningAt, critical: settings.criticalAt },
      })
    } catch (error) {
      response.status(503).json({ error: String(error && error.message ? error.message : error) })
    }
  })

  router.get('/history', async (_request, response) => {
    const settings = readSettings(ctx)
    response.json({ retentionDays: settings.historyDays, points: await readHistory(ctx, historyRows(await ctx.usage.list())) })
  })

  /** Providers to offer in the settings pane, with what is hidden today. */
  router.get('/providers', async (_request, response) => {
    const settings = readSettings(ctx)
    response.json({
      providers: (await ctx.usage.list()).map((entry) => ({
        id: entry.backend,
        label: entry.label,
        vendor: entry.vendor,
        measurable: entry.available || Boolean(entry.error),
      })),
      settings: {
        hiddenBackends: settings.hidden,
        warningAt: settings.warningAt,
        criticalAt: settings.criticalAt,
      },
    })
  })
}
