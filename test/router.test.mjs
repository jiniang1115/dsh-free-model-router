/**
 * The offline suite: the router's own logic, with no network.
 *
 * Every lane is replaced by a stub that answers what the test needs, so the
 * suite proves the chain, the classification and the projection without
 * touching a real gateway. The live check is a separate script
 * (`.probe/probe.mjs`), because a suite that depends on a third party's
 * availability is not a test.
 *
 * Run: node --test test/*.test.mjs
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { classify, shouldAdvance, CODE } from '../src/classify.js'
import { repairToolPairing, toChatMessages, toToolDefs } from '../src/messages.js'
import { sniffBody } from '../src/http.js'
import { buildCatalog } from '../src/router.js'
import { applyChatChunk, BlockSink } from '../src/stream.js'
import { computeSignature, signingKeyOf } from '../src/teleagent.js'

test('classify: a quota wall is an account-scoped failure worth another lane', () => {
  const verdict = classify({ status: 429, body: { error: { message: 'Free limit reached: 1 reply every 45 seconds per IP.', type: 'FREE_LIMIT' } } })
  assert.equal(verdict.kind, 'quota')
  assert.equal(verdict.scope, 'account')
  assert.equal(verdict.code, CODE.quota)
  assert.equal(shouldAdvance(verdict), true)
})

test('classify: a malformed request stops the chain', () => {
  const verdict = classify({ status: 400, body: { error: { message: 'Improperly formed request' } } })
  assert.equal(verdict.kind, 'request')
  assert.equal(verdict.scope, 'request')
  assert.equal(shouldAdvance(verdict), false)
})

test('classify: a model the lane does not serve is a request failure', () => {
  const verdict = classify({ status: 404, body: { error: { message: 'The model `x` does not exist' } } })
  assert.equal(shouldAdvance(verdict), false)
})

test('classify: a paywall is an exhausted quota, not a credential problem', () => {
  const verdict = classify({ status: 402, body: { error: { message: "Model 'gpt-oss-120b' requires an active subscription" } } })
  assert.equal(verdict.kind, 'exhausted')
  assert.equal(verdict.scope, 'account')
  assert.equal(verdict.code, CODE.exhausted)
})

test('classify: a region refusal is a provider-scoped failure', () => {
  const verdict = classify({ status: 403, body: { error: { message: 'Model is not available in your country' } } })
  assert.equal(verdict.scope, 'provider')
  assert.equal(shouldAdvance(verdict), true)
})

test('classify: the upstream\'s own retry-after overrides the default cooldown', () => {
  const verdict = classify({ status: 429, body: { error: { message: 'rate limit' } }, retryAfterMs: 37_000 })
  assert.equal(verdict.cooldownMs, 37_000)
})

test('classify: an unknown failure with no status is transient', () => {
  const verdict = classify({ message: 'something odd' })
  assert.equal(verdict.scope, 'transient')
  assert.equal(shouldAdvance(verdict), true)
})

test('sniff: the body shape decides, not the content type', () => {
  assert.equal(sniffBody(''), 'empty')
  assert.equal(sniffBody('{"id":"x"}'), 'json')
  assert.equal(sniffBody('data: {"a":1}\n\n'), 'sse')
  assert.equal(sniffBody(': keepalive\n\n'), 'sse')
  assert.equal(sniffBody('<!doctype html>'), 'unknown')
})

test('catalog: one model id is one row, with the best lane\'s capacity', () => {
  const channels = [
    { id: 'a', models: [{ id: 'm1', name: 'M1', contextWindow: 1000, maxOutput: 100, vision: false }] },
    { id: 'b', models: [{ id: 'm1', name: 'M1', contextWindow: 4000, maxOutput: 200, vision: true }] },
    { id: 'c', models: [{ id: 'm2', name: 'M2', contextWindow: 2000, maxOutput: 150, vision: false }] },
  ]
  const rows = buildCatalog(channels)
  assert.equal(rows.length, 2)
  const m1 = rows.find(row => row.id === 'm1')
  assert.equal(m1.contextWindow, 4000)
  assert.equal(m1.maxOutput, 200)
  assert.equal(m1.vision, true)
  assert.deepEqual(m1.channels, ['a', 'b'])
})

test('tool pairing: a call with no answer is dropped so the turn does not 400', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'go' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
  ]
  const repaired = repairToolPairing(messages)
  assert.equal(repaired.length, 1)
  assert.equal(repaired[0].role, 'user')
})

test('tool pairing: an answered call survives', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
  ]
  const repaired = repairToolPairing(messages)
  assert.equal(repaired.length, 2)
  assert.equal(repaired[0].role, 'assistant')
})

test('tool pairing: a nameless call is dropped even though it was answered', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: '', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'Error: unknown tool' }] },
  ]
  const repaired = repairToolPairing(messages)
  assert.equal(repaired.length, 0)
})

test('chat projection: a V4 tool message becomes a role:tool turn', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'read it' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'file body' }] },
  ]
  const chat = toChatMessages(messages)
  assert.equal(chat[1].role, 'assistant')
  assert.equal(chat[1].tool_calls[0].function.name, 'read')
  assert.equal(chat[2].role, 'tool')
  assert.equal(chat[2].tool_call_id, 'c1')
  assert.equal(chat[2].content, 'file body')
})

test('tool projection: both the flat and the wrapped shape survive', () => {
  const flat = toToolDefs([{ name: 'read', description: 'r', parameters: { type: 'object' } }])
  assert.equal(flat[0].type, 'function')
  assert.equal(flat[0].function.name, 'read')
  const wrapped = toToolDefs([{ type: 'function', function: { name: 'read', description: 'r', parameters: { type: 'object' } } }])
  assert.equal(wrapped[0].function.name, 'read')
})

test('stream: a chat chunk opens a block, feeds it and closes it', () => {
  const chunks = []
  const sink = new BlockSink(chunk => chunks.push(chunk))
  applyChatChunk(sink, { choices: [{ delta: { content: 'Hello' } }] })
  applyChatChunk(sink, { choices: [{ delta: { content: ' world' } }] })
  sink.close()
  assert.equal(chunks.filter(chunk => chunk.type === 'block-start').length, 1)
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').length, 2)
  const end = chunks.find(chunk => chunk.type === 'block-end')
  assert.equal(end.block.text, 'Hello world')
})

test('stream: reasoning arrives on its own block', () => {
  const chunks = []
  const sink = new BlockSink(chunk => chunks.push(chunk))
  applyChatChunk(sink, { choices: [{ delta: { reasoning: 'thinking' } }] })
  applyChatChunk(sink, { choices: [{ delta: { content: 'answer' } }] })
  const types = chunks.filter(chunk => chunk.type === 'block-start').map(chunk => chunk.blockType)
  assert.deepEqual(types, ['reasoning', 'text'])
})

test('stream: a parallel tool call batch keeps its own blocks', () => {
  const chunks = []
  const sink = new BlockSink(chunk => chunks.push(chunk))
  applyChatChunk(sink, { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'a' } }] } }] })
  applyChatChunk(sink, { choices: [{ delta: { tool_calls: [{ index: 1, id: 'c2', function: { name: 'b' } }] } }] })
  sink.close()
  const ends = chunks.filter(chunk => chunk.type === 'block-end')
  assert.equal(ends.length, 2)
  assert.deepEqual(ends.map(end => end.block.name).sort(), ['a', 'b'])
})

test('stream: cached tokens are subtracted back out of the input count', () => {
  const sink = new BlockSink(() => {})
  sink.usageOf({ prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 400 } })
  assert.equal(sink.usage.inputTokens, 600)
  assert.equal(sink.usage.outputTokens, 50)
  assert.equal(sink.usage.cacheReadTokens, 400)
})

test('teleagent: the signing key is the JWT signature segment', () => {
  const token = 'tenant:aaa.bbb.ccc'
  assert.equal(signingKeyOf(token), 'ccc')
})

test('teleagent: the signature is deterministic for the same inputs', () => {
  const args = {
    token: 'tenant:aaa.bbb.ccc',
    installId: 'install-1',
    tsSec: 1700000000,
    nonce: '11111111-2222-3333-4444-555555555555',
    body: '{"model":"chat-nano"}',
    method: 'POST',
    signPath: '/superCowork/sapi/api/v1/chat/completions',
    appVersion: '2.5.0',
  }
  const first = computeSignature(args)
  const second = computeSignature(args)
  assert.equal(first, second)
  assert.match(first, /^[0-9a-f]{64}$/)
})

test('teleagent: a different body changes the signature', () => {
  const base = {
    token: 'tenant:aaa.bbb.ccc',
    installId: 'install-1',
    tsSec: 1700000000,
    nonce: '11111111-2222-3333-4444-555555555555',
    method: 'POST',
    signPath: '/p',
    appVersion: '2.5.0',
  }
  const a = computeSignature({ ...base, body: '{"a":1}' })
  const b = computeSignature({ ...base, body: '{"a":2}' })
  assert.notEqual(a, b)
})
