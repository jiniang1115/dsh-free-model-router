/**
 * The TeleAgent (天翼) signing scheme.
 *
 * The Chinese desktop client does not send a bearer token; it signs each
 * request as itself. The signature is two nested HMAC-SHA256 rounds over the
 * exact bytes that go on the wire:
 *
 *   K        = the third dot-segment (the JWT signature) of the `X-Token`
 *   m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
 *   sig1     = hex(HMAC_SHA256(K, m1))
 *   bodyHash = hex(SHA256(exact body bytes))
 *   m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce,
 *               appVersion, bodyHash].join("\n")
 *   sig2     = hex(HMAC_SHA256(sig1, m2))
 *
 * The traps are all load-bearing, and each one is a different refusal the
 * gateway answers with an opaque status:
 *
 * - round 1 joins with `/`, round 2 with `\n` — they are different;
 * - the key is the JWT's signature segment, not the channel key;
 * - the timestamp is unix **seconds**; milliseconds draw a clock-skew refusal;
 * - the body hash must cover the bytes actually transmitted, so the caller
 *   hands over the exact string it is about to send rather than a re-serialized
 *   copy of the same object;
 * - the header sign version is `v1`, the in-message scheme is
 *   `superagent-auth-v1`;
 * - the encoding is lowercase hex;
 * - the nonce is a hyphenated UUID, reused in m1, m2 and the header.
 *
 * @module src/teleagent.js
 */

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'

/** The in-message scheme constant. Not the header value. */
export const SIGN_SCHEME = 'superagent-auth-v1'

/** The sign-version header value. Only `v1` is accepted. */
export const SIGN_VERSION = 'v1'

/** The base62 alphabet the client's tracking ids use. */
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function base62(length) {
  let out = ''
  for (let index = 0; index < length; index += 1) out += B62[randomBytes(1)[0] % 62]
  return out
}

/**
 * A tracking id shaped like the client's own (`<prefix>_<12hex><14base62>`).
 *
 * Not signature-checked; it only has to look like the other ids in the
 * request so the gateway's logs group the turn correctly.
 */
export function trackingId(prefix) {
  const inverted = (~Date.now()) >>> 0
  const hex = (inverted.toString(16) + randomBytes(3).toString('hex')).slice(0, 12).padEnd(12, '0')
  return `${prefix}_${hex}${base62(14)}`
}

/**
 * A UUIDv7, matching the client's `X-Request-Id`.
 */
export function uuidv7() {
  const bytes = randomBytes(16)
  const ms = Date.now()
  bytes[0] = (ms / 2 ** 40) & 0xff
  bytes[1] = (ms / 2 ** 32) & 0xff
  bytes[2] = (ms / 2 ** 24) & 0xff
  bytes[3] = (ms / 2 ** 16) & 0xff
  bytes[4] = (ms / 2 ** 8) & 0xff
  bytes[5] = ms & 0xff
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Extract the HMAC key from an `X-Token` of the form `<tenant>:<JWT>`.
 *
 * @param {string} token
 * @returns {string} the JWT signature segment
 */
export function signingKeyOf(token) {
  const jwt = String(token ?? '').includes(':')
    ? String(token).split(':').slice(1).join(':')
    : String(token ?? '')
  const parts = jwt.split('.')
  if (parts.length < 3 || !parts[2]) {
    throw new Error('the TeleAgent token is not in the <tenant>:<JWT> shape, so no signing key can be derived')
  }
  return parts[2]
}

/**
 * Compute the `X-Superagent-Signature` value for one request.
 *
 * @param {object} args
 * @param {string} args.token - the full `X-Token`
 * @param {string} args.installId - the stable install id
 * @param {number} args.tsSec - unix seconds
 * @param {string} args.nonce - a hyphenated UUID
 * @param {string|Buffer} args.body - the exact bytes that will be transmitted
 * @param {string} [args.method]
 * @param {string} [args.signPath] - the path as it appears in the signed message
 * @param {string} [args.appVersion]
 * @returns {string} 64-char lowercase hex
 */
export function computeSignature({ token, installId, tsSec, nonce, body, method = 'POST', signPath, appVersion }) {
  const key = signingKeyOf(token)
  // Round 1 — "/" separators, keyed by the JWT signature segment.
  const m1 = [SIGN_SCHEME, token, installId, String(tsSec), nonce].join('/')
  const sig1 = createHmac('sha256', key).update(m1, 'utf8').digest('hex')
  // Round 2 — "\n" separators, keyed by the hex string from round 1.
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  const bodyHash = createHash('sha256').update(bytes).digest('hex')
  const m2 = [SIGN_SCHEME, method.toUpperCase(), signPath, String(tsSec), nonce, appVersion, bodyHash].join('\n')
  return createHmac('sha256', sig1).update(m2, 'utf8').digest('hex')
}

/**
 * Build the complete header set for one inference request.
 *
 * @param {object} args
 * @param {{token: string, device_id?: string, install_id?: string}} args.credential
 * @param {string|Buffer} args.body - the exact body bytes
 * @param {string} args.url - the full endpoint
 * @param {string} args.path - the path the signature covers
 * @param {string} args.channelKey - the channel key the client embeds
 * @param {string} args.appVersion
 * @returns {Record<string,string>}
 */
export function buildHeaders({ credential, body, url, path, channelKey, appVersion }) {
  const token = credential?.token
  if (!token) throw new Error('the TeleAgent lane needs a logged-in account before it can sign a request')
  const installId = credential.install_id ?? credential.installId ?? ''
  if (!installId) throw new Error('the TeleAgent credential is incomplete: it carries no install id')

  const tsSec = Math.floor(Date.now() / 1000)
  const nonce = randomUUID()
  const signature = computeSignature({ token, installId, tsSec, nonce, body, method: 'POST', signPath: path, appVersion })
  const sessionId = trackingId('ses')

  const headers = {
    accept: 'text/event-stream',
    authorization: `Bearer ${channelKey}`,
    'cache-control': 'no-cache',
    'content-type': 'application/json',
    'user-agent': 'super-agent/1.0',
    'x-app-version': appVersion,
    'x-message-id': trackingId('msg'),
    'x-request-id': uuidv7(),
    'x-route-target': 'ops-gateway',
    'x-session-id': sessionId,
    'x-superagent-nonce': nonce,
    'x-superagent-sign-version': SIGN_VERSION,
    'x-superagent-signature': signature,
    'x-superagent-timestamp': String(tsSec),
    'x-teleai-client-type': 'desktop',
    'x-teleai-root-session-id': sessionId,
    'x-teleai-run-unit-type': 'agent_loop',
    'x-teleai-upstream-request-id': randomUUID(),
    'x-token': token,
  }
  if (credential.device_id) headers['x-superagent-device-id'] = credential.device_id
  if (installId) headers['x-superagent-install-id'] = installId
  // `url` is accepted so the caller can compute the path in one place; it is
  // not needed here because the signed path is passed explicitly.
  void url
  return headers
}
