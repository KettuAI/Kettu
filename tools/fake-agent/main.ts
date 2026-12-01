// Runs the fake agent over stdio: `node tools/fake-agent/main.ts`, or with Electron's own
// Node.js through ELECTRON_RUN_AS_NODE=1. `--login` performs the terminal sign-in instead, and
// `--one-session` keeps one live session per process, as pi-acp 0.0.34 does.

import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { agentProtocolRouter } from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { createFakeAgent, loginMarkerPath } from './agent.ts'
import { createFakeV2Agent } from './v2.ts'

const env = process.env

function log(line: string): void {
  process.stderr.write(`${line}\n`)
}

if (process.argv.includes('--login')) {
  writeFileSync(loginMarkerPath(env), new Date().toISOString())
  process.stdout.write('Signed in to the fake agent. You can go back to Kettu.\n')
  process.exit(0)
}

if (env.FAKE_AGENT_IGNORE_SIGTERM === '1')
  process.on('SIGTERM', () => log('fake-agent: ignoring SIGTERM'))

// `detached` puts the child in a process group of its own, as Claude Code does with each command.
if (env.FAKE_AGENT_SPAWN_CHILD === '1' || env.FAKE_AGENT_SPAWN_CHILD === 'detached') {
  const script =
    env.FAKE_AGENT_IGNORE_SIGTERM === '1'
      ? "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
      : 'setInterval(() => {}, 1000)'
  const detached = env.FAKE_AGENT_SPAWN_CHILD === 'detached'
  const child = spawn(process.execPath, ['-e', script], {
    stdio: 'ignore',
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
    detached,
  })
  if (detached) child.unref()
  log(`fake-agent: child pid ${child.pid}`)
}

// A child in the agent's group that starts a command in a group of its own, as Claude Code's CLI
// does under its adapter; neither holds the agent's stdin, so neither ends with it.
if (env.FAKE_AGENT_SPAWN_CHILD === 'nested') {
  const script = [
    "const child = require('node:child_process').spawn(process.execPath,",
    "  ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true })",
    'child.unref()',
    'process.stderr.write(`fake-agent: grandchild pid ${child.pid}\\n`)',
    'setInterval(() => {}, 1000)',
  ].join('\n')
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  })
  log(`fake-agent: child pid ${child.pid}`)
}

const protocol = (env.FAKE_AGENT_PROTOCOL ?? 'v1').trim()
const v1App = createFakeAgent({
  env,
  log,
  oneSession: process.argv.includes('--one-session'),
})
const endpoint =
  protocol === 'v2'
    ? createFakeV2Agent({ env, log })
    : protocol === 'dual'
      ? agentProtocolRouter().withV1(v1App).withV2(createFakeV2Agent({ env, log }))
      : v1App

const connection = endpoint.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
)
log(`fake-agent: ready, pid ${process.pid}`)

void connection.closed.then(() => {
  if (env.FAKE_AGENT_IGNORE_EOF === '1') {
    log('fake-agent: stdin closed, staying alive')
    setInterval(() => {}, 1000)
    return
  }
  process.exit(0)
})
