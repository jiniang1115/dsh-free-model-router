/**
 * The harness adapter.
 *
 * It satisfies the harness adapter contract structurally — `registerAdapter`
 * validates by calling the methods, not by an `instanceof` test — which is
 * what lets this plugin mount without importing a version-pinned adapter base
 * class.
 *
 * One route is published from one adapter instance: the harness groups the
 * model picker strictly by provider route and offers no other grouping field,
 * so `free-router` carries the whole pool. A group with no models is dropped
 * from the picker by the client, so a user whose lanes are all asleep sees no
 * group at all rather than an empty one.
 *
 * @module src/adapter.js
 */

import { ROUTE, ROUTE_LABEL } from './router.js'

/**
 * The fallback image pricing.
 *
 * The free lanes have no common visual-token protocol, so this is a *local
 * estimate*, not a provider's price. It exists because the host's spill policy
 * drops a whole image-bearing result when the adapter declines to price it.
 */
const FALLBACK_IMAGE_PRICING = Object.freeze({
  priceImages(images) {
    return (images ?? []).map(() => ({ visualTokens: 0, text: 'visual tokens estimated locally; the free lanes publish no image price' }))
  },
})

export class FreeRouterAdapter {
  /**
   * @param {object} dependencies
   * @param {import('./router.js').FreeRouter} dependencies.router
   * @param {(ref: object) => string|undefined} [dependencies.resolveImage]
   */
  constructor({ router, resolveImage } = {}) {
    this.router = router
    this.resolveImage = resolveImage
  }

  /** The route's display metadata. */
  providerInfo(provider) {
    return { id: provider, name: provider === ROUTE ? ROUTE_LABEL : provider }
  }

  /**
   * A fully resolved policy, not a configuration fragment.
   *
   * The delay fields are read off the top level by the backoff scheduler;
   * reporting them nested makes every scheduled delay `NaN`, which the durable
   * session log then rejects — turning a recoverable transient failure into an
   * aborted turn.
   *
   * `RATE_LIMIT` is deliberately absent: a free lane's quota wall is handled
   * by the router's own chain, and an automatic retry on top of it would spend
   * the quota twice.
   */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
      initialDelayMs: 700,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    })
  }

  /**
   * Provider-side request-image pricing.
   *
   * Must stay synchronous: the token meter resolves it per measurement, with
   * no I/O window.
   */
  imageRequestPricing(_provider, _model) {
    return FALLBACK_IMAGE_PRICING
  }

  /** The models this route advertises right now. */
  async listModels(provider) {
    return this.router.catalog.map(row => ({
      provider,
      id: row.id,
      name: row.name ?? row.id,
      description: describe(row),
      inputModalities: row.vision === true ? ['text', 'image'] : ['text'],
    }))
  }

  /** Resolve one model's metadata. */
  async resolveModel(provider, model) {
    const id = String(model ?? '').trim()
    const row = this.router.rowFor(id)
    if (row === null) {
      // An unknown id still has to answer: the router may reach it on a lane
      // that published no listing, so the metadata is a safe default rather
      // than a refusal.
      return {
        provider,
        id,
        name: id,
        context: { contextWindow: 131072 },
        defaultMaxTokens: 8192,
      }
    }
    return {
      provider,
      id: row.id,
      name: row.name ?? row.id,
      inputModalities: row.vision === true ? ['text', 'image'] : ['text'],
      context: { contextWindow: row.contextWindow ?? 131072 },
      defaultMaxTokens: row.maxOutput ?? 8192,
      reasoning: row.reasoning === true
        ? {
            efforts: [
              { id: 'disabled', name: 'Off' },
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'medium',
          }
        : undefined,
    }
  }

  /**
   * Bind the model metadata and the dispatch closure to one router snapshot,
   * so a catalog refresh arriving mid-turn cannot mix one generation's
   * capacities with another's.
   */
  async prepareCall(provider, model) {
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options),
    }
  }

  /**
   * Stream one turn.
   *
   * @param {object} options - the harness `GenerateOptions`
   */
  stream(options) {
    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })

    const iterator = this.runStream({ ...options, signal: controller.signal })
    const cleanup = () => options.signal?.removeEventListener('abort', onAbort)
    const step = async (method, value) => {
      try {
        const row = await iterator[method](value)
        if (row.done) cleanup()
        return row
      } catch (error) {
        cleanup()
        throw error
      }
    }
    return {
      next: () => step('next'),
      return: value => step('return', value),
      throw: error => step('throw', error),
      [Symbol.asyncIterator]() { return this },
    }
  }

  /**
   * The turn itself.
   *
   * The router pushes chunks as they arrive, so the chunks travel through a
   * queue rather than a callback: a generator cannot yield from inside a
   * synchronous callback, and buffering the whole turn would turn a streaming
   * lane into a blocking one — the user would watch nothing happen for the
   * whole answer.
   *
   * A failure inside the router is turned into a terminal `error` chunk rather
   * than a thrown exception: the harness's own contract says an adapter's
   * dispatch failure becomes a terminal chunk, and a throw here would be read
   * as a consumer failure.
   */
  async *runStream(options) {
    const queue = new ChunkQueue()
    try {
      await this.router.run({
        model: options.model,
        messages: options.messages ?? [],
        tools: options.tools ?? [],
        system: options.system,
        maxTokens: options.maxTokens,
        reasoningEffort: options.reasoningEffort,
        temperature: options.temperature,
        signal: options.signal,
        resolveImage: this.resolveImage,
        emit: chunk => queue.push(chunk),
      })
      queue.close()
    } catch (error) {
      queue.push({
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: error?.message ?? 'the free lanes could not answer this turn',
            code: error?.code ?? 'SERVER',
            ...(Number.isInteger(error?.status) ? { status: error.status } : {}),
            ...(Number.isFinite(error?.providerRetryAfterMs) ? { providerRetryAfterMs: error.providerRetryAfterMs } : {}),
          },
        },
      })
      queue.close()
    }
    for await (const chunk of queue) yield chunk
  }
}

/**
 * A one-way async queue: the router pushes, the consumer pulls.
 *
 * The consumer may arrive before the producer (the router is still working)
 * or after it (the turn already failed), so both directions have to be
 * buffered until someone shows up.
 */
class ChunkQueue {
  constructor() {
    this.items = []
    this.closed = false
    this.pending = null
  }

  /** Add one chunk. */
  push(chunk) {
    if (this.closed) return
    if (this.pending !== null) {
      const waiter = this.pending
      this.pending = null
      waiter.resolve({ value: chunk, done: false })
      return
    }
    this.items.push(chunk)
  }

  /** Signal that no more chunks will come. */
  close() {
    if (this.closed) return
    this.closed = true
    if (this.pending !== null) {
      const waiter = this.pending
      this.pending = null
      waiter.resolve({ value: undefined, done: true })
    }
  }

  /** Pull one chunk. */
  next() {
    if (this.items.length > 0) {
      const value = this.items.shift()
      return Promise.resolve({ value, done: false })
    }
    if (this.closed) return Promise.resolve({ value: undefined, done: true })
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  /** The async iteration protocol. */
  async *[Symbol.asyncIterator]() {
    while (true) {
      const row = await this.next()
      if (row.done) return
      yield row.value
    }
  }
}

/** One line describing a model row for the picker. */
function describe(row) {
  const lanes = row.channels ?? []
  const laneNames = lanes.join(', ')
  const parts = []
  if (row.contextWindow) parts.push(`${Math.round(row.contextWindow / 1024)}K context`)
  if (row.vision === true) parts.push('vision')
  if (row.reasoning === true) parts.push('reasoning')
  parts.push(`lanes: ${laneNames}`)
  return parts.join(' · ')
}
