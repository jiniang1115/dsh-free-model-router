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
 *   GH_OWNER   the account that owns the repository (default: the token's own)
 *   GH_REPO    the repository name (default: dsh-free-model-router)
 *   GH_VISIBILITY  public | private (default: public)
 *
 * The script creates the repository if it does not exist, pushes `main`, and
 * then verifies that the remote actually carries the tree — a push that
 * reports success but leaves the remote short is the failure worth catching.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

function git(args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

// 1. Who is publishing?
const whoRes = await fetch('https://api.github.com/user', { headers })
const who = await whoRes.json()
if (!whoRes.ok) {
  console.error(`the token was refused: ${whoRes.status} ${who.message ?? ''}`)
  process.exit(1)
}
const owner = process.env.GH_OWNER ?? who.login
console.log(`publishing as ${who.login} -> ${owner}/${REPO} (${VISIBILITY})`)

// 2. Create the repository unless it is already there.
const existing = await fetch(`https://api.github.com/repos/${owner}/${REPO}`, { headers })
if (existing.ok) {
  console.log(`repository already exists`)
} else {
  const created = await fetch('https://api.github.com/user/repos', {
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
try {
  git(['remote', 'get-url', 'origin'])
  git(['remote', 'set-url', 'origin', remote])
} catch {
  git(['remote', 'add', 'origin', remote])
}
git(['-c', `http.extraheader=${authHeader}`, 'push', '-u', 'origin', 'main'])
console.log('pushed main')

// 4. Verify the remote actually carries the tree.
const tree = await (await fetch(`https://api.github.com/repos/${owner}/${REPO}/contents/`, { headers })).json()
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
const tags = await (await fetch(`https://api.github.com/repos/${owner}/${REPO}/tags`, { headers })).json()
if (!Array.isArray(tags) || !tags.some(entry => entry.name === tag)) {
  try {
    git(['tag', '-a', tag, '-m', tag])
    git(['-c', `http.extraheader=${authHeader}`, 'push', 'origin', tag])
    console.log(`tagged ${tag}`)
  } catch (error) {
    console.warn(`the tag could not be pushed: ${error.message}`)
  }
}
