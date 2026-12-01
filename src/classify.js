/**
 * Failure classification: what a refusal means, and therefore whether the
 * router should try the next lane.
 *
 * The router's whole value is knowing the difference between "this lane is
 * spent" and "this request was wrong". Retrying a malformed request on the
 * next lane burns the next lane's quota to reproduce the same error; retrying a
 * quota wall on the same lane burns nothing but time. So every refusal is
 * sorted into exactly one scope:
 *
 * - `request` — the request itself is unacceptable (bad model id, malformed
 *   body, a tool schema the upstream rejected). Re-sending it elsewhere
 *   reproduces the refusal, so the router stops.
 * - `account` — this credential is spent, expired or throttled. Another lane
 *   with its own credential may still answer, so the router moves on — and this
 *   lane is put to sleep for a while.
 * - `provider` — the upstream itself is refusing (region lock, a hard capacity
 *   wall). Another lane may answer, so the router moves on.
 * - `transient` — a blip. Retry the same lane after a short backoff.
 *
 * The codes are the harness's own provider-neutral vocabulary, so a turn that
 * ends in a failure reads the same here as it does in every other provider.
 *
 * @module src/classify.js
 */

/** Harness-neutral failure codes. */
export const CODE = Object.freeze({
  region: 'REGION_BLOCKED',
  quota: 'RATE_LIMIT',
  exhausted: 'QUOTA_EXHAUSTED',
  credential: 'INVALID_CREDENTIAL',
  authorization: 'AUTHORIZATION_REQUIRED',
  laneLocked: 'LANE_LOCKED',
  permission: 'PERMISSION_DENIED',
  transport: 'TRANSPORT',
  timeout: 'TIMEOUT',
  server: 'SERVER',
  client: 'CLIENT_ERROR',
  empty: 'EMPTY_RESPONSE',
  aborted: 'ABORTED',
})

/** A classified failure. `scope` decides whether the router advances. */
export class RoutedError extends Error {
  constructor(message, code, details = {}) {
    super(message)
    this.name = 'RoutedError'
    this.code = code
    Object.assign(this, details)
  }
}

/** How long a lane stays asleep after a given failure. */
export const COOLDOWN = Object.freeze({
  quota: 60_000,
  exhausted: 15 * 60_000,
  credential: 10 * 60_000,
  authorization: 30 * 60_000,
  region: 60 * 60_000,
  laneLocked: 60 * 60_000,
  permission: 5 * 60_000,
  provider: 60_000,
  transient: 5_000,
})

/**
 * Phrase rules, consulted before the status.
 *
 * The order inside this table is load-bearing: the first matching phrase wins,
 * so the specific ones come first. "rate limit" before "overloaded" matters
 * because a message can mention both and the rate limit is the account's
 * problem while the overload is the provider's.
 */
const TEXT_RULES = Object.freeze([
  ['free limit reached', 'quota'],
  ['free usage limit', 'quota'],
  ['rate limit', 'quota'],
  ['too many requests', 'quota'],
  ['quota exceeded', 'exhausted'],
  ['insufficient_quota', 'exhausted'],
  ['requires an active subscription', 'exhausted'],
  ['payment required', 'exhausted'],
  ['not available in your country', 'region'],
  ['region', 'region'],
  ['unsupported sign version', 'credential'],
  ['invalid api key', 'credential'],
  ['invalid_api_key', 'credential'],
  ['unauthorized', 'credential'],
  ['no credentials', 'credential'],
  ['authorization required', 'authorization'],
  ['free tier error', 'laneLocked'],
  ['request not allowed', 'permission'],
  ['forbidden', 'permission'],
  ['improperly formed request', 'request'],
  ['invalid_request_error', 'request'],
  ['model is unavailable', 'request'],
  ['model_not_found', 'request'],
  ['does not support', 'request'],
  ['maximum context length', 'request'],
  ['context_length_exceeded', 'request'],
  ['overloaded', 'provider'],
  ['capacity', 'provider'],
  ['service unavailable', 'provider'],
  ['bad gateway', 'provider'],
])

/** Status fallback, consulted only when no phrase matched. */
const STATUS_RULES = Object.freeze({
  400: 'request',
  401: 'credential',
  402: 'exhausted',
  403: 'permission',
  404: 'request',
  408: 'transient',
  425: 'transient',
  429: 'quota',
  500: 'transient',
  502: 'transient',
  503: 'transient',
  504: 'transient',
  529: 'provider',
})

/** The scope each kind of failure lands in. */
const SCOPES = Object.freeze({
  request: 'request',
  quota: 'account',
  exhausted: 'account',
  credential: 'account',
  authorization: 'account',
  region: 'provider',
  laneLocked: 'provider',
  permission: 'account',
  provider: 'provider',
  transient: 'transient',
})

/** The harness code each kind of failure reports. */
const CODES = Object.freeze({
  request: CODE.client,
  quota: CODE.quota,
  exhausted: CODE.exhausted,
  credential: CODE.credential,
  authorization: CODE.authorization,
  region: CODE.region,
  laneLocked: CODE.laneLocked,
  permission: CODE.permission,
  provider: CODE.server,
  transient: CODE.server,
})

function textOf(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  try { return JSON.stringify(value) ?? '' } catch { return '' }
}

/**
 * Classify one upstream refusal.
 *
 * @param {object} input
 * @param {number} [input.status] - the HTTP status
 * @param {string} [input.message] - the upstream's own message
 * @param {unknown} [input.body] - the parsed or raw error envelope
 * @param {number} [input.retryAfterMs] - what the upstream asked for
 * @returns {{kind: string, scope: string, code: string, cooldownMs: number, retryAfterMs?: number, status?: number, message: string}}
 */
export function classify({ status, message, body, retryAfterMs } = {}) {
  const envelope = body !== null && typeof body === 'object' ? body : {}
  const error = envelope.error !== null && typeof envelope.error === 'object' ? envelope.error : envelope
  const upstreamMessage = typeof error.message === 'string' && error.message !== ''
    ? error.message
    : typeof message === 'string' && message !== '' ? message : `upstream HTTP ${status ?? '?'}`
  const haystack = `${textOf(upstreamMessage)} ${textOf(error.type)} ${textOf(error.code)} ${textOf(body)}`.toLowerCase()

  let kind = null
  for (const [phrase, verdict] of TEXT_RULES) {
    if (haystack.includes(phrase)) { kind = verdict; break }
  }
  if (kind === null && Number.isInteger(status)) kind = STATUS_RULES[status] ?? null
  if (kind === null) kind = 'transient'

  const scope = SCOPES[kind] ?? 'transient'
  let cooldownMs = COOLDOWN[kind] ?? COOLDOWN.transient
  // An upstream that states its own wait overrides the default: a gateway
  // answering 429 with `retry-after: 37` means "ask again in 37 seconds", and
  // sitting on our own longer default would waste a minute of the user's
  // time — while honouring a shorter one is what the upstream asked for. The
  // floor keeps a silly value from turning the lane into a hot loop.
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) cooldownMs = Math.max(1000, retryAfterMs)

  return {
    kind,
    scope,
    code: CODES[kind] ?? CODE.server,
    cooldownMs,
    ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs } : {}),
    ...(Number.isInteger(status) ? { status } : {}),
    message: upstreamMessage,
  }
}

/**
 * Whether a failure means "try the next lane".
 *
 * A request-scoped failure is the caller's own problem: the next lane would
 * reject the identical body, so advancing only spends another lane's quota to
 * reach the same answer. Everything else is worth one more try elsewhere.
 */
export function shouldAdvance(verdict) {
  return verdict !== null && typeof verdict === 'object' && verdict.scope !== 'request'
}

/**
 * The socket-level facts behind a transport failure.
 *
 * Node's fetch collapses every DNS, TCP and TLS refusal into
 * `TypeError: fetch failed`, and the reason a user could act on lives one or
 * two `cause` links deeper.
 */
export function transportCause(error) {
  const parts = []
  let node = error
  for (let depth = 0; depth < 3 && node?.cause !== undefined; depth += 1) {
    node = node.cause
    if (node === null || typeof node !== 'object') break
    const code = typeof node.code === 'string' && node.code !== '' ? node.code : ''
    const line = typeof node.message === 'string' ? node.message.split('\n')[0].trim() : ''
    if (line === '' && code === '') continue
    const fact = line === '' || line.includes(code) ? (line === '' ? code : line) : `${line} (${code})`
    if (!parts.includes(fact)) parts.push(fact)
  }
  return parts.length > 0 ? ` — ${parts.join('; ')}` : ''
}

/**
 * A refusal that a front proxy answered with a whole HTML page.
 *
 * The status alone misfiles it — a WAF's 403 is not a bad credential — and
 * the markup buries the one useful fact, so it reduces to one readable line.
 */
export function errorPageMessage(text, status) {
  const head = String(text ?? '')
  if (/^\s*<(!doctype|html)/i.test(head)) {
    return `the gateway's front proxy answered HTTP ${status} with an HTML error page — usually a WAF or body-size limit, not the request`
  }
  return head.slice(0, 300) || `HTTP ${status}`
}

/** One readable line for a verdict, for the settings surface and the log. */
export function describeVerdict(verdict) {
  if (verdict === null || typeof verdict !== 'object') return 'unknown'
  const scope = verdict.scope ?? 'transient'
  const cooldown = verdict.cooldownMs > 0 ? `cooldown ${Math.round(verdict.cooldownMs / 1000)}s` : 'no cooldown'
  const status = Number.isInteger(verdict.status) ? ` · HTTP ${verdict.status}` : ''
  return `${verdict.kind ?? 'unknown'}/${scope} · ${cooldown}${status}`
}
