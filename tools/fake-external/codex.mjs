#!/usr/bin/env node
// Plays `codex app-server` for development, as far as signing in to ChatGPT goes. Without a folder
// of its own it is signed in as Ada, as the computer's Codex would be.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

const ORIGIN = process.env.KETTU_FAKE_EXTERNAL ?? 'http://127.0.0.1:4790'
const own = process.env.CODEX_HOME?.includes(`${path.sep}external${path.sep}`)
const file = own ? path.join(process.env.CODEX_HOME, 'fake-auth.json') : null

const who = () => {
  if (!file) return process.env.FAKE_CODEX_SIGNED_OUT ? null : 'ada'
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).account : null
}

const write = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

const answers = {
  initialize: () => ({ userAgent: 'fake' }),
  'account/read': () => {
    const account = who()
    if (!account) return { account: null, requiresOpenaiAuth: true }
    const workspaceRouting = { chatgptAccountId: `acct-${account}`, backendOrigin: ORIGIN }
    return { account: { type: 'chatgpt', email: `${account}@example.com`, workspaceRouting } }
  },
  getAuthStatus: () => {
    const account = who()
    const exp = Math.floor(Date.now() / 1000) + 3600
    return account
      ? { authMethod: 'chatgpt', authToken: `${encode({})}.${encode({ exp })}.${account}` }
      : { authMethod: null, authToken: null }
  },
  'account/login/start': () => {
    const loginId = 'login-1'
    setTimeout(() => {
      void fetch(`${ORIGIN}/control`, { method: 'POST', body: '{}' })
        .then((response) => response.json())
        .then(({ next }) => {
          writeFileSync(file, JSON.stringify({ account: next.dots }))
          write({ method: 'account/login/completed', params: { loginId, success: true } })
        })
    }, 3000)
    return { type: 'chatgpt', loginId, authUrl: `${ORIGIN}/login` }
  },
  'account/login/cancel': () => ({}),
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const answer = answers[method]
  if (answer) write({ id, result: answer(params) })
  else write({ id, error: { code: -32601, message: `No method ${method}` } })
}
