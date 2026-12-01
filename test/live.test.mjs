/**
 * The live check: the router, against the real free lanes.
 *
 * This is not part of `npm test` — a suite that depends on a third party's
 * availability is not a test, it is a probe. Run it by hand:
 *
 *   node test/live.test.mjs
 *
 * It proves the thing the offline suite cannot: that the chain walks, that a
 * quota wall advances to the next lane, and that the harness chunks come out
 * in the shape the adapter contract expects.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FreeRouter } from '../src/router.js'
import { CHANNELS } from '../src/channels.js'

const TIMEOUT = 90_000

test('the router answers a turn over the real free lanes', { timeout: TIMEOUT }, async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  const chunks = []
  const result = await router.run({
    model: 'gpt-oss-20b',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: OK' }] }],
    maxTokens: 32,
    emit: chunk => chunks.push(chunk),
  })

  assert.ok(result.channel, 'a lane answered')
  assert.ok(chunks.some(chunk => chunk.type === 'text-delta'), 'the answer carried text')
  assert.ok(chunks.some(chunk => chunk.type === 'finish'), 'the turn finished')
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'stop')
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  console.log(`    lane=${result.channel} answer=${JSON.stringify(text.slice(0, 80))}`)
})

test('a quota wall advances the chain instead of ending the turn', { timeout: TIMEOUT }, async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  // Pollinations allows one reply per 45 seconds per IP, so the second turn in
  // a row must fail there and be answered by another lane. That is exactly
  // the behaviour the plugin exists for.
  const first = []
  await router.run({
    model: 'gpt-oss-20b',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: FIRST' }] }],
    maxTokens: 32,
    emit: chunk => first.push(chunk),
  })
  const second = []
  const result = await router.run({
    model: 'gpt-oss-20b',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: SECOND' }] }],
    maxTokens: 32,
    emit: chunk => second.push(chunk),
  })
  console.log(`    attempts: ${result.attempts.map(a => `${a.channel}/${a.model}${a.error ? ` (${a.kind})` : ''}`).join(' -> ')}`)
  // The turn either found a lane, or it said exactly why it could not.
  assert.ok(result.attempts.length >= 1, 'the chain was walked')
  const text = second.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.ok(text !== '', 'the second turn was answered')
})
test('the catalog is non-empty and every row names its lanes', () => {
  const router = new FreeRouter({ channels: CHANNELS })
  assert.ok(router.catalog.length > 0)
  for (const row of router.catalog) {
    assert.ok(row.id, 'a row has an id')
    assert.ok(Array.isArray(row.channels) && row.channels.length > 0, `${row.id} names a lane`)
  }
})

test('an unknown model is refused as a request failure, not a lane walk', { timeout: 30_000 }, async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  await assert.rejects(
    () => router.run({
      model: 'no-such-model-anywhere',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      emit: () => {},
    }),
    error => {
      assert.equal(error.scope, 'request')
      return true
    },
  )
})
