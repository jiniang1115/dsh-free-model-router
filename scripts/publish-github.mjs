/**
 * Publish this plugin to GitHub.
 *
 * The token comes from the environment, never from a file in the repository
 * and never from a command line argument (both end up in shell history and in
 * the process list, where other processes on the machine can read them).
 *
 *   set GH_TOKEN=github_pat_...
 *   node scripts/publish-github.mjs
 *
 * Optional:
 *   GH_OWNER      the account that owns the repository (default: the token's own)
 *   GH_REPO       the repository name (default: dsh-free-model-router)
 *   GH_VISIBILITY public | private (default: public)
 *   GH_PROXY      an HTTP proxy for the calls and the push (default: none)
 *   GH_CA_FILE    the proxy's root certificate, when it intercepts TLS
 *
 * The script creates the repository if it does not exist, pushes `main`, and
 * then verifies that the remote actually carries the tree — a push that
 * reports success but leaves the remote short is the failure worth catching.
 *
 * Publishing to npm is a separate step, and it must name the public registry
 * explicitly: the machine's global npm configuration points at the company
 * Nexus mirror, and publishing there would deposit a personal package in the
 * company registry. The package's own `.npmrc` pins the public registry, and
 * `npm publish --registry=https://registry.npmjs.org/` says it again.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

const token = process.env.GH_TOKEN
if (!token) {
  console.error('GH_TOKEN is not set. Export a Personal Access Token with `repo` scope and run this again.')
  process.exit(2)
}

const REPO = process.env.GH_REPO ?? 'dsh-free-model-router'
const VISIBILITY = process.env.GH_VISIBILITY ?? 'public'
const DESCRIPTION = '免费模型路由器 —— 一个模型名，多条免密免费通道（Pollinations / Kilo / OVHcloud / 天翼 TeleAgent），额度耗尽自动换路。无需注册，无需 API Key。'

const headers = {
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'dsh-free-model-router-publish',
}

const root = path.resolve(import.meta.dirname, '..')

/**
 * The proxy's own root certificate.
 *
 * A MITM proxy presents a certificate for the tunneled host, signed by its
 * own root. Without that root the TLS handshake fails with "unable to
 * verify the first certificate" — which reads like a network fault and is
 * not one. `GH_CA_FILE` points at the root; without it the system trust
 * store is used, which is right for a host that reaches GitHub directly.
 */
function caBundle() {
  const file = process.env.GH_CA_FILE
  if (!file) return undefined
  try {
    return fs.readFileSync(file)
  } catch {
    console.warn(`GH_CA_FILE could not be read (${file}); the system trust store will be used`)
    return undefined
  }
}

const CA = caBundle()
const PROXY = process.env.GH_PROXY

/**
 * A fetch that goes through the local proxy when one is configured.
 *
 * The machine's system proxy is not read by Node, and a host that reaches
 * GitHub only through a local proxy would otherwise see every request fail
 * with a bare timeout. Node has no built-in proxy agent on every supported
 * line (`node:undici` is not one of them), and this script must not add a
 * dependency to a package that is otherwise dependency-free — so the proxy is
 * spoken directly: a CONNECT tunnel, then a TLS session over it.
 */
function connectThroughProxy(target, proxy) {
  const { hostname, port } = target
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port || 80) })
    socket.once('connect', () => {
      socket.write(`CONNECT ${hostname}:${port} HTTP/1.1\r\nHost: ${hostname}:${port}\r\n\r\n`)
    })
    let buffer = Buffer.alloc(0)
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) return
      socket.removeListener('data', onData)
      const head = buffer.subarray(0, end).toString('latin1')
      const status = Number(head.split(' ')[1])
      if (status !== 200) {
        socket.destroy()
        reject(new Error(`the proxy refused CONNECT with HTTP ${status}`))
        return
      }
      const secure = tls.connect({ socket, servername: hostname, ca: CA }, () => resolve(secure))
      secure.once('error', reject)
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

/**
 * Decode a chunked body.
 *
 * The chunks look like `<size in hex>\r\n<data>\r\n`; the size line is a
 * header, not content, and dropping the wrong half of the body is how a
 * perfectly good JSON answer turns into a line of hexadecimal noise.
 */
function decodeChunked(payload) {
  const out = []
  let rest = payload
  while (true) {
    const end = rest.indexOf('\r\n')
    if (end === -1) break
    const size = Number.parseInt(rest.slice(0, end).trim(), 16)
    if (!Number.isFinite(size) || size === 0) break
    out.push(rest.slice(end + 2, end + 2 + size))
    rest = rest.slice(end + 2 + size + 2)
  }
  return out.join('')
}

async function apiFetch(url, init = {}) {
  if (!PROXY) return fetch(url, init)
  const target = new URL(url)
  const socket = await connectThroughProxy(target, new URL(PROXY))
  const body = init.body
  const requestHeaders = {
    ...(init.headers ?? {}),
    host: target.host,
    ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }),
  }
  socket.write(`${init.method ?? 'GET'} ${target.pathname}${target.search} HTTP/1.1\r\n${Object.entries(requestHeaders).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\nConnection: close\r\n\r\n`)
  if (body !== undefined) socket.write(body)
  const chunks = []
  for await (const chunk of socket) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  const split = raw.indexOf('\r\n\r\n')
  if (split === -1) throw new Error('the proxied response had no header block')
  const head = raw.slice(0, split)
  let payload = raw.slice(split + 4)
  const status = Number(head.split(' ')[1])
  const responseHeaders = {}
  for (const line of head.split('\r\n').slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) responseHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
  }
  if (responseHeaders['transfer-encoding'] === 'chunked') payload = decodeChunked(payload)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => responseHeaders[String(name).toLowerCase()] ?? null },
    async text() { return payload },
    async json() { return JSON.parse(payload) },
  }
}

function git(args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180_000,
  })
}

// 1. Who is publishing?
const whoRes = await apiFetch('https://api.github.com/user', { headers })
const who = await whoRes.json()
if (!whoRes.ok) {
  console.error(`the token was refused: ${whoRes.status} ${who.message ?? ''}`)
  process.exit(1)
}
const owner = process.env.GH_OWNER ?? who.login
console.log(`publishing as ${who.login} -> ${owner}/${REPO} (${VISIBILITY})`)

// 2. Create the repository unless it is already there.
const existing = await apiFetch(`https://api.github.com/repos/${owner}/${REPO}`, { headers })
if (existing.ok) {
  console.log('repository already exists')
} else {
  const created = await apiFetch('https://api.github.com/user/repos', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: REPO,
      description: DESCRIPTION,
      private: VISIBILITY !== 'public',
      auto_init: false,
      has_issues: true,
      has_wiki: false,
    }),
  })
  const body = await created.json()
  if (!created.ok) {
    console.error(`creating the repository failed: ${created.status} ${body.message ?? ''}`)
    console.error('A fine-grained token needs "Administration: read and write" on the account,')
    console.error('and the account must allow it to create repositories.')
    process.exit(1)
  }
  console.log(`created ${body.full_name}`)
}

// 3. Push. The token is passed through an Authorization header rather than
//    embedded in the remote URL, so it never lands in `.git/config`.
const b64 = Buffer.from(`x-access-token:${token}`).toString('base64')
const authHeader = `Authorization: Basic ${b64}`
const remote = `https://github.com/${owner}/${REPO}.git`
const gitConfig = ['-c', `http.extraheader=${authHeader}`]
if (PROXY) gitConfig.push('-c', `http.proxy=${PROXY}`)
try {
  git(['remote', 'get-url', 'origin'])
  git(['remote', 'set-url', 'origin', remote])
} catch {
  git(['remote', 'add', 'origin', remote])
}

// The proxy drops a large request now and then; a few attempts is the
// difference between a publish and a retry by hand.
let pushed = false
for (let attempt = 1; attempt <= 6 && !pushed; attempt += 1) {
  try {
    const out = git([...gitConfig, 'push', '-u', 'origin', 'main'])
    if (out.trim() !== '') console.log(out.trim())
    pushed = true
  } catch (error) {
    const text = String(error.stderr ?? error.stdout ?? error.message)
    if (/Timed out|502|503|Connection reset/i.test(text) && attempt < 6) {
      console.log(`push attempt ${attempt} failed on the network; retrying`)
      await new Promise(resolve => setTimeout(resolve, 4000))
      continue
    }
    console.error(text.slice(0, 900))
    process.exit(1)
  }
}
console.log('pushed main')

// 4. Verify the remote actually carries the tree.
const tree = await (await apiFetch(`https://api.github.com/repos/${owner}/${REPO}/contents/`, { headers })).json()
const names = Array.isArray(tree) ? tree.map(entry => entry.name).sort() : []
const required = ['README.md', 'package.json', 'cordis.patch.yml', 'icon.svg', 'index.js', 'src', 'locale', 'LICENSE']
const missing = required.filter(name => !names.includes(name))
if (missing.length > 0) {
  console.error(`the remote is missing: ${missing.join(', ')}`)
  process.exit(1)
}
console.log(`verified: the remote carries ${names.length} entries, including everything the package needs`)
console.log(`https://github.com/${owner}/${REPO}`)

// 5. A tag, so the release is reachable by version.
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version
const tag = `v${version}`
const tags = await (await apiFetch(`https://api.github.com/repos/${owner}/${REPO}/tags`, { headers })).json()
if (!Array.isArray(tags) || !tags.some(entry => entry.name === tag)) {
  try {
    git(['tag', '-a', tag, '-m', tag])
    git([...gitConfig, 'push', 'origin', tag])
    console.log(`tagged ${tag}`)
  } catch (error) {
    console.warn(`the tag could not be pushed: ${error.message}`)
  }
}
