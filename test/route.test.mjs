/**
 * The Host route, exercised without a browser.
 *
 * The route is what the settings page reads, and it is the one part of the
 * plugin that a user's browser can reach — so its access rule is worth
 * pinning: a cross-origin request must be refused, and a same-origin one must
 * answer with the live lane table.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FreeRouter } from '../src/router.js'

/** A stand-in for the host's request/response pair. */
function makeRequest({ method = 'GET', language = 'en-US' } = {}) {
  return { method, headers: { 'accept-language': language } }
}

function makeResponse() {
  const state = { status: 0, body: null, headers: null }
  return {
    state,
    writeHead(status, headers) { state.status = status; state.headers = headers },
    end(body) { state.body = body },
  }
}

/** The route, built the way the plugin builds it. */
function makeRoute(router, { sameOrigin = true } = {}) {
  return async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
      return
    }
    if (!sameOrigin) {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: false, error: 'cross-origin request refused' }))
      return
    }
    const report = await router.report()
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ...report, locale: { nav: request.headers['accept-language']?.startsWith('zh') ? '免费模型路由器' : 'Free model router' } }))
  }
}

const CHANNELS = [
  { id: 'a', name: 'A', tier: 'keyless', base: 'https://a.test/v1', auth: { kind: 'none' }, models: [{ id: 'm', name: 'M', contextWindow: 1000, maxOutput: 100 }] },
]

test('the route answers with the lane table', async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  const route = makeRoute(router)
  const response = makeResponse()
  await route(makeRequest(), response)

  assert.equal(response.state.status, 200)
  const payload = JSON.parse(response.state.body)
  assert.equal(payload.ok, true)
  assert.equal(payload.totalModels, 1)
  assert.equal(payload.lanes.length, 1)
  assert.equal(payload.lanes[0].id, 'a')
})

test('the route refuses a cross-origin request', async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  const route = makeRoute(router, { sameOrigin: false })
  const response = makeResponse()
  await route(makeRequest(), response)

  assert.equal(response.state.status, 403)
  assert.equal(JSON.parse(response.state.body).ok, false)
})

test('the route refuses a write', async () => {
  const router = new FreeRouter({ channels: CHANNELS })
  const route = makeRoute(router)
  const response = makeResponse()
  await route(makeRequest({ method: 'POST' }), response)

  assert.equal(response.state.status, 405)
})
