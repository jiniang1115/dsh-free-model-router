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

  logger.info?.(
    `free-router: ${router.catalog.length} models over ${router.channels.length} lanes`
    + ` (${router.channels.filter(channel => channel.auth?.kind === 'none').length} of them need no credential at all)`,
  )

  return () => registration()
}
