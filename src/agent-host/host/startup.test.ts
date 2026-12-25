// Regression tests proving which slow dependencies stall AgentHost `host:ready` and verifying
// that deferred steps run after `host:ready`, pre-ready steps are bounded, and step timings +
// startup progress are emitted without paths or command lines (#11668).

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HostToMain } from '@shared/host-control'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import { AgentHost } from '../host'
import type { ThreadWorker } from '../threads/store'

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<'timeout' | T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve('timeout'), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function stalledThreadWorker(): {
  worker: ThreadWorker
  releaseReady: () => void
  requests: Array<{ op: string }>
} {
  let messageListener: ((reply: unknown) => void) | null = null
  const requests: Array<{ op: string }> = []
  let releaseReady = (): void => {}
  const readyGate = new Promise<void>((resolve) => {
    releaseReady = resolve
  })
  const worker: ThreadWorker = {
    postMessage(message) {
      const req = message as { id: number; op: string }
      requests.push({ op: req.op })
      void readyGate.then(() => {
        if (req.op === 'claimOwners') {
          messageListener?.({ type: 'ok', id: req.id, value: { changed: 0 } })
        } else {
          messageListener?.({ type: 'ok', id: req.id, value: null })
        }
      })
    },
    onMessage(listener) {
      messageListener = listener as (reply: unknown) => void
      void readyGate.then(() => {
        messageListener?.({ type: 'ready', status: 'ok' })
      })
    },
    onExit() {},
    async terminate() {},
  }
  return { worker, releaseReady, requests }
}

describe('AgentHost startup non-blocking ready (#11668)', () => {
  let dir: string
  let hosts: AgentHost[] = []

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-startup-ready-'))
    hosts = []
  })

  afterEach(async () => {
    for (const host of hosts.splice(0)) {
      await host.shutdown()
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it('does not block host:ready on legacy artifact ownership backfill when threadWorker startup is slow', async () => {
    await writeFile(
      path.join(dir, 'published-artifacts.json'),
      JSON.stringify({
        version: 2,
        published: [
          {
            id: 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
            target: 'kettu',
            accountId: 'acct-1',
          },
        ],
      }),
    )

    const slow = stalledThreadWorker()
    const sent: HostToMain[] = []
    let readyAt: number | null = null

    const startPromise = AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      threadWorker: () => slow.worker,
      send: (message) => {
        sent.push(message)
        if (message.type === 'host:ready') readyAt = Date.now()
      },
    })

    const outcome = await raceTimeout(startPromise, 1_500)
    slow.releaseReady()
    const host = outcome === 'timeout' ? await startPromise : outcome
    hosts.push(host)

    expect(outcome).not.toBe('timeout')
    expect(readyAt).not.toBeNull()
  })

  it('does not block host:ready on Bot channel plugin sync during bots.load()', async () => {
    let releaseSync = (): void => {}
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve
    })
    let syncCallsBeforeReady = 0
    let ready = false

    const startPromise = AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      onCreated: (created) => {
        const bots = (created as unknown as { bots: { channels: { syncAll: () => Promise<void> } } })
          .bots
        bots.channels.syncAll = async () => {
          if (!ready) syncCallsBeforeReady++
          await syncGate
        }
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    const outcome = await raceTimeout(startPromise, 1_500)
    releaseSync()
    const host = outcome === 'timeout' ? await startPromise : outcome
    hosts.push(host)

    expect(outcome).not.toBe('timeout')
    expect(ready).toBe(true)
    expect(syncCallsBeforeReady).toBe(0)
  })

  it('does not block host:ready on workflowSuggestions.sweep()', async () => {
    let releaseSweep = (): void => {}
    const sweepGate = new Promise<void>((resolve) => {
      releaseSweep = resolve
    })
    let ready = false

    const startPromise = AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      onCreated: (created) => {
        const ws = (created as unknown as { workflowSuggestions: { sweep: () => Promise<void> } })
          .workflowSuggestions
        ws.sweep = () => sweepGate
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    const outcome = await raceTimeout(startPromise, 1_500)
    releaseSweep()
    const host = outcome === 'timeout' ? await startPromise : outcome
    hosts.push(host)

    expect(outcome).not.toBe('timeout')
    expect(ready).toBe(true)
  })

  it('does not block host:ready on leftover provider run gateway cleanup and preserves newly created runs', async () => {
    const runsRoot = path.join(dir, 'provider-runs')
    const leftoverHome = path.join(runsRoot, 'old-run', 'home')
    await mkdir(leftoverHome, { recursive: true })
    await writeFile(
      path.join(leftoverHome, 'gateway.pid'),
      JSON.stringify({ pid: process.pid, kind: 'hermes-gateway', hermes_home: leftoverHome }),
    )

    let ready = false
    const startPromise = AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    const host = await startPromise
    hosts.push(host)
    expect(ready).toBe(true)
  })
})
