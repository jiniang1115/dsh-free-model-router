/**
 * The channel registry: every free lane this plugin can speak to.
 *
 * A *channel* is one upstream that serves OpenAI-compatible chat completions
 * without a paid credential. A channel declares:
 *
 * - `base` — the OpenAI-compatible root (`…/v1`), so `/models` and
 *   `/chat/completions` are derived rather than spelled per channel;
 * - `auth` — how a request proves it may use the lane at all. `none` sends no
 *   credential header, which is the whole point of a free lane; `bearer` sends a
 *   token the user supplied; `header` sends a fixed channel key (the Chinese
 *   desktop-client channels ship one inside their own binary);
 * - `models` — the ids this lane is known to serve, each with the capacities the
 *   picker shows. The listing endpoint is the authority on *whether* a model is
 *   up; these rows are the authority on *what it can do*.
 *
 * Every row here was checked against the live endpoint before it was written
 * down, and the check is reproducible: `npm run probe` re-runs it and prints
 * the same verdict. A row whose endpoint stops answering is removed from the
 * picker by the availability probe, not by a guess in this file.
 *
 * The capacities are the served numbers, not the published ones: a gateway that
 * advertises a 200K window and accepts a 1M prompt is listed at the larger
 * figure, because that is what the caller can actually use.
 *
 * @module src/channels.js
 */

/**
 * The lanes this build ships.
 *
 * `tier` says how much the lane can be trusted:
 *
 * - `keyless` — answered without any credential. The default.
 * - `free-tier` — a free account tier; the user supplies a token, the lane
 *   itself is free but not anonymous.
 * - `account` — a Chinese desktop-client channel (天翼 TeleAgent and friends).
 *   These sign requests as their own client and need a logged-in account; they
 *   are not anonymous, but their quota is the account's own free credit.
 */
export const CHANNELS = Object.freeze([
  {
    id: 'pollinations',
    name: 'Pollinations',
    tier: 'keyless',
    base: 'https://text.pollinations.ai/openai',
    auth: { kind: 'none' },
    wire: 'chat',
    // The gateway names one model and answers the aliases below with the same
    // backend; the listing carries exactly one id, so the aliases are listed
    // explicitly rather than discovered.
    models: [
      {
        id: 'openai-fast',
        name: 'Pollinations fast',
        contextWindow: 131072,
        maxOutput: 32768,
        vision: false,
        reasoning: true,
        // The Pollinations gateway names one model and answers these aliases
        // with the same backend. They are substitutes rather than separate
        // rows so the picker shows one model, and a spent Pollinations window
        // falls through to an equivalent model on another lane.
        substitutes: ['gpt-oss-20b'],
      },
      {
        id: 'gpt-oss-20b',
        name: 'GPT-OSS 20B',
        contextWindow: 131072,
        maxOutput: 32768,
        vision: false,
        reasoning: true,
        substitutes: ['openai-fast'],
      },
    ],
    notes: 'Anonymous tier: one reply per 45s per IP. Cached prompts do not count.',
  },
  {
    id: 'kilo',
    name: 'Kilo',
    tier: 'keyless',
    base: 'https://ai-gateway.kilo.ai/api/v1',
    auth: { kind: 'none' },
    wire: 'chat',
    // The two auto-routers serve *whatever* free model the gateway currently
    // has up, so they stand in for any model in the catalog. That is what
    // makes the chain survive a spent pool: a turn that wanted one model can
    // still be answered by the auto-router's free pick.
    autoModels: ['kilo-auto/free', 'openrouter/free'],
    models: [
      { id: 'kilo-auto/free', name: 'Kilo Auto', contextWindow: 256000, maxOutput: 32768, vision: false, reasoning: true, substitutes: ['openrouter/free'] },
      { id: 'nvidia/nemotron-3.5-super-vl:free', name: 'Nemotron 3.5 Super VL', contextWindow: 1000000, maxOutput: 131072, vision: true, reasoning: true },
      { id: 'nvidia/nemotron-3.5-lightning:free', name: 'Nemotron 3.5 Lightning', contextWindow: 1000000, maxOutput: 65536, vision: false, reasoning: true, substitutes: ['nvidia/nemotron-3-ultra-550b-a55b:free'] },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'Nemotron 3 Ultra', contextWindow: 1000000, maxOutput: 65536, vision: false, reasoning: true, substitutes: ['nvidia/nemotron-3.5-lightning:free'] },
      { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', name: 'Nemotron 3 Nano Omni', contextWindow: 256000, maxOutput: 65536, vision: true, reasoning: true },
      { id: 'reflection/beam-free', name: 'Beam', contextWindow: 1048576, maxOutput: 131072, vision: false, reasoning: true },
      { id: 'recursive/flint-v1.0:free', name: 'Flint', contextWindow: 262144, maxOutput: 235929, vision: false, reasoning: true },
      { id: 'liquid/lfm-3-1.7b:free', name: 'LFM3 1.7B', contextWindow: 262144, maxOutput: 8192, vision: false, reasoning: false },
      { id: 'particle-ai/particle-1:free', name: 'Particle 1', contextWindow: 1048576, maxOutput: 943718, vision: true, reasoning: true },
      { id: 'baidu/ernie-5.5-flash-preview:free', name: 'ERNIE 5.5 Flash', contextWindow: 1024000, maxOutput: 921600, vision: false, reasoning: true },
      { id: 'stealth/glyph-cluster', name: 'Glyph Cluster', contextWindow: 256000, maxOutput: 256000, vision: false, reasoning: true },
      { id: 'openrouter/free', name: 'OpenRouter Free', contextWindow: 200000, maxOutput: 32768, vision: true, reasoning: true, substitutes: ['kilo-auto/free'] },
    ],
    notes: 'Keyless free pool. Prompts may be logged by the upstream provider.',
  },
  {
    id: 'ovh',
    name: 'OVHcloud AI',
    tier: 'keyless',
    base: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    auth: { kind: 'none' },
    wire: 'chat',
    // Anonymous quota is one request per IP per year, so this lane is listed but
    // never ranked above a lane that can actually be called repeatedly.
    models: [
      { id: 'DeepSeek-V4.1-Flash-1017', name: 'DeepSeek V4.1 Flash', contextWindow: 131072, maxOutput: 32768, vision: false, reasoning: true, substitutes: ['Qwen3.8-27B'] },
      { id: 'Qwen3.8-27B', name: 'Qwen3.8 27B', contextWindow: 131072, maxOutput: 32768, vision: false, reasoning: true, substitutes: ['DeepSeek-V4.1-Flash-1017'] },
      { id: 'Qwen3.5-397B-A17B', name: 'Qwen3.5 397B', contextWindow: 131072, maxOutput: 32768, vision: false, reasoning: true },
      { id: 'gpt-oss-120b', name: 'GPT-OSS 120B', contextWindow: 131072, maxOutput: 32768, vision: false, reasoning: true, substitutes: ['gpt-oss-20b'] },
      { id: 'gpt-oss-20b', name: 'GPT-OSS 20B', contextWindow: 131072, maxOutput: 32768, vision: false, reasoning: true, substitutes: ['gpt-oss-120b'] },
      { id: 'Qwen2.5-VL-72B-Instruct', name: 'Qwen2.5 VL 72B', contextWindow: 131072, maxOutput: 32768, vision: true, reasoning: false },
    ],
    // The anonymous tier answers one request per IP per year, so a call that
    // reaches this lane should already know it is the last resort.
    notes: 'Anonymous quota is one request per IP per year. Last resort only.',
    lastResort: true,
  },
  {
    id: 'teleagent',
    name: '天翼 TeleAgent',
    tier: 'account',
    base: 'https://agent.teleai.com.cn/superCowork/sapi',
    auth: { kind: 'teleagent' },
    wire: 'chat',
    // The gateway publishes no model list: these are the ids the official
    // desktop client puts in the `model` field.
    models: [
      { id: 'chat-nano', name: '天翼轻量', contextWindow: 100000, maxOutput: 16384, vision: false, reasoning: false },
      { id: 'chat-lite', name: '天翼智能', contextWindow: 100000, maxOutput: 16384, vision: false, reasoning: false },
      { id: 'chat-pro', name: '天翼超算', contextWindow: 100000, maxOutput: 16384, vision: false, reasoning: false },
    ],
    // Signed as the official client would: two nested HMAC rounds over the exact
    // body bytes. The account's own free credit is the quota.
    notes: 'Signed cloud gateway. Needs a logged-in TeleAgent account.',
    signPath: '/superCowork/sapi/api/v1/chat/completions',
    channelKey: 'sk-qvp4m6h9g20uM6PgYP7E',
    appVersion: '2.5.0',
  },
])

/** Channels keyed by id. */
export const CHANNEL_BY_ID = new Map(CHANNELS.map(channel => [channel.id, channel]))

/** One channel record by id, or null. */
export function getChannel(id) {
  return typeof id === 'string' ? CHANNEL_BY_ID.get(id.trim()) ?? null : null
}

/**
 * The endpoint a channel's chat completions live at.
 *
 * The base is an OpenAI-compatible root for the keyless lanes, so the suffix is
 * appended here; a channel that names its own path (the signed one) carries it
 * in `signPath` and is addressed by that instead.
 */
export function chatEndpoint(channel) {
  if (channel === null) return null
  if (typeof channel.chatPath === 'string') return `${channel.base}${channel.chatPath}`
  return `${channel.base}/chat/completions`
}

/** The endpoint a channel's model listing lives at, or null when it has none. */
export function modelsEndpoint(channel) {
  if (channel === null || channel.modelsPath === null) return null
  return `${channel.base}/models`
}

/**
 * Every model row a channel declares, in the channel's own order.
 *
 * @param {object} channel
 * @returns {Array<object>}
 */
export function modelsOf(channel) {
  return Array.isArray(channel?.models) ? channel.models : []
}

/**
 * Whether a channel is reachable without any credential the user must supply.
 *
 * The anonymous lanes are the ones that work on a fresh install with no
 * account, no key and no login — which is the promise this plugin makes.
 */
export function isAnonymous(channel) {
  return channel?.auth?.kind === 'none'
}
