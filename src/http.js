/**
 * Outbound transport for the free lanes.
 *
 * Three disciplines, each learned from a lane that broke without them:
 *
 * - **The body's shape decides what it is, not the `Content-Type` header.** A
 *   gateway observed answering 200 with `application/json` over an SSE frame
 *   stream cost a whole turn when the header was believed. The head is sniffed
 *   and then replayed into the reader, so no token is buffered away.
 * - **A refusal is classified, not relayed.** Every upstream answer that is
 *   not a success becomes a `RoutedError` with a scope the router can act on.
 * - **A cancelled read is an abort, not a transport fault.** Aborting rejects
 *   the pending read with the signal's own error, whose code the harness does
 *   not recognise; without this a user-cancelled turn would be reported as a
 *   retryable transport failure and retried.
 *
 * @module src/http.js
 */

import { CODE, RoutedError, classify, errorPageMessage, transportCause } from './classify.js'

/** How many bytes to look at before deciding what the body is. */
const SNIFF_BYTES = 4096

/** The default turn deadline. A free lane can be slow; the idle clock is the real bound. */
export const TURN_TIMEOUT_MS = 300_000

/** The default listing deadline. */
export const LISTING_TIMEOUT_MS = 15_000

/**
 * Classify the beginning of a response body by shape.
 *
 * @param {string} text - the decoded head, possibly a partial stream
 * @returns {'sse'|'json'|'empty'|'unknown'}
 */
export function sniffBody(text) {
  const head = String(text ?? '').replace(/^﻿/, '').trimStart()
  if (head === '') return 'empty'
  if (head.startsWith(':') || /^(?:data|event|id|retry)[ \t]*:/m.test(head.slice(0, 64))) return 'sse'
  if (head.startsWith('{') || head.startsWith('[')) return 'json'
  return 'unknown'
}

/**
 * Take the first `limit` bytes of a body without losing the rest of it.
 *
 * Stops as soon as the head has said it is a stream: a short answer whose
 * server keeps the connection open would otherwise sit here until the
 * deadline, and the cancel on the way out discards everything already read —
 * a complete turn, reported as a retryable timeout.
 */
export async function readHead(stream, limit, { signal, timeoutMs }) {
  const reader = stream.getReader()
  const chunks = []
  // One decoder for the whole body: flushing here would corrupt a multi-byte
  // character whose tail arrives in the next chunk.
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  let done = false
  try {
    while (size < limit) {
      const row = await headRead(reader, signal, timeoutMs)
      if (row.done) { done = true; break }
      if (row.value === undefined) continue
      chunks.push(row.value)
      size += row.value.byteLength ?? 0
      text += decoder.decode(row.value, { stream: true })
      if (sniffBody(text) === 'sse') break
    }
  } catch (error) {
    // Abandoning the body: cancel it so the connection is not held, and do not
    // let a lock-release complaint replace the failure the caller has to
    // classify.
    await reader.cancel().catch(() => {})
    try { reader.releaseLock?.() } catch { /* mid-teardown */ }
    throw classifyStreamFailure(error, signal)
  }
  return { reader, chunks, done, text, decoder }
}

/**
 * One read off the body while deciding what it is, bounded by the same
 * deadline and abort signal `readSse` would have honoured.
 */
async function headRead(reader, signal, timeoutMs) {
  if (signal?.aborted) throw new RoutedError('request aborted', CODE.aborted)
  let timer
  let onAbort
  const pending = reader.read()
  const halted = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new RoutedError('the upstream sent no bytes before its deadline', CODE.timeout)),
      Math.max(0, timeoutMs))
    timer.unref?.()
    onAbort = () => {
      void reader.cancel().catch(() => {})
      reject(new RoutedError('request aborted', CODE.aborted))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([pending, halted])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    // The losing read settles on its own once the reader is cancelled or
    // closed; nothing is waiting on it, so its outcome must not surface.
    pending.catch(() => {})
  }
}

/**
 * Normalize anything the body reads can throw into a `RoutedError`.
 */
export function classifyStreamFailure(error, signal) {
  if (error instanceof RoutedError) return error
  if (signal?.aborted === true || error?.name === 'AbortError') return new RoutedError('request aborted', CODE.aborted)
  return new RoutedError(`the upstream stream read failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
}

/**
 * Turn a head that was already read, plus the reader that follows it, back
 * into one byte stream.
 */
export function replayStream(head) {
  const stream = (async function* () {
    try {
      for (const chunk of head.chunks) yield chunk
      if (head.done) return
      while (true) {
        const row = await head.reader.read()
        if (row.done) return
        if (row.value !== undefined) yield row.value
      }
    } finally {
      if (!head.done) await head.reader.cancel().catch(() => {})
      head.reader.releaseLock?.()
    }
  })()
  // Async-generator return() waits behind an already pending next(). Expose a
  // direct cancel so readSse can close the underlying response immediately.
  stream.cancel = () => head.done ? undefined : head.reader.cancel()
  return stream
}

/**
 * Split an SSE byte stream into `data:` payload strings; comment lines ignored.
 *
 * The idle clock is wound by *content*, not by every read: a gateway that pings
 * every 10 seconds with `: keepalive` must not keep a wedged, token-less turn
 * alive indefinitely.
 */
export async function readSse(source, onData, signal, timeoutMs = TURN_TIMEOUT_MS) {
  const reader = typeof source?.getReader === 'function' ? source.getReader() : null
  const iterator = reader === null ? (typeof source?.[Symbol.asyncIterator] === 'function' ? source[Symbol.asyncIterator]() : source) : null
  const decoder = new TextDecoder()
  let buffer = ''
  let data = []
  let rawJson = ''
  let deadline = Date.now() + timeoutMs
  let content = false
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try {
      const pending = reader !== null ? reader.cancel() : iterator?.cancel?.()
      void Promise.resolve(pending).catch(() => {})
      if (reader === null) void Promise.resolve(iterator?.return?.()).catch(() => {})
    } catch { /* already closed */ }
  }
  const next = async () => {
    if (signal?.aborted) throw new RoutedError('request aborted', CODE.aborted)
    let onAbort
    let timer
    const halted = new Promise((_, reject) => {
      onAbort = () => {
        stop()
        reject(new RoutedError('request aborted', CODE.aborted))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        stop()
        reject(new RoutedError('the upstream stream stayed idle past its deadline', CODE.timeout))
      }, Math.max(0, deadline - Date.now()))
    })
    const pending = Promise.resolve().then(() => reader !== null ? reader.read() : iterator.next())
    try {
      return await Promise.race([pending, halted])
    } finally {
      signal?.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      pending.catch(() => {})
    }
  }
  const dispatch = () => {
    const payload = data.join('\n')
    data = []
    if (payload.trim() === '[DONE]') return true
    if (payload !== '') {
      onData(payload)
      content = true
    }
    return false
  }
  const completeData = () => {
    if (!data.length) return false
    if (data.join('\n').trim() === '[DONE]') return true
    try { JSON.parse(data.join('\n')); return true } catch { return false }
  }
  const line = value => {
    const text = value.replace(/\r$/, '').replace(/^﻿/, '')
    // A raw-JSON body streamed without SSE framing: accumulate until it parses.
    if (rawJson || text.trimStart().startsWith('{')) {
      if (!rawJson && dispatch()) return true
      rawJson += (rawJson ? '\n' : '') + text
      let payload
      try { payload = JSON.parse(rawJson) } catch { return false }
      rawJson = ''
      if (payload?.error || payload?.type === 'error') throw new RoutedError(payload?.error?.message ?? 'the upstream reported an error', CODE.server)
      onData(JSON.stringify(payload))
      content = true
      return false
    }
    if (text === '') return dispatch()
    // A comment line is SSE's keepalive: it is ignored, and it must not wind
    // the idle clock.
    if (text.startsWith(':')) return false
    const colon = text.indexOf(':')
    const field = colon < 0 ? text : text.slice(0, colon)
    const valueText = colon < 0 ? '' : text.slice(colon + 1).replace(/^ /, '')
    if (field === 'data') {
      // Compatible endpoints may omit blank separators between complete JSON
      // events.
      if (completeData() && dispatch()) return true
      if (valueText.trim() === '[DONE]') { dispatch(); return true }
      if (valueText !== '') content = true
      data.push(valueText)
    }
    return false
  }
  try {
    while (true) {
      const { value, done } = await next()
      if (done) break
      if (Date.now() > deadline) throw new RoutedError('the upstream stream stayed idle past its deadline', CODE.timeout)
      if (value !== undefined) buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const row = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line(row)) return
        newline = buffer.indexOf('\n')
      }
      // A row still waiting for its newline counts as progress unless what has
      // arrived so far is itself a comment: `: ping` split across two reads
      // must not wind the clock, while a half-arrived `data:` line must.
      const pending = buffer.replace(/^﻿/, '').replace(/\r$/, '')
      if (pending.trim() !== '' && !pending.trimStart().startsWith(':')) content = true
      if (content) {
        content = false
        deadline = Date.now() + timeoutMs
      }
    }
    // Flush the decoder so a multi-byte character split over the last two
    // chunks is not silently dropped from the final payload.
    buffer += decoder.decode()
    if (buffer && line(buffer)) return
    if (rawJson) throw new RoutedError('the upstream returned an incomplete JSON document inside its event stream', CODE.transport)
    dispatch()
  } catch (error) {
    throw classifyStreamFailure(error, signal)
  } finally {
    stop()
    if (reader !== null) {
      try { reader.releaseLock?.() } catch { /* pending read is still unwinding */ }
    }
  }
}

/**
 * `Retry-After` in milliseconds, when the header carries a number.
 *
 * The header is seconds on the wire; the classified failure is milliseconds.
 */
export function retryAfterMs(header) {
  const seconds = Number(header)
  return Number.isFinite(seconds) && seconds > 0 ? Math.trunc(seconds * 1000) : undefined
}

/**
 * The transport the lane posts over.
 *
 * A test seam, and the reason one exists: the chain's whole behaviour is
 * "walk to the next lane when this one refuses", and proving that needs a
 * gateway that refuses on cue. Production code never assigns it.
 */
export const transport = { fetch: null }

/** The fetch the lane uses: the injected one when a test set it, else the global. */
function transportFetch(url, init) {
  return typeof transport.fetch === 'function' ? transport.fetch(url, init) : fetch(url, init)
}

/**
 * POST one turn and stream back decoded SSE `data:` payloads.
 *
 * `bodyText` is accepted alongside `body` because one lane signs the exact
 * bytes that go on the wire: re-serializing the object here would produce a
 * different byte sequence than the one the signature covered, and the gateway
 * answers a mismatch with an opaque refusal. When `bodyText` is given it is
 * transmitted verbatim.
 *
 * @param {object} options
 * @param {string} options.url - the full endpoint
 * @param {Record<string,string>} options.headers - the wire headers
 * @param {object} options.body - the JSON request body
 * @param {string} [options.bodyText] - the exact bytes to transmit
 * @param {AbortSignal} [options.signal]
 * @param {(payload: string) => void} options.onData - one `data:` payload, in order
 * @param {number} [options.timeoutMs]
 */
export async function postStreamed({ url, headers, body, bodyText, signal, onData, timeoutMs = TURN_TIMEOUT_MS }) {
  const payloadText = typeof bodyText === 'string' ? bodyText : JSON.stringify(body)
  let response
  try {
    response = await transportFetch(url, { method: 'POST', headers, body: payloadText, redirect: 'error', signal })
  } catch (error) {
    if (signal?.aborted === true || error?.name === 'AbortError') throw new RoutedError('request aborted', CODE.aborted)
    throw new RoutedError(`the upstream request failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
  }

  const setRetry = retryAfterMs(response.headers.get('retry-after'))
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    let payload
    try { payload = JSON.parse(text) } catch { payload = { error: { message: errorPageMessage(text, response.status) } } }
    const verdict = classify({ status: response.status, body: payload, retryAfterMs: setRetry })
    throw new RoutedError(verdict.message, verdict.code, { ...verdict, status: response.status })
  }
  if (response.body === null) throw new RoutedError('the upstream returned no body', CODE.empty)

  // `Content-Type` is a hint, not a verdict: take the first bytes and let the
  // body say what it is. Whatever was spent reading them is replayed in front
  // of the stream, so nothing is buffered away and no frame is dropped.
  const head = await readHead(response.body, SNIFF_BYTES, { signal, timeoutMs })
  const shape = sniffBody(head.text)
  if (shape === 'empty') throw new RoutedError('the upstream returned no body', CODE.empty)
  if (shape === 'sse') {
    await readSse(replayStream(head), onData, signal, timeoutMs)
    return { status: response.status }
  }

  // A gateway that answered a stream request with one JSON document: fold the
  // whole answer into a single payload for the reader.
  let text = head.text
  if (!head.done) {
    try {
      while (true) {
        const row = await head.reader.read()
        if (row.done) break
        if (row.value !== undefined) text += head.decoder.decode(row.value, { stream: true })
      }
    } catch (error) {
      await head.reader.cancel().catch(() => {})
      throw classifyStreamFailure(error, signal)
    }
  }
  text += head.decoder.decode()
  let payload
  try { payload = JSON.parse(text) } catch {
    // A 200 whose body is not JSON is a hop speaking for the upstream. Markup
    // means a front proxy swallowed the stream, and the same oversized body
    // would draw the same page again, so this must not land in retryable
    // SERVER.
    if (/^\s*<(!doctype|html[\s>])/i.test(text)) {
      throw new RoutedError(errorPageMessage(text, response.status), CODE.client, { status: response.status })
    }
    throw new RoutedError(`unexpected non-stream response: ${text.slice(0, 200)}`, CODE.server, { status: response.status })
  }
  if (payload.error) {
    const verdict = classify({ status: response.status, body: payload, retryAfterMs: setRetry })
    throw new RoutedError(verdict.message, verdict.code, { ...verdict, status: response.status })
  }
  onData(JSON.stringify(payload))
  return { status: response.status }
}

/**
 * GET one JSON document from a lane.
 *
 * A listing that fails is not a turn failure: the caller keeps the models it
 * already knows and marks the lane as unreachable, so the picker does not lose
 * the lane on a single blip.
 */
export async function getJson(url, { headers, signal, timeoutMs = LISTING_TIMEOUT_MS } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  let callerAborted = false
  const onCallerAbort = () => { callerAborted = true; controller.abort() }
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  try {
    const response = await transportFetch(url, { headers, redirect: 'error', signal: controller.signal })
    const text = await response.text()
    let payload
    try { payload = JSON.parse(text) } catch { payload = { error: { message: text.slice(0, 200) } } }
    if (!response.ok) {
      const verdict = classify({ status: response.status, body: payload })
      throw new RoutedError(verdict.message, verdict.code, { ...verdict, status: response.status })
    }
    return payload
  } catch (error) {
    if (error instanceof RoutedError) throw error
    if (callerAborted || signal?.aborted === true) throw new RoutedError('request aborted', CODE.aborted)
    if (error?.name === 'AbortError') throw new RoutedError('the model listing timed out', CODE.timeout)
    throw new RoutedError(`the model listing failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onCallerAbort)
  }
}
