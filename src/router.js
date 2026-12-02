/**
 * The router: one model name, many free lanes, and a chain that survives a
 * quota wall.
 *
 * The failure this exists for is not exotic. A quota wall, a rate limit, a
 * regional refusal, an expired credential or a 5xx from one upstream all
 * arrive as "your turn died" — even though three other lanes on this machine
 * were idle and would have answered. The router turns that into a retry the
 * user never sees: the chain is walked in order, and the first candidate that
 * produces output wins the turn.
 *
 * ## The chain is a list of (lane, model) pairs, not a list of lanes
 *
 * A model id is not owned by one lane. `gpt-oss-20b` is served by Pollinations
 * and by OVH; `kilo-auto/free` is served only by Kilo. A chain over lanes
 * alone would walk to a lane that does not serve the model at all and burn a
 * turn on a refusal that says nothing useful. So each step of the chain is a
 * *candidate*: a lane plus the model id to ask it for.
 *
 * ## Three rules make the chain honest rather than a retry storm
 *
 * - **A request-scoped failure stops the chain.** A malformed body or an
 *   unknown model id is refused the same way on every lane, so advancing only
 *   spends another lane's quota to reach the same answer.
 * - **A lane that just refused goes to sleep.** The next turn starts at the
 *   first lane that is awake, so a spent lane is not walked over and over
 *   inside one minute.
 * - **The chain is sticky.** Once a lane answers, the next turn tries it
 *   first. A strict rotation would defeat prompt caching on every provider in
 *   the chain, and a chain that rotates for its own sake spreads a single
 *   conversation's cache across every lane it owns.
 *
 * @module src/router.js
 */

import { CHANNELS, chatEndpoint, modelsEndpoint, modelsOf } from './channels.js'
import { CODE, RoutedError, classify, shouldAdvance } from './classify.js'
import { getJson, postStreamed } from './http.js'
import { applyChatChunk, applyMessagesChunk, BlockSink } from './stream.js'
import { toChatMessages, toToolDefs, repairToolPairing } from './messages.js'
import { buildHeaders as buildTeleagentHeaders } from './teleagent.js'

/** The provider route this plugin registers. */
export const ROUTE = 'free-router'

/** The group heading the picker shows. */
export const ROUTE_LABEL = 'Free model router'

/** The default cooldown a refusal buys. */
const DEFAULT_COOLDOWN_MS = 60_000

/** The wall on a single turn's chain: how many candidates to try. */
const MAX_ATTEMPTS = 8

/**
 * The silence window before a candidate counts as failed.
 *
 * A reasoning model can think for a long time before its first visible token,
 * and the upstream sends nothing at all while it does. Cutting that off at a
 * few seconds would make every reasoning lane look dead — and the chain would
 * walk past the lane that was about to answer. Ninety seconds covers the
 * observed first-token latency of the free lanes while still bounding a turn
 * that is genuinely wedged.
 */
const CHAIN_SILENCE_MS = 90_000

/**
 * One lane's health.
 *
 * `asleepUntil` is the cooldown the last refusal bought. `failures` counts
 * consecutive refusals, which drives the exponential part of the cooldown: a
 * lane that is genuinely down should not be probed every minute.
 */
class LaneState {
  constructor(channel) {
    this.channel = channel
    this.asleepUntil = 0
    this.failures = 0
    this.successes = 0
    this.lastError = null
    this.lastUsedAt = 0
  }

  /** Whether the lane may be tried right now. */
  ready(now = Date.now()) {
    return now >= this.asleepUntil
  }

  /** Record a refusal and put the lane to sleep. */
  fail(verdict, now = Date.now()) {
    this.failures += 1
    this.lastError = verdict
    // The lane's own cooldown grows with consecutive failures, capped so a
    // long outage is not written off for hours.
    const grown = verdict.cooldownMs * Math.min(this.failures, 4)
    this.asleepUntil = now + Math.min(grown, 30 * 60_000)
  }

  /** Record a success and clear the failure streak. */
  succeed(now = Date.now()) {
    this.failures = 0
    this.successes += 1
    this.lastUsedAt = now
    this.asleepUntil = 0
  }

  /**
   * The lane's state, as one word.
   *
   * The states are what a user can act on: a lane that is *cooling* will come
   * back on its own, a lane whose *quota is spent* will not, and a lane that
   * was never tried is simply unknown.
   */
  state(now = Date.now()) {
    if (this.successes > 0 && now >= this.asleepUntil) return 'ready'
    const last = this.lastError
    if (last === null || last === undefined) return 'unknown'
    if (now < this.asleepUntil) {
      // A quota wall or an exhausted credential does not clear by waiting
      // alone, so it says so; a blip does.
      if (last.kind === 'exhausted' || last.kind === 'quota' || last.kind === 'credential') return 'exhausted'
      return 'cooling'
    }
    return 'ready'
  }

  /** How long this lane stays asleep, in seconds. */
  cooldownSeconds(now = Date.now()) {
    return Math.max(0, Math.ceil((this.asleepUntil - now) / 1000))
  }
}

/**
 * The model catalog the picker shows.
 *
 * A model row is *lane-qualified*: the same id on two lanes is one model the
 * router can reach, with the capacity of the best lane that serves it. The
 * route's models therefore read `id` — the bare model id — and the router
 * decides which lane carries it.
 */
export function buildCatalog(channels = CHANNELS) {
  const rows = new Map()
  for (const channel of channels) {
    for (const model of modelsOf(channel)) {
      const existing = rows.get(model.id)
      if (existing === undefined) {
        rows.set(model.id, { ...model, channels: [channel.id], substitutes: [...(model.substitutes ?? [])] })
        continue
      }
      existing.channels.push(channel.id)
      // The best lane's capacity wins: a row that under-reports a window
      // pushes the caller's own context into a refusal.
      existing.contextWindow = Math.max(existing.contextWindow ?? 0, model.contextWindow ?? 0)
      existing.maxOutput = Math.max(existing.maxOutput ?? 0, model.maxOutput ?? 0)
      existing.vision = existing.vision === true || model.vision === true
      existing.reasoning = existing.reasoning === true || model.reasoning === true
      // The substitute list is the union of every lane's: a model that one
      // lane calls a substitute of another lane's model is a substitute of it
      // for the router's purposes too.
      for (const id of model.substitutes ?? []) {
        if (!existing.substitutes.includes(id)) existing.substitutes.push(id)
      }
    }
  }
  return [...rows.values()].sort((left, right) => left.id.localeCompare(right.id))
}

/**
 * The router.
 *
 * It owns the lane states, the chain and the turn loop. The harness adapter
 * above it only has to say which model and which messages.
 */
export class FreeRouter {
  /**
   * @param {object} options
   * @param {Array<object>} [options.channels] - the lanes to route over
   * @param {(ref: string) => Promise<string|undefined>} [options.readCredential] - reads a lane's credential
   * @param {(message: string) => void} [options.log]
   */
  constructor({ channels = CHANNELS, readCredential, log } = {}) {
    this.channels = channels
    this.readCredential = readCredential
    this.log = typeof log === 'function' ? log : () => {}
    this.lanes = new Map(channels.map(channel => [channel.id, new LaneState(channel)]))
    this.catalog = buildCatalog(channels)
    /** The candidate that answered last; the next turn tries it first. */
    this.sticky = null
  }

  /** The lanes that serve one model id. */
  lanesFor(model) {
    const wanted = String(model ?? '').trim()
    return this.channels.filter(channel => modelsOf(channel).some(row => row.id === wanted))
  }

  /** The catalog row for one model id. */
  rowFor(model) {
    return this.catalog.find(row => row.id === String(model ?? '').trim()) ?? null
  }

  /**
   * What the router is doing, for the settings page.
   *
   * The page asks the Host rather than reading the router's memory, so what
   * it shows is the live state and not a copy that can drift.
   *
   * @param {(channel: object) => Promise<string|undefined>} [readCredential]
   * @returns {Promise<object>}
   */
  async report(readCredential = this.readCredential) {
    const now = Date.now()
    const lanes = []
    for (const channel of this.channels) {
      const lane = this.lanes.get(channel.id)
      let credential = 'none'
      if (channel.auth?.kind !== 'none') {
        const value = await readCredential?.(channel.id)
        credential = value === undefined || value === null ? 'missing' : 'configured'
      }
      lanes.push({
        id: channel.id,
        name: channel.name,
        state: lane.state(now),
        credential,
        models: modelsOf(channel).length,
        successes: lane.successes,
        failures: lane.failures,
        cooldownSeconds: lane.cooldownSeconds(now),
        sticky: this.sticky?.channel === channel.id,
        lastError: lane.lastError?.message ?? '',
      })
    }
    return {
      ok: true,
      totalModels: this.catalog.length,
      lanes,
    }
  }

  /**
   * The candidate chain for one turn.
   *
   * Each candidate is `{ channel, model }`. The order is:
   *
   * 1. the sticky candidate, if it is still awake;
   * 2. every lane that serves the requested model;
   * 3. the lanes whose **auto-router** serves whatever free model is up, which
   *    stand in for any model — a turn that wanted one model can still be
   *    answered by the auto-router's free pick;
   * 4. every lane that serves one of the model's declared substitutes;
   * 5. the last-resort lanes, which are anonymous but nearly unusable, at the
   *    very end.
   *
   * A lane that is asleep still gets a step: the user asked for a turn, and a
   * refusal from a sleeping lane beats no turn at all.
   */
  chainFor(model) {
    const wanted = String(model ?? '').trim()
    const row = this.rowFor(wanted)
    // A model nobody serves is a request failure, not a routing problem: the
    // caller asked for something that does not exist. Silently answering with
    // a different model would hide that, so the chain stays empty and the
    // turn is refused as the caller's own defect.
    if (row === null || row === undefined) return []
    const substitutes = Array.isArray(row?.substitutes) ? row.substitutes : []
    const direct = this.lanesFor(wanted)
    const alternative = substitutes.flatMap(id => this.lanesFor(id).map(channel => ({ channel, model: id })))
    // The auto-routers are model-agnostic, so they can answer for any id.
    const auto = this.channels
      .filter(channel => Array.isArray(channel.autoModels) && channel.autoModels.length > 0)
      .flatMap(channel => channel.autoModels.map(model => ({ channel, model })))

    const primary = direct.map(channel => ({ channel, model: wanted }))
    const seen = new Set()
    const candidates = []
    for (const candidate of [...primary, ...auto, ...alternative]) {
      const key = `${candidate.channel.id}::${candidate.model}`
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push(candidate)
    }
    if (candidates.length === 0) return []

    // The sticky candidate first, then the rest.
    const stickyIndex = this.sticky === null
      ? -1
      : candidates.findIndex(candidate => candidate.channel.id === this.sticky.channel.id && candidate.model === this.sticky.model)
    const ordered = stickyIndex === -1
      ? candidates
      : [candidates[stickyIndex], ...candidates.filter((_, index) => index !== stickyIndex)]

    // Awake first, asleep last, so a healthy lane is always tried before a
    // spent one.
    const now = Date.now()
    const awake = ordered.filter(candidate => this.lanes.get(candidate.channel.id).ready(now))
    const asleep = ordered.filter(candidate => !this.lanes.get(candidate.channel.id).ready(now))

    // The last-resort lanes go to the very end: their anonymous quota is one
    // request per IP per year, so they are a floor, not a route.
    const lastResort = candidate => candidate.channel.lastResort === true
    return [
      ...awake.filter(candidate => !lastResort(candidate)),
      ...asleep.filter(candidate => !lastResort(candidate)),
      ...awake.filter(lastResort),
      ...asleep.filter(lastResort),
    ]
  }

  /** The headers one lane's requests carry. */
  async headersFor(channel) {
    switch (channel.auth?.kind) {
      case 'none':
        return { accept: 'application/json', 'user-agent': 'dsh-free-model-router' }
      case 'bearer': {
        const token = await this.readCredential?.(channel.id)
        return {
          accept: 'application/json',
          'user-agent': 'dsh-free-model-router',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        }
      }
      default:
        return { accept: 'application/json', 'user-agent': 'dsh-free-model-router' }
    }
  }

  /**
   * The wire headers for one chat turn.
   *
   * @param {object} channel
   * @param {string} bodyText - the exact bytes that will be transmitted
   */
  async chatHeaders(channel, bodyText) {
    if (channel.auth?.kind === 'teleagent') {
      const credential = await this.readCredential?.(channel.id)
      if (credential === undefined || credential === null) {
        throw new RoutedError(`${channel.name} needs a logged-in account before it can serve a turn`, CODE.authorization, { scope: 'account', kind: 'authorization' })
      }
      const path = channel.signPath ?? '/api/v1/chat/completions'
      const url = `${channel.base}${path}`
      return buildTeleagentHeaders({
        credential,
        body: bodyText,
        url,
        path,
        channelKey: channel.channelKey ?? '',
        appVersion: channel.appVersion ?? '2.5.0',
      })
    }
    const base = await this.headersFor(channel)
    return {
      ...base,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    }
  }

  /**
   * Ask one lane what it serves.
   *
   * A lane that does not publish a listing (the signed Chinese channels do
   * not) is reported as reachable with its declared rows — the declared list
   * is the authority there.
   */
  async listModels(channel, signal) {
    const endpoint = modelsEndpoint(channel)
    if (endpoint === null) {
      return { ok: true, ids: modelsOf(channel).map(row => row.id), declared: true }
    }
    try {
      const headers = await this.headersFor(channel)
      const payload = await getJson(endpoint, { headers, signal })
      const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
      const ids = rows.map(row => row?.id ?? row?.name).filter(id => typeof id === 'string' && id !== '')
      return { ok: true, ids, declared: false }
    } catch (error) {
      return { ok: false, error }
    }
  }

  /**
   * Run one turn over the chain.
   *
   * The chain walks in order; each candidate gets its own budget. The first
   * candidate that produces any output wins the turn — a candidate that
   * answers with an empty body is a failure, not an answer, so the chain
   * continues.
   *
   * @param {object} options
   * @param {string} options.model
   * @param {Array<object>} options.messages - the harness messages
   * @param {Array<object>} [options.tools]
   * @param {string} [options.system]
   * @param {number} [options.maxTokens]
   * @param {number} [options.temperature]
   * @param {AbortSignal} [options.signal]
   * @param {(chunk: object) => void} options.emit - one harness chunk
   * @param {(ref: object) => string|undefined} [options.resolveImage]
   */
  async run({ model, messages, tools, system, maxTokens, temperature, signal, emit, resolveImage }) {
    const candidates = this.chainFor(model)
    if (candidates.length === 0) {
      throw new RoutedError(`no free lane serves the model "${model}"`, CODE.client, { scope: 'request', kind: 'request' })
    }
    const warnings = []
    const repaired = repairToolPairing(messages)
    const chatMessages = toChatMessages(repaired, resolveImage, warnings)
    const toolDefs = toToolDefs(tools)
    const systemText = typeof system === 'string' && system !== '' ? system : ''
    if (systemText !== '') {
      const first = chatMessages[0]
      if (first?.role === 'system' && typeof first.content === 'string') first.content = `${systemText}\n\n${first.content}`
      else chatMessages.unshift({ role: 'system', content: systemText })
    }

    const attempts = []
    let lastError = null

    for (const candidate of candidates.slice(0, MAX_ATTEMPTS)) {
      const { channel, model: candidateModel } = candidate
      const lane = this.lanes.get(channel.id)
      // Every candidate the chain walks is recorded, whether it answered or
      // refused: "which lanes did this turn touch" is the first question
      // anyone asks when a free lane misbehaves.
      const record = { channel: channel.id, model: candidateModel, error: null, kind: null, scope: null }
      attempts.push(record)
      const body = {
        model: candidateModel,
        messages: chatMessages,
        stream: true,
        ...(toolDefs.length > 0 ? { tools: toolDefs, tool_choice: 'auto' } : {}),
        ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { max_tokens: Math.trunc(maxTokens) } : {}),
        ...(Number.isFinite(temperature) ? { temperature } : {}),
      }
      // The exact bytes matter: the signed lane hashes them, so the body is
      // serialized once here and transmitted verbatim.
      const bodyText = JSON.stringify(body)

      let headers
      try {
        headers = await this.chatHeaders(channel, bodyText)
      } catch (error) {
        // A lane that cannot even be addressed (no credential) is not a turn
        // failure to report — it is a lane to skip.
        lastError = error
        const verdict = classify({ message: error?.message ?? String(error) })
        lane.fail(verdict, Date.now())
        record.error = error?.message ?? String(error)
        record.kind = verdict.kind
        record.scope = verdict.scope
        continue
      }

      const sink = new BlockSink(chunk => emit(chunk))
      let produced = false
      const onData = payload => {
        let parsed
        try { parsed = JSON.parse(payload) } catch { return }
        // A lane that speaks the Anthropic dialect on an OpenAI-compatible path
        // is recognised by its own envelope.
        if (parsed?.type === 'content_block_delta' || parsed?.type === 'content_block_start' || parsed?.type === 'message_delta') {
          applyMessagesChunk(sink, parsed)
        } else {
          applyChatChunk(sink, parsed)
        }
        produced = true
      }

      try {
        await this.postWithSilenceGuard(channel, { bodyText, headers, signal, onData })
        lane.succeed(Date.now())
        this.sticky = { channel: channel.id, model: candidateModel }
        sink.close()
        if (sink.usage !== undefined) emit({ type: 'usage', usage: sink.usage })
        const reason = sink.finishReason === 'max-tokens' ? { kind: 'max-tokens' } : sink.finish()
        emit({ type: 'finish', reason })
        return { channel: channel.id, model: candidateModel, attempts, produced }
      } catch (error) {
        const verdict = error instanceof RoutedError && error.scope !== undefined
          ? {
            kind: error.kind ?? 'transient',
            scope: error.scope,
            code: error.code,
            cooldownMs: error.cooldownMs ?? DEFAULT_COOLDOWN_MS,
            message: error.message,
            status: error.status,
          }
          : classify({ status: error?.status, message: error?.message ?? String(error) })
        lastError = error
        lane.fail(verdict, Date.now())
        record.error = verdict.message
        record.kind = verdict.kind
        record.scope = verdict.scope
        this.log?.(`free-router: ${channel.id}/${candidateModel} failed (${verdict.kind}/${verdict.scope}) — ${verdict.message}`)
        // A request-scoped failure is the caller's own problem: the next
        // candidate would refuse the identical body.
        if (!shouldAdvance(verdict)) break
        // A candidate that already produced output has the answer; switching
        // lanes now would mix two answers into one turn.
        if (produced) break
      }
    }

    const detail = attempts.map(entry => `${entry.channel}/${entry.model}: ${entry.error}`).join('; ')
    const final = lastError instanceof RoutedError
      ? lastError
      : new RoutedError(`every free lane refused this turn (${detail})`, CODE.server, { scope: 'transient', kind: 'transient' })
    final.attempts = attempts
    throw final
  }

  /**
   * Post one turn, with a watchdog for a candidate that accepts the request
   * and then sends nothing.
   *
   * A candidate whose upstream accepts the request and then sends nothing —
   * keepalive comments only, no deltas — never settles the read. With no
   * deadline that single await blocks the whole chain, so the fallback that
   * exists for exactly this case never reaches its next link.
   *
   * The watchdog is armed by the *content* clock: any payload that carried
   * something resets it, so a slow-but-alive model that streams its thinking
   * is never cut off mid-answer.
   */
  async postWithSilenceGuard(channel, { bodyText, headers, signal, onData }) {
    const url = chatEndpoint(channel)
    const silence = new AbortController()
    let timer
    let timedOut = false
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        timedOut = true
        silence.abort()
      }, CHAIN_SILENCE_MS)
      timer.unref?.()
    }
    const combined = anySignal([signal, silence.signal])
    arm()
    try {
      await postStreamed({
        url,
        headers,
        bodyText,
        signal: combined,
        onData: payload => {
          // A payload that carried content is progress; re-arm the clock.
          arm()
          onData(payload)
        },
        timeoutMs: 300_000,
      })
    } catch (error) {
      if (timedOut) {
        throw new RoutedError(`${channel.name} accepted the request and then sent nothing at all`, CODE.timeout, {
          scope: 'transient', kind: 'transient', cooldownMs: 5_000,
        })
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Combine two signals into one that aborts when either aborts.
 *
 * `AbortSignal.any` is the modern spelling, but it is not on every Node line
 * this plugin supports, so the fallback is spelled out.
 */
function anySignal(signals) {
  const list = signals.filter(signal => signal !== undefined && signal !== null)
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list)
  const controller = new AbortController()
  for (const signal of list) {
    if (signal.aborted) { controller.abort(signal.reason); break }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

export { CHANNELS }
