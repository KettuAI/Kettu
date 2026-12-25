// Integration tests proving slow dependencies do not stall AgentHost `host:ready`: deferred
// post-ready steps run after ready, pre-ready steps are bounded, newly created runs/drafts are
// preserved, and startup progress + step timing logs omit paths and command lines.

import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostToMain } from '@shared/host-control'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import { flagSettingsFolder, writeFlagSettings } from '../claude/flag-settings'
import { AgentHost } from '../host'
import { stopLeftoverGateways } from '../providers/hermes-gateway'
import { createPrivateRun, privateRunsFolder, sweepPrivateRuns } from '../providers/private-run'
import type { ThreadWorker } from '../threads/store'

const exists = (target: string): Promise<boolean> =>
  access(target).then(
    () => true,
    () => false,
  )

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<'timeout' | T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve('timeout'), ms)
    timer.unref?.()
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

function controllableThreadWorker(
  options: { stallOps?: ReadonlySet<string>; stallAll?: boolean } = {},
): {
  createWorker: () => ThreadWorker
  release: () => void
  ops: string[]
} {
  const ops: string[] = []
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })

  const answerFor = (req: {
    id: number
    op: string
    call?: { name?: string }
  }): { type: 'result'; id: number; value: unknown } => {
    if (req.op === 'task' && req.call?.name === 'all') {
      return { type: 'result', id: req.id, value: [] }
    }
    if (req.op === 'autofix' && req.call?.name === 'all') {
      return { type: 'result', id: req.id, value: [] }
    }
    if (req.op === 'routine' && req.call?.name === 'active') {
      return { type: 'result', id: req.id, value: [] }
    }
    if (req.op === 'artifact' && req.call?.name === 'claimOwners') {
      return { type: 'result', id: req.id, value: { changed: 1 } }
    }
    if (req.op === 'artifact' && req.call?.name === 'activeCommentBatches') {
      return { type: 'result', id: req.id, value: [] }
    }
    if (req.op === 'artifact' && req.call?.name === 'purge') {
      return { type: 'result', id: req.id, value: [] }
    }
    if (req.op === 'bots' && req.call?.name === 'requestWindow') {
      return { type: 'result', id: req.id, value: { rows: [], tails: {}, starts: [] } }
    }
    if (req.op === 'bots') {
      return { type: 'result', id: req.id, value: [] }
    }
    return { type: 'result', id: req.id, value: null }
  }

  const createWorker = (): ThreadWorker => {
    let messageListener: ((reply: unknown) => void) | null = null
    return {
      postMessage(message) {
        const req = message as { id: number; op: string; call?: { name?: string } }
        const key = req.call?.name ? `${req.op}.${req.call.name}` : req.op
        ops.push(key)
        const shouldStall =
          options.stallAll === true ||
          options.stallOps?.has(key) === true ||
          options.stallOps?.has(req.op) === true
        const reply = () => {
          messageListener?.(answerFor(req))
        }
        if (shouldStall) void gate.then(reply)
        else queueMicrotask(reply)
      },
      onMessage(listener) {
        messageListener = listener as (reply: unknown) => void
        const emitReady = () => {
          messageListener?.({ type: 'ready', status: 'ok' })
        }
        if (options.stallAll) void gate.then(emitReady)
        else queueMicrotask(emitReady)
      },
      onExit() {},
      async terminate() {},
    }
  }
  return { createWorker, release, ops }
}

describe('AgentHost startup non-blocking ready', () => {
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

  it('does not block host:ready on legacy artifact ownership backfill or autofix/routine SQLite reads', async () => {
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

    const slow = controllableThreadWorker({
      stallOps: new Set(['artifact.claimOwners', 'autofix.all', 'routine.active']),
    })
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
      threadWorker: () => slow.createWorker(),
      send: (message) => {
        sent.push(message)
        if (message.type === 'host:ready') readyAt = Date.now()
      },
    })

    const outcome = await raceTimeout(startPromise, 1_500)
    expect(outcome).not.toBe('timeout')
    expect(readyAt).not.toBeNull()

    const host = outcome as AgentHost
    hosts.push(host)

    // Backfill and routine active reconcile start right after host:ready without blocking it.
    await vi.waitFor(() => {
      expect(slow.ops).toContain('artifact.claimOwners')
      expect(slow.ops).toContain('routine.active')
    })

    slow.release()
    await vi.waitFor(() => {
      expect(slow.ops).toContain('autofix.all')
      expect(sent.some((message) => message.type === 'host:artifacts-changed')).toBe(true)
    })
  })

  it('bounds a fully stalled threadWorker during tasks.load and releases live-activity only after it settles', async () => {
    const slow = controllableThreadWorker({ stallAll: true })
    const sent: HostToMain[] = []
    const logs: string[] = []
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
      threadWorker: () => slow.createWorker(),
      startup: {
        timings: { stepMs: 250, quickStepMs: 150, slowStepWarnMs: 50 },
        log: (_level, message) => logs.push(message),
      },
      send: (message) => {
        sent.push(message)
        if (message.type === 'host:ready') ready = true
      },
    })

    const outcome = await raceTimeout(startPromise, 2_000)
    expect(outcome).not.toBe('timeout')
    expect(ready).toBe(true)

    const host = outcome as AgentHost
    hosts.push(host)

    expect(logs.some((line) => line.includes('Startup step "tasks" timed out'))).toBe(true)
    // Live activity stays gated while tasks.load is still finishing in the background.
    expect(sent.some((message) => message.type === 'host:live-activity')).toBe(false)

    slow.release()
    await vi.waitFor(
      () => {
        expect(
          logs.some((line) => line.includes('Startup step "tasks" finished in background')),
        ).toBe(true)
      },
      { timeout: 3_000 },
    )
  })

  it('does not block host:ready on Bot channel plugin sync during bots.load()', async () => {
    let releaseSync = (): void => {}
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve
    })
    let syncCallsBeforeReady = 0
    let syncCallsAfterReady = 0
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
        const bots = (
          created as unknown as { bots: { channels: { syncAll: () => Promise<void> } } }
        ).bots
        bots.channels.syncAll = async () => {
          if (!ready) syncCallsBeforeReady++
          else syncCallsAfterReady++
          await syncGate
        }
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    const outcome = await raceTimeout(startPromise, 1_500)
    expect(outcome).not.toBe('timeout')
    expect(ready).toBe(true)
    expect(syncCallsBeforeReady).toBe(0)
    expect(syncCallsAfterReady).toBe(1)

    releaseSync()
    hosts.push(outcome as AgentHost)
  })

  it('does not block host:ready on workflowSuggestions.sweep()', async () => {
    let releaseSweep = (): void => {}
    const sweepGate = new Promise<void>((resolve) => {
      releaseSweep = resolve
    })
    let sweepCalledBeforeReady = false
    let sweepCalledAfterReady = false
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
        ws.sweep = () => {
          if (!ready) sweepCalledBeforeReady = true
          else sweepCalledAfterReady = true
          return sweepGate
        }
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    const outcome = await raceTimeout(startPromise, 1_500)
    expect(outcome).not.toBe('timeout')
    expect(ready).toBe(true)
    expect(sweepCalledBeforeReady).toBe(false)
    expect(sweepCalledAfterReady).toBe(true)

    releaseSweep()
    hosts.push(outcome as AgentHost)
  })

  it('defers leftover provider run and flag settings cleanup past host:ready while preserving newly created runs', async () => {
    const runsRoot = privateRunsFolder(dir)
    const leftoverRun = path.join(runsRoot, 'run-old')
    const leftoverHome = path.join(leftoverRun, 'home')
    await mkdir(leftoverHome, { recursive: true })
    await writeFile(
      path.join(leftoverHome, 'gateway.pid'),
      JSON.stringify({ pid: 999_999, kind: 'hermes-gateway', hermes_home: leftoverHome }),
    )
    const flagDir = flagSettingsFolder(dir)
    await mkdir(flagDir, { recursive: true })
    const oldFlagFile = path.join(flagDir, 'old-flag.json')
    await writeFile(oldFlagFile, '{"stale":true}')

    let releaseGatewayStop!: () => void
    const gatewayGate = new Promise<void>((resolve) => {
      releaseGatewayStop = resolve
    })
    let gatewayStopStarted = false
    let cleanupDone!: () => void
    const cleanupFinished = new Promise<void>((resolve) => {
      cleanupDone = resolve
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
      startup: {
        stopLeftoverGateways: async (root, opts) => {
          gatewayStopStarted = true
          await gatewayGate
          return stopLeftoverGateways(root, {
            ...opts,
            deps: { alive: () => false },
          })
        },
        sweepPrivateRuns: async (root, opts) => {
          await sweepPrivateRuns(root, opts)
          cleanupDone()
        },
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    const outcome = await raceTimeout(startPromise, 1_500)
    expect(outcome).not.toBe('timeout')
    expect(ready).toBe(true)
    hosts.push(outcome as AgentHost)

    await vi.waitFor(() => expect(gatewayStopStarted).toBe(true))

    // Create a brand-new provider run and flag settings file while leftover cleanup is still running.
    const freshRun = await createPrivateRun(runsRoot, {
      files: { 'config.json': '{"active":true}' },
      env: {},
      args: [],
    })
    const freshFlagFile = await writeFlagSettings(flagDir, { model: 'claude-sonnet-4-5' })

    releaseGatewayStop()
    await cleanupFinished

    // Leftover entries are gone; newly created run and flag file remain intact.
    expect(await exists(leftoverRun)).toBe(false)
    expect(await exists(oldFlagFile)).toBe(false)
    expect(await exists(freshRun.dir)).toBe(true)
    expect(await exists(freshFlagFile)).toBe(true)

    await freshRun.remove()
  })

  it('emits startup progress messages and logs step timings without file paths or command lines', async () => {
    const sent: HostToMain[] = []
    const logs: string[] = []

    const host = await AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      startup: {
        log: (_level, message) => logs.push(message),
      },
      send: (message) => sent.push(message),
    })
    hosts.push(host)

    const progressSteps = sent
      .filter(
        (m): m is Extract<HostToMain, { type: 'host:startup-progress' }> =>
          m.type === 'host:startup-progress',
      )
      .map((m) => m.step)
    const readyIndex = sent.findIndex((m) => m.type === 'host:ready')

    expect(readyIndex).toBeGreaterThan(0)
    expect(progressSteps).toContain('folder-change')
    expect(progressSteps).toContain('stores')
    expect(progressSteps).toContain('bots')
    expect(progressSteps).toContain('tasks')
    expect(progressSteps).toContain('plugin-recalls')
    expect(progressSteps.every((step) => /^[a-z0-9._-]+$/i.test(step))).toBe(true)

    const summaryLine = logs.find((line) => line.startsWith('Startup ready in '))
    expect(summaryLine).toBeDefined()
    expect(summaryLine).toContain('folder-change=')
    expect(summaryLine).toContain('stores=')
    expect(summaryLine).toContain('bots=')
    expect(summaryLine).toContain('tasks=')
    // No paths or command lines may appear in startup timing logs.
    for (const line of logs) {
      expect(line).not.toContain(dir)
      expect(line).not.toContain(process.execPath)
    }
  })

  it('keeps plugin scripts unregistered until plugin-recalls settles when bounded out', async () => {
    let releaseRecalls!: () => void
    const recallsGate = new Promise<void>((resolve) => {
      releaseRecalls = resolve
    })
    let scriptsSyncedBeforeRecalls = false
    let recallsSettled = false
    let scriptsSynced = false

    const startPromise = AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      startup: {
        timings: { stepMs: 200, quickStepMs: 120 },
      },
      onCreated: (created) => {
        const internal = created as unknown as {
          pluginRecalls: { read: () => Promise<void> }
          pluginScripts: { sync: (scripts: unknown[]) => Promise<void> }
        }
        const origRead = internal.pluginRecalls.read.bind(internal.pluginRecalls)
        internal.pluginRecalls.read = async () => {
          await recallsGate
          recallsSettled = true
          return origRead()
        }
        const origSync = internal.pluginScripts.sync.bind(internal.pluginScripts)
        internal.pluginScripts.sync = async (scripts) => {
          if (!recallsSettled) scriptsSyncedBeforeRecalls = true
          scriptsSynced = true
          return origSync(scripts)
        }
      },
      send: () => {},
    })

    const outcome = await raceTimeout(startPromise, 2_000)
    expect(outcome).not.toBe('timeout')
    hosts.push(outcome as AgentHost)

    expect(scriptsSyncedBeforeRecalls).toBe(false)
    expect(scriptsSynced).toBe(false)

    releaseRecalls()
    await vi.waitFor(() => expect(scriptsSynced).toBe(true), { timeout: 2_000 })
    expect(scriptsSyncedBeforeRecalls).toBe(false)
  })
})
