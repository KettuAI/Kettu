#!/usr/bin/env node
// Plays the `mused` program for development: signs in to an account of `server.mjs` and hands its
// tool calls on to it.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

const ORIGIN = process.env.KETTU_FAKE_EXTERNAL ?? 'http://127.0.0.1:4790'
const file = path.join(process.env.MUSED_CONFIG_DIR, 'accounts/default/auth.json')

const ask = async (place, body) => {
  const request = { method: 'POST', body: JSON.stringify(body) }
  return (await fetch(`${ORIGIN}${place}`, request)).json()
}

const signedInAs = () => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).account
  } catch {
    return null
  }
}

if (process.argv.includes('login')) {
  // The time a person takes in the browser window.
  await new Promise((resolve) => setTimeout(resolve, 4000))
  const { next } = await ask('/control', {})
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ account: next.muse }))
  console.log(JSON.stringify({ ok: true }))
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) continue
    let result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mused' } }
    if (method === 'tools/call') {
      const call = { tool: params.name, args: params.arguments, account: signedInAs() }
      const answer = await ask('/mused', call).catch((error) => ({
        ok: false,
        error: String(error),
      }))
      result = {
        content: [{ type: 'text', text: JSON.stringify(answer) }],
        structuredContent: answer,
      }
    }
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }
}
