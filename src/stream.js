/**
 * Wire SSE -> harness `StreamChunk` projection.
 *
 * The harness contract is a flat indexed block protocol: every block is opened
 * with `block-start`, fed with deltas, and closed with `block-end` carrying the
 * assembled block. Block indices are allocated in arrival order, which is what
 * the provider does with reasoning-then-text anyway.
 *
 * Token accounting follows the harness's disjoint-count rule: `inputTokens` is
 * uncached input only, so a provider's `prompt_tokens` total has its cache hits
 * subtracted back out.
 *
 * @module src/stream.js
 */

import crypto from 'node:crypto'

/** Mint a tool-call id for providers that stream arguments without one. */
function mintToolCallId() {
  return `call_${crypto.randomBytes(12).toString('hex')}`
}

/**
 * The block accumulator.
 *
 * One instance per turn. It owns the index allocation, the open blocks, the
 * usage accounting and the finish reason.
 */
export class BlockSink {
  /**
   * @param {(chunk: object) => void} emit - one harness chunk
   * @param {number} [startIndex] - the first block index
   */
  constructor(emit, startIndex = 0) {
    this.emit = emit
    this.next = startIndex
    /** @type {Map<string, {index:number, kind:string, text:string, args:string, id:string, name:string}>} */
    this.open = new Map()
    this.usage = undefined
    this.sawReasoning = false
    this.sawToolCall = false
    this.lastToolKey = undefined
    this.finishReason = null
  }

  /**
   * Resolve the block a chat tool delta belongs to.
   *
   * `tool_calls[].index` is the wire's accumulator key and is what real
   * servers send; keying calls without one to a constant merged every parallel
   * call into a single block with the ids overwriting each other. The call id
   * — present on exactly the shapes that omit the index — separates them.
   */
  toolKey(call) {
    if (call.index !== undefined && call.index !== null) {
      this.lastToolKey = `c${call.index}`
      return this.lastToolKey
    }
    if (typeof call.id === 'string' && call.id !== '') {
      for (const [key, block] of this.open) {
        if (block.kind === 'tool-call' && block.id === call.id) { this.lastToolKey = key; return key }
      }
      this.lastToolKey = `cid:${call.id}`
      return this.lastToolKey
    }
    return this.lastToolKey ?? 'c0'
  }

  /** Open (or fetch) the block a given stream slot maps to. */
  slot(key, kind) {
    if (kind === 'tool-call') this.sawToolCall = true
    const existing = this.open.get(key)
    if (existing !== undefined) return existing
    // A tool call without a provider id would come back next turn with an
    // empty toolCallId, which the pairing repair then drops on both sides —
    // the model never sees its own result and re-issues the call forever. Mint
    // a stable stand-in; a provider id arriving later still overrides it.
    const block = {
      index: this.next++,
      kind,
      text: '',
      args: '',
      id: kind === 'tool-call' ? mintToolCallId() : '',
      name: '',
    }
    this.open.set(key, block)
    this.emit({ type: 'block-start', index: block.index, blockType: kind === 'reasoning' ? 'reasoning' : kind === 'tool-call' ? 'tool-call' : 'text' })
    return block
  }

  /** A reasoning delta. */
  reasoning(key, delta) {
    if (delta === undefined || delta === null || delta === '') return
    this.sawReasoning = true
    const block = this.slot(key, 'reasoning')
    block.text += String(delta)
    this.emit({ type: 'reasoning-delta', index: block.index, text: String(delta) })
  }

  /** An answer-text delta. */
  text(key, delta) {
    if (delta === undefined || delta === null || delta === '') return
    const block = this.slot(key, 'text')
    block.text += String(delta)
    this.emit({ type: 'text-delta', index: block.index, text: String(delta) })
  }

  /** The opening of a tool call: its name and, when present, its id. */
  toolStart(key, id, name) {
    const block = this.slot(key, 'tool-call')
    if (typeof id === 'string' && id !== '') block.id = id
    if (typeof name === 'string' && name !== '') block.name = name
    if (block.name !== '' && block.args === '') {
      this.emit({ type: 'tool-call-delta', index: block.index, id: block.id, name: block.name, argumentsDelta: '' })
    }
  }

  /** A chunk of tool-call arguments. */
  toolArgs(key, delta) {
    if (delta === undefined || delta === null || delta === '') return
    const block = this.slot(key, 'tool-call')
    block.args += String(delta)
    this.emit({ type: 'tool-call-delta', index: block.index, id: block.id, ...(block.name === '' ? {} : { name: block.name }), argumentsDelta: String(delta) })
  }

  /** Record the usage the provider reported. */
  usageOf(usage) {
    if (usage === null || typeof usage !== 'object') return
    const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0)
    const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0)
    const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0)
    const reasoning = Number(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? 0)
    if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return
    // `inputTokens` is uncached input only, so the cached part is subtracted
    // back out of the provider's total.
    const input = Math.max(0, (Number.isFinite(prompt) ? prompt : 0) - (Number.isFinite(cached) ? cached : 0))
    const output = Math.max(0, Number.isFinite(completion) ? completion : 0)
    this.usage = {
      inputTokens: input,
      outputTokens: output,
      totalTokens: input + output,
      ...(Number.isFinite(cached) && cached > 0 ? { cacheReadTokens: cached } : {}),
      ...(Number.isFinite(reasoning) && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    }
  }

  /** Close every open block, emitting `block-end` for each. */
  close() {
    for (const block of this.open.values()) {
      if (block.kind === 'tool-call') {
        this.emit({
          type: 'block-end',
          index: block.index,
          block: { type: 'tool-call', id: block.id, name: block.name, arguments: block.args },
        })
      } else if (block.kind === 'reasoning') {
        this.emit({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } })
      } else {
        this.emit({ type: 'block-end', index: block.index, block: { type: 'text', text: block.text } })
      }
    }
    this.open.clear()
  }

  /** The harness finish reason for this turn. */
  finish() {
    if (this.sawToolCall) return { kind: 'tool-calls' }
    return { kind: 'stop' }
  }
}

/**
 * Read one OpenAI-compatible chat chunk and apply it to the sink.
 *
 * The chunk shapes differ across the free lanes:
 *
 * - `choices[].delta.content` — the answer text.
 * - `choices[].delta.reasoning` / `reasoning_content` — the thinking text; the
 *   Kilo gateway uses `reasoning` and Pollinations uses `reasoning_content`.
 * - `choices[].delta.tool_calls[]` — a tool call, split across chunks into a
 *   name-then-arguments sequence.
 * - `choices[].finish_reason` — the provider's own verdict.
 * - `usage` — the token accounting, usually only on the last chunk.
 */
export function applyChatChunk(sink, payload) {
  const choice = payload?.choices?.[0]
  if (!choice) {
    // A chunk with no choice can still carry usage.
    if (payload?.usage) sink.usageOf(payload.usage)
    return
  }
  const delta = choice.delta ?? {}
  const reasoning = delta.reasoning ?? delta.reasoning_content
  if (typeof reasoning === 'string' && reasoning !== '') sink.reasoning('r', reasoning)

  const content = delta.content
  if (typeof content === 'string' && content !== '') sink.text('t', content)
  else if (Array.isArray(content)) {
    // Some gateways send content as parts rather than a string.
    for (const part of content) {
      if (typeof part === 'string') sink.text('t', part)
      else if (part?.type === 'text' && typeof part.text === 'string') sink.text('t', part.text)
    }
  }

  const calls = delta.tool_calls
  if (Array.isArray(calls)) {
    for (const call of calls) {
      const key = sink.toolKey(call)
      const id = call.id
      const name = call.function?.name
      if (typeof id === 'string' || typeof name === 'string') sink.toolStart(key, id, name)
      const args = call.function?.arguments
      if (typeof args === 'string' && args !== '') sink.toolArgs(key, args)
    }
  }

  if (payload?.usage) sink.usageOf(payload.usage)
  if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
    sink.finishReason = choice.finish_reason === 'length' ? 'max-tokens' : choice.finish_reason
  }
}

/**
 * Read one Anthropic-style chat chunk and apply it to the sink.
 *
 * The Chinese desktop-client channels speak this dialect on an
 * OpenAI-compatible path, so the router accepts it as well.
 */
export function applyMessagesChunk(sink, payload) {
  if (payload?.type === 'content_block_start') {
    const block = payload.content_block ?? {}
    if (block?.type === 'tool_use') {
      const key = `cu:${payload.index ?? sink.next}`
      sink.toolStart(key, block.id, block.name)
    } else if (block?.type === 'text') {
      sink.slot(`t:${payload.index ?? sink.next}`, 'text')
    }
    return
  }
  if (payload?.type === 'content_block_delta') {
    const delta = payload.delta ?? {}
    const key = `cu:${payload.index ?? sink.next}`
    if (delta.type === 'text_delta' && typeof delta.text === 'string') sink.text(key, delta.text)
    else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') sink.reasoning(key, delta.thinking)
    else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') sink.toolArgs(key, delta.partial_json)
    return
  }
  if (payload?.type === 'message_delta') {
    const usage = payload.usage
    if (usage) sink.usageOf({ completion_tokens: usage.output_tokens, prompt_tokens: usage.input_tokens })
    if (typeof payload.delta?.stop_reason === 'string' && payload.delta.stop_reason !== '') {
      sink.finishReason = payload.delta.stop_reason === 'max_tokens' ? 'max-tokens' : 'stop'
    }
    return
  }
  if (payload?.usage) sink.usageOf(payload.usage)
}
