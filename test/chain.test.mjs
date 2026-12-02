/**
 * The chain, proved offline.
 *
 * The behaviour that matters most in this plugin is "walk to the next lane
 * when this one refuses". Proving it against a real gateway would make the
 * test depend on a third party's mood, so the lanes are stubbed through the
 * transport seam: each stub answers exactly what the test needs, in order.
 *
 * Run: node test/chain.test.mjs
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FreeRouter } from '../src/router.js'
import { transport } from '../src/http.js'

/** A response body that is one SSE frame. */
function sse(text) {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/** A JSON refusal with the given status. */
function refusal(status, message, extra = {}) {
  return new Response(JSON.stringify({ error: { message, ...extra } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const CHANNELS = [
  { id: 'a', name: 'A', tier: 'keyless', base: 'https://a.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
  { id: 'b', name: 'B', tier: 'keyless', base: 'https://b.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
  { id: 'c', name: 'C', tier: 'keyless', base: 'https://c.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
]

/** Install a fetch stub for the duration of one test. */
async function withFetch(handler, body) {
  const previous = transport.fetch
  transport.fetch = handler
  try {
    return await body()
  } finally {
    transport.fetch = previous
  }
}

test('the chain walks to the next lane when one is out of quota', async () => {
  const asked = []
  const router = new FreeRouter({ channels: CHANNELS })
  const result = await withFetch(async url => {
    asked.push(url)
    if (url.startsWith('https://a.test')) return refusal(429, 'rate limit reached')
    if (url.startsWith('https://b.test')) return refusal(429, 'rate limit reached')
    return sse('hello')
  }, () => router.run({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    emit: () => {},
  }))

  assert.equal(result.channel, 'c')
  // Every candidate the chain walked is recorded, in order.
  assert.equal(result.attempts.length, 3)
  assert.equal(result.attempts[0].channel, 'a')
  assert.equal(result.attempts[0].kind, 'quota')
  assert.equal(result.attempts[1].channel, 'b')
  assert.equal(result.attempts[1].kind, 'quota')
  assert.equal(result.attempts[2].channel, 'c')
  assert.equal(result.attempts[2].error, null)
  assert.equal(asked.length, 3)
})

test('a request-scoped failure stops the chain at once', async () => {
  const asked = []
  const router = new FreeRouter({ channels: CHANNELS })
  await withFetch(async url => {
    asked.push(url)
    return refusal(400, 'Improperly formed request')
  }, () => assert.rejects(
    () => router.run({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      emit: () => {},
    }),
    error => {
      assert.equal(error.scope, 'request')
      return true
    },
  ))
  // Only the first lane was asked: the next one would refuse the same body.
  assert.equal(asked.length, 1)
})

test('a refused lane goes to sleep, so the next turn starts elsewhere', async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  let aCalls = 0
  await withFetch(async url => {
    if (url.startsWith('https://a.test')) {
      aCalls += 1
      return refusal(429, 'rate limit')
    }
    return sse('ok')
  }, async () => {
    await router.run({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: '1' }] }], emit: () => {} })
    await router.run({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: '2' }] }], emit: () => {} })
  })
  // The first turn asked lane A once; the second turn skipped it because it
  // was asleep.
  assert.equal(aCalls, 1)
})

test('an unknown model is refused as a request failure, not routed elsewhere', async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  let asked = 0
  await withFetch(async () => {
    asked += 1
    return sse('ok')
  }, () => assert.rejects(
    () => router.run({ model: 'nope', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], emit: () => {} }),
    error => {
      assert.equal(error.scope, 'request')
      return true
    },
  ))
  assert.equal(asked, 0)
})

test('the auto-router answers for a model it does not itself serve', async () => {
  const channels = [
    { id: 'plain', name: 'Plain', tier: 'keyless', base: 'https://plain.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
    { id: 'auto', name: 'Auto', tier: 'keyless', base: 'https://auto.test/v1', auth: { kind: 'none' }, autoModels: ['auto/free'], models: [{ id: 'auto/free', name: 'Auto', contextWindow: 1000, maxOutput: 100 }] },
  ]
  const asked = []
  const router = new FreeRouter({ channels })
  const result = await withFetch(async url => {
    asked.push(url)
    if (url.startsWith('https://plain.test')) return refusal(429, 'rate limit')
    return sse('from the auto-router')
  }, () => router.run({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    emit: () => {},
  }))
  assert.equal(result.channel, 'auto')
  assert.equal(result.model, 'auto/free')
  assert.ok(asked[1].startsWith('https://auto.test'))
})

test('the answer arrives as harness chunks', async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  const chunks = []
  await withFetch(async () => sse('hello world'), () => router.run({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    emit: chunk => chunks.push(chunk),
  }))
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, 'hello world')
  assert.ok(chunks.some(chunk => chunk.type === 'block-start'))
  assert.ok(chunks.some(chunk => chunk.type === 'block-end'))
  assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, 'stop')
})

test('a lane with no credential is skipped rather than failing the turn', async () => {
  const channels = [
    { id: 'signed', name: 'Signed', tier: 'account', base: 'https://s.test/v1', auth: { kind: 'teleagent' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
    { id: 'free', name: 'Free', tier: 'keyless', base: 'https://f.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
  ]
  const router = new FreeRouter({ channels, readCredential: async () => undefined })
  const result = await withFetch(async () => sse('ok'), () => router.run({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    emit: () => {},
  }))
  assert.equal(result.channel, 'free')
})

test('the report says which lane is awake, which is cooling and why', async () => {
  const channels = [
    { id: 'a', name: 'A', tier: 'keyless', base: 'https://a.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
    { id: 'b', name: 'B', tier: 'account', base: 'https://b.test/v1', auth: { kind: 'teleagent' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
  ]
  const router = new FreeRouter({ channels, readCredential: async id => (id === 'b' ? { token: 'x' } : undefined) })

  const before = await router.report()
  assert.equal(before.ok, true)
  assert.equal(before.totalModels, 1)
  assert.equal(before.lanes.length, 2)
  // Nothing has been tried, so nothing is known yet.
  assert.equal(before.lanes[0].state, 'unknown')
  // The keyless lane needs no credential; the account lane has one.
  assert.equal(before.lanes[0].credential, 'none')
  assert.equal(before.lanes[1].credential, 'configured')

  // One refusal puts the lane to sleep, and the report says which kind.
  await withFetch(async () => refusal(429, 'rate limit reached'), () => assert.rejects(
    () => router.run({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      emit: () => {},
    }),
  ))
  const after = await router.report()
  const lane = after.lanes.find(row => row.id === 'a')
  assert.equal(lane.state, 'exhausted')
  assert.ok(lane.cooldownSeconds > 0)
  assert.match(lane.lastError, /rate limit/i)
  assert.equal(lane.failures, 1)
})

test('the report marks the lane that answered last', async () => {
  const channels = [
    { id: 'a', name: 'A', tier: 'keyless', base: 'https://a.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
  ]
  const router = new FreeRouter({ channels })
  await withFetch(async () => sse('ok'), () => router.run({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    emit: () => {},
  }))
  const report = await router.report()
  assert.equal(report.lanes[0].sticky, true)
  assert.equal(report.lanes[0].state, 'ready')
  assert.equal(report.lanes[0].successes, 1)
})
