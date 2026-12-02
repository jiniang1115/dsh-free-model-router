/**
 * dsh-free-model-router — a provider plugin that only speaks to free lanes.
 *
 * The premise: a free-model plugin whose free models run out is not a free
 * model plugin. Every quota wall, every rate limit and every regional refusal
 * arrives as "your turn died", even though other free lanes on the same
 * machine were idle. This plugin routes one model name over a *chain* of
 * genuinely keyless lanes, and walks the chain when one of them refuses.
 *
 * What it adds over an existing free-model plugin:
 *
 * - **More lanes.** Pollinations, Kilo and OVHcloud answer without any
 *   credential at all, and 天翼 TeleAgent adds a Chinese cloud channel that
 *   signs as its own desktop client.
 * - **A chain.** One model name, several lanes; the first one that answers
 *   wins, and a spent lane goes to sleep instead of being walked again.
 * - **Honest classification.** A quota wall, a malformed request and a dead
 *   upstream are three different things, and only the first two are worth
 *   another lane.
 *
 * The plugin is deliberately narrow: it carries no account pool, no login
 * flow, no quota dashboard and no updater. It is the routing layer, and it
 * does one thing.
 *
 * @module index.js
 */

import { CHANNELS } from './src/channels.js'
import { FreeRouterAdapter } from './src/adapter.js'
import { FreeRouter, ROUTE, ROUTE_LABEL } from './src/router.js'

/**
 * The credential record names this plugin stores its per-lane credentials
 * under. A lane that needs no credential never touches it.
 */
const CREDENTIAL_KEY = 'free-router/lane-credentials'

export const name = 'dsh-free-model-router'

export const inject = ['llm']

/** The Host route the settings page reads. */
const HOST_ROUTE = '/_dsh/free-model-router'

/**
 * The page's dictionary, served with the status.
 *
 * The Host picks the language from the request's `Accept-Language`, so the
 * page reads in the interface language without carrying a translation of its
 * own.
 */
const DICTIONARY = {
  en: {
    nav: 'Free model router',
    title: 'Free model router',
    subtitle: 'One model name, several keyless free lanes. When a lane runs out of quota, the next one answers.',
    lanes: 'Lanes',
    lane: 'Lane',
    credential: 'Credential',
    models: 'Models',
    state: 'State',
    ready: 'Ready',
    cooling: 'Cooling down',
    exhausted: 'Quota spent',
    unknown: 'Not tried yet',
    lastError: 'Last refusal',
    totalModels: 'models in the catalog',
    anonymous: 'no credential needed',
    account: 'account needed',
    credentialMissing: 'no credential — the lane is skipped',
    credentialPresent: 'configured',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    failed: 'The router did not answer.',
    sticky: 'answered last',
    usage: 'Turns routed',
    success: 'answered',
    failure: 'refused',
  },
  zh: {
    nav: '免费模型路由器',
    title: '免费模型路由器',
    subtitle: '一个模型名，多条免密免费通道。某条通道额度耗尽时，下一条自动接手。',
    lanes: '通道',
    lane: '通道',
    credential: '凭据',
    models: '模型',
    state: '状态',
    ready: '可用',
    cooling: '冷却中',
    exhausted: '额度已尽',
    unknown: '尚未尝试',
    lastError: '最近一次拒绝',
    totalModels: '个模型在目录里',
    anonymous: '无需凭据',
    account: '需要账号',
    credentialMissing: '没有凭据 —— 该通道会被跳过',
    credentialPresent: '已配置',
    refresh: '刷新',
    refreshing: '刷新中…',
    failed: '路由器没有响应。',
    sticky: '上一轮回答的通道',
    usage: '已路由轮次',
    success: '回答成功',
    failure: '被拒绝',
  },
}

/**
 * Pick the dictionary for one request.
 *
 * The host's own convention: the language tag's prefix decides, and anything
 * unrecognised falls back to English.
 */
function dictionaryFor(acceptLanguage) {
  const tag = String(acceptLanguage ?? '').split(',')[0]?.trim().toLowerCase() ?? ''
  const primary = tag.split('-')[0]
  if (primary === 'zh') return DICTIONARY.zh
  return DICTIONARY.en
}

export function apply(ctx, config) {
  const logger = ctx.logger ?? console

  /**
   * Read one lane's credential.
   *
   * The TeleAgent lane needs an account: a token, a device id and an install
   * id, which the user pastes into the settings surface or supplies through
   * the harness credential store. Every other lane answers with no credential
   * at all, so this returns `undefined` for them and the lane is skipped
   * rather than failing the turn.
   */
  async function readLaneCredential(channelId) {
    const credentials = ctx.get?.('credentials')
    if (credentials === undefined) return undefined
    try {
      const record = await credentials.readRecord(`${CREDENTIAL_KEY}/${channelId}`)
      if (record === undefined) return undefined
      const payload = record?.payload
      if (payload === null || typeof payload !== 'object') return undefined
      return payload
    } catch (error) {
      logger.warn?.(`free-router: the credential for ${channelId} could not be read: ${error?.message ?? error}`)
      return undefined
    }
  }

  /**
   * Resolve a user image into a data URL the wire can carry.
   *
   * The harness owns the attachment bytes; this asks for them through the
   * service rather than reading the file, so a sandboxed host still works.
   */
  function resolveImage(attachment) {
    if (attachment === undefined || attachment === null) return undefined
    const attachments = ctx.get?.('attachments')
    if (attachments === undefined) return undefined
    const ref = attachment?.attachmentId ?? attachment
    if (ref === undefined) return undefined
    try {
      const target = attachments.readImage
      if (typeof target !== 'function') return undefined
      // The attachment service is async; the wire wants a URL now. The
      // adapter's own image path resolves this before the body is built, so
      // the promise is what is returned here and the lane awaits it.
      return Promise.resolve(target.call(attachments, ref)).then(stored => {
        const bytes = stored?.bytes
        if (bytes === undefined || bytes === null) return undefined
        const mediaType = stored?.mediaType ?? attachment?.mediaType ?? 'image/png'
        const base64 = Buffer.from(bytes).toString('base64')
        return `data:${mediaType};base64,${base64}`
      })
    } catch {
      return undefined
    }
  }

  const router = new FreeRouter({
    channels: CHANNELS,
    readCredential: readLaneCredential,
    log: message => logger.info?.(message),
  })

  const adapter = new FreeRouterAdapter({ router, resolveImage })

  const registration = ctx.llm.registerAdapter([ROUTE], adapter)
  ctx.llm.registerConfigurableProviders?.([
    {
      provider: ROUTE,
      displayName: ROUTE_LABEL,
      settingsNs: ctx.fiber?.entry?.options?.id ?? name,
      settingsPath: [],
    },
  ])

  /**
   * Offer model discovery for the settings namespace this plugin owns.
   *
   * The discovery answers what the lanes advertise right now, so the picker
   * can show the live roster rather than the shipped one.
   */
  ctx.llm.registerModelDiscovery?.(ctx.fiber?.entry?.options?.id ?? name, async (_request, signal) => {
    const rows = []
    for (const channel of router.channels) {
      const listing = await router.listModels(channel, signal)
      if (listing.ok === false) continue
      for (const id of listing.ids) {
        const row = router.rowFor(id)
        if (row === null) continue
        rows.push({
          id: row.id,
          name: row.name ?? row.id,
          contextWindow: row.contextWindow,
          maxTokens: row.maxOutput,
          inputModalities: row.vision === true ? ['text', 'image'] : ['text'],
        })
      }
    }
    // Deduplicate: one model id is one row, however many lanes serve it.
    const seen = new Set()
    return rows.filter(row => {
      if (seen.has(row.id)) return false
      seen.add(row.id)
      return true
    })
  })

  /**
   * The settings page's one route: what the router is doing right now.
   *
   * The page is same-origin, so the request is checked against the host's
   * own admission rule — a route that answered any origin would let a page
   * in the user's browser read the lane table.
   */
  const webServer = ctx.get?.('webServer')
  const connection = ctx.get?.('connection')
  if (webServer !== undefined) {
    const register = () => webServer.register({
      kind: 'exact',
      path: `${HOST_ROUTE}/status`,
      handler: async (request, response) => {
        const send = (status, payload) => {
          const text = JSON.stringify(payload)
          response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          response.end(text)
        }
        try {
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            send(405, { ok: false, error: 'method not allowed' })
            return
          }
          // Same-origin only. The host's admission rule is the authority on
          // what counts as same-origin here.
          if (connection?.requestRejection !== undefined) {
            try {
              if (connection.requestRejection(request) !== undefined) {
                send(403, { ok: false, error: 'cross-origin request refused' })
                return
              }
            } catch {
              send(403, { ok: false, error: 'cross-origin request refused' })
              return
            }
          }
          const report = await router.report(readLaneCredential)
          send(200, {
            ...report,
            locale: dictionaryFor(request.headers['accept-language']),
          })
        } catch (error) {
          logger.warn?.(`free-router: the status route failed: ${error?.message ?? error}`)
          send(500, { ok: false, error: 'the router could not answer' })
        }
      },
    })
    ctx.effect?.(register, 'free-router: the status route')
  }

  logger.info?.(
    `free-router: ${router.catalog.length} models over ${router.channels.length} lanes`
    + ` (${router.channels.filter(channel => channel.auth?.kind === 'none').length} of them need no credential at all)`,
  )

  return () => registration()
}
