// Integration tests proving slow dependencies do not stall AgentHost `host:ready`: deferred
// post-ready steps run after ready, pre-ready steps are bounded, newly created runs/drafts are
// preserved, and startup progress + step timing logs omit paths and command lines.

import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRequest } from '@shared/bots'
import type { HostToMain } from '@shared/host-control'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { hostSettings } from '../../main/settings-schema'
import { startOnRun } from '../acp/driver'
import { BotStorage } from '../bots/storage'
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

  it('cleans pending Bot work folder questions after a late bots.load success', async () => {
    const repo = path.join(dir, 'repo')
    const sessionId = 'bot-work-1'
    await mkdir(repo)
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            id: sessionId,
            agentId: 'codex',
            acpSessionId: 'acp-bot-1',
            projectPath: repo,
            title: 'Bot work',
            createdAt: 1,
            updatedAt: 1,
            lastViewedAt: null,
            parentId: null,
            origin: 'bot_work',
            description: null,
            branch: null,
          },
        ],
      }),
    )
    await writeFile(
      path.join(dir, 'state', 'folder-questions.json'),
      JSON.stringify({
        version: 1,
        sessions: {
          [sessionId]: {
            entryId: 'entry:bot-1',
            folder: repo,
            cwd: repo,
            servers: [],
            settings: { harness: 'codex', digest: 'd-1' },
          },
        },
      }),
    )
    const requestAt = (n: number, requestSessionId: string): BotRequest =>
      ({
        id: `req-bot-${n}`,
        botId: 'bot-old123',
        title: `Request ${n}`,
        prompt: 'Do it',
        source: { kind: 'main' },
        targetHostId: null,
        targetHostName: 'Test Mac',
        targetPlatform: 'darwin',
        projectPath: repo,
        projectName: 'repo',
        agentId: 'codex',
        model: null,
        scope: { level: 'edit', web: true },
        worktree: false,
        branch: null,
        sessionId: requestSessionId,
        status: 'delivered',
        summary: 'done',
        error: null,
        dedupKey: null,
        createdAt: 1_000 + n,
        updatedAt: 1_000 + n,
        startedAt: 1_000 + n,
        endedAt: 1_100 + n,
        archivedAt: null,
      }) as BotRequest
    const requests = Array.from({ length: 105 }, (_, index) =>
      requestAt(index + 1, index === 0 ? sessionId : `other-session-${index + 1}`),
    )
    const storage = new BotStorage(dir, () => {})
    await storage.saveRequests(requests)
    await storage.close()

    let releaseBots!: () => void
    const botsGate = new Promise<void>((resolve) => {
      releaseBots = resolve
    })
    const logs: string[] = []
    const recalled: string[][] = []
    let syncCalls = 0
    let loadCalls = 0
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
        timings: { stepMs: 250, quickStepMs: 150, slowStepWarnMs: 50 },
        log: (_level, message) => logs.push(message),
      },
      onCreated: (created) => {
        const bots = (
          created as unknown as {
            bots: {
              load: (options?: { deferChannelSync?: boolean }) => Promise<void>
              recallBotWorkRequestsForSessions: (
                ids: readonly string[],
                stopping?: () => boolean,
              ) => Promise<void>
              channels: { syncAll: () => Promise<void> }
            }
          }
        ).bots
        const originalLoad = bots.load.bind(bots)
        bots.load = async (options) => {
          loadCalls++
          await botsGate
          await originalLoad(options)
        }
        const originalRecall = bots.recallBotWorkRequestsForSessions.bind(bots)
        bots.recallBotWorkRequestsForSessions = async (ids, stopping) => {
          recalled.push([...ids])
          expect(stopping).toBeTypeOf('function')
          await originalRecall(ids, stopping)
        }
        bots.channels.syncAll = async () => {
          syncCalls++
        }
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    const outcome = await raceTimeout(startPromise, 2_000)
    expect(outcome).not.toBe('timeout')
    expect(ready).toBe(true)
    const host = outcome as AgentHost
    hosts.push(host)

    expect(logs.some((line) => line.includes('Startup step "bots" timed out'))).toBe(true)
    expect(loadCalls).toBe(1)
    expect(recalled).toEqual([])
    expect(syncCalls).toBe(0)
    expect(host.sessions.pendingBotWorkFolderQuestionIds()).toEqual([sessionId])

    releaseBots()
    await vi.waitFor(
      () => {
        expect(
          logs.some((line) => line.includes('Startup step "bots" finished in background')),
        ).toBe(true)
      },
      { timeout: 3_000 },
    )
    await vi.waitFor(() => {
      expect(host.sessions.pendingBotWorkFolderQuestionIds()).toEqual([])
      expect(syncCalls).toBe(1)
    })
    expect(recalled).toEqual([[sessionId]])
    expect(loadCalls).toBe(1)
    await vi.waitFor(async () => {
      const stored = JSON.parse(
        await readFile(path.join(dir, 'state', 'folder-questions.json'), 'utf8'),
      )
      expect(Object.keys(stored.sessions)).toEqual([])
    })
    expect((host.sessions as unknown as { live: Map<string, unknown> }).live.has(sessionId)).toBe(
      false,
    )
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

  it('waits for slow reminders.store.load before host:ready so setting a new reminder keeps existing ones', async () => {
    const stateDir = path.join(dir, 'state')
    await mkdir(stateDir, { recursive: true })
    const remindersPath = path.join(stateDir, 'reminders.json')
    const now = Date.now()
    const existingReminder = {
      id: 'rem-existing',
      sessionId: 'sess-1',
      at: now + 60 * 60_000,
      note: 'keep me',
      setAt: now - 1_000,
      updatedAt: now - 1_000,
      status: 'pending',
    }
    await writeFile(remindersPath, JSON.stringify({ version: 1, reminders: [existingReminder] }))

    let releaseReminders!: () => void
    const remindersGate = new Promise<void>((resolve) => {
      releaseReminders = resolve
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
        timings: { stepMs: 120, quickStepMs: 40, slowStepWarnMs: 2_000 },
      },
      onCreated: (created) => {
        const internal = created as unknown as {
          sessions: { has: (id: string) => boolean }
          reminders: { store: { load: () => Promise<void> } }
        }
        const origHas = internal.sessions.has.bind(internal.sessions)
        internal.sessions.has = (id: string) => id === 'sess-1' || id === 'sess-2' || origHas(id)
        const origLoad = internal.reminders.store.load.bind(internal.reminders.store)
        internal.reminders.store.load = async () => {
          await remindersGate
          return origLoad()
        }
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })

    // Exceeds quickStepMs (40 ms) and stepMs (120 ms): host:ready MUST still wait for reminders.
    expect(await raceTimeout(startPromise, 180)).toBe('timeout')
    expect(ready).toBe(false)

    releaseReminders()
    const host = await startPromise
    hosts.push(host)
    expect(ready).toBe(true)

    const store = (
      host as unknown as {
        reminders: {
          store: {
            set: (params: { sessionId: string; at: number; note?: string }) => unknown
            flush: () => Promise<void>
            list: () => Array<{ id: string; sessionId: string }>
          }
        }
      }
    ).reminders.store
    store.set({ sessionId: 'sess-2', at: Date.now() + 2 * 60 * 60_000, note: 'new one' })
    await store.flush()

    const saved = JSON.parse(await readFile(remindersPath, 'utf8')) as {
      reminders: Array<{ id: string; sessionId: string }>
    }
    expect(saved.reminders.map((r) => r.sessionId).sort()).toEqual(['sess-1', 'sess-2'])
  })

  it('rejects startup without overwriting reminders.json when reminders.store.load fails with EBUSY', async () => {
    const stateDir = path.join(dir, 'state')
    await mkdir(stateDir, { recursive: true })
    const remindersPath = path.join(stateDir, 'reminders.json')
    const initialJson = JSON.stringify({
      version: 1,
      reminders: [
        {
          id: 'rem-locked',
          sessionId: 'sess-1',
          at: Date.now() + 60 * 60_000,
          setAt: Date.now() - 1_000,
          updatedAt: Date.now() - 1_000,
          status: 'pending',
        },
      ],
    })
    await writeFile(remindersPath, initialJson)

    let ready = false
    const logs: string[] = []
    let createdHost: AgentHost | null = null

    await expect(
      AgentHost.start({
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
        onCreated: (created) => {
          createdHost = created
          const internal = created as unknown as {
            reminders: { store: { load: () => Promise<void> } }
          }
          internal.reminders.store.load = async () => {
            throw Object.assign(new Error(`EBUSY: resource busy ${remindersPath}`), {
              code: 'EBUSY',
            })
          }
        },
        send: (message) => {
          if (message.type === 'host:ready') ready = true
        },
      }),
    ).rejects.toMatchObject({ code: 'EBUSY' })

    if (createdHost) hosts.push(createdHost)
    expect(ready).toBe(false)
    expect(await readFile(remindersPath, 'utf8')).toBe(initialJson)
    expect(
      logs.some(
        (line) => line.includes('Startup step "reminders" failed') && line.includes('(EBUSY)'),
      ),
    ).toBe(true)
    expect(logs.every((line) => !line.includes(dir))).toBe(true)
  })

  it('waits for leftover provider-run SQLite mirror recovery before creating a new private run', async () => {
    const runsRoot = privateRunsFolder(dir)
    const userHome = path.join(dir, 'user-sqlite-home')
    const userDbDir = path.join(userHome, 'db')
    await mkdir(userDbDir, { recursive: true })
    const sourceDbPath = path.join(userDbDir, 'summaries.db')
    const initDb = new DatabaseSync(sourceDbPath)
    try {
      initDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE summaries (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        INSERT INTO summaries VALUES ('before-crash', 'Existing');
      `)
      initDb.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } finally {
      initDb.close()
    }

    // Create a leftover private run with an unsynced row in its SQLite mirror (simulating a crash).
    const crashedRun = await createPrivateRun(runsRoot, {
      files: {},
      env: {},
      args: [],
      mirrors: [
        {
          source: userHome,
          at: 'mirrored',
          overlay: {},
          sqliteFiles: ['db/summaries.db'],
        },
      ],
    })
    const mirroredDbPath = path.join(crashedRun.dir, 'mirrored', 'db', 'summaries.db')
    const crashWriter = new DatabaseSync(mirroredDbPath)
    try {
      crashWriter.prepare('INSERT INTO summaries VALUES (?, ?)').run('from-crash', 'Recovered')
    } finally {
      crashWriter.close()
    }
    await unlink(`${mirroredDbPath}-shm`).catch(() => {})

    let releaseRecovery!: () => void
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecovery = resolve
    })
    let recoveryStarted = false
    let recoveryCompleted = false
    let ready = false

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
        timings: { providerRunsWaitMs: 5_000 },
        stopLeftoverGateways: async (root, opts) => {
          recoveryStarted = true
          await recoveryGate
          return stopLeftoverGateways(root, { ...opts, deps: { alive: () => false } })
        },
        sweepPrivateRuns: async (root, opts) => {
          await sweepPrivateRuns(root, opts)
          recoveryCompleted = true
        },
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })
    hosts.push(host)
    expect(ready).toBe(true)
    await vi.waitFor(() => expect(recoveryStarted).toBe(true))

    const waitForProviderRuns = (host as unknown as { waitForProviderRuns: () => Promise<void> })
      .waitForProviderRuns

    let createdRunDir: string | null = null
    let recoveryDoneWhenCreated = false
    let closeConn!: () => void
    const closed = new Promise<void>((resolve) => {
      closeConn = resolve
    })

    const launchPromise = startOnRun(
      runsRoot,
      {
        env: {},
        mirrors: [
          {
            source: userHome,
            at: 'mirrored',
            overlay: {},
            sqliteFiles: ['db/summaries.db'],
          },
        ],
      },
      process.platform,
      () => ({ closed }),
      {
        waitForRunsReady: () => waitForProviderRuns(),
        createRun: async (root, input) => {
          recoveryDoneWhenCreated = recoveryCompleted
          const created = await createPrivateRun(root, input)
          createdRunDir = created.dir
          return created
        },
      },
    )

    // New run creation must wait while leftover SQLite recovery is still in flight.
    expect(await raceTimeout(launchPromise, 100)).toBe('timeout')
    expect(createdRunDir).toBeNull()

    releaseRecovery()
    await launchPromise

    expect(recoveryDoneWhenCreated).toBe(true)
    expect(createdRunDir).not.toBeNull()

    // The newly mirrored SQLite database includes the row recovered from the crashed run.
    const newMirroredDb = new DatabaseSync(
      path.join(createdRunDir!, 'mirrored', 'db', 'summaries.db'),
      {
        readOnly: true,
      },
    )
    try {
      expect(newMirroredDb.prepare('SELECT id, title FROM summaries ORDER BY id').all()).toEqual([
        { id: 'before-crash', title: 'Existing' },
        { id: 'from-crash', title: 'Recovered' },
      ])
    } finally {
      newMirroredDb.close()
    }

    closeConn()
    await vi.waitFor(async () => expect(await exists(createdRunDir!)).toBe(false))
  })

  it('bounds waiting on a stuck leftover provider-run recovery so new runs do not hang forever', async () => {
    const runsRoot = privateRunsFolder(dir)
    await mkdir(path.join(runsRoot, 'run-stuck'), { recursive: true })

    let releaseStuck!: () => void
    const stuckGate = new Promise<void>((resolve) => {
      releaseStuck = resolve
    })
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
        timings: { providerRunsWaitMs: 60 },
        log: (_level, message) => logs.push(message),
        stopLeftoverGateways: async () => {
          await stuckGate
          return 0
        },
        sweepPrivateRuns: async () => {},
      },
      send: () => {},
    })
    hosts.push(host)

    const waitForProviderRuns = (host as unknown as { waitForProviderRuns: () => Promise<void> })
      .waitForProviderRuns
    let closeConn!: () => void
    const closed = new Promise<void>((resolve) => {
      closeConn = resolve
    })

    const outcome = await raceTimeout(
      startOnRun(
        runsRoot,
        { files: { 'cfg.json': '{}' }, env: {} },
        process.platform,
        () => ({ closed }),
        { waitForRunsReady: () => waitForProviderRuns() },
      ),
      1_500,
    )
    expect(outcome).not.toBe('timeout')
    expect(
      logs.some((line) => line.includes('Timed out waiting for leftover provider run recovery')),
    ).toBe(true)
    expect(logs.every((line) => !line.includes(dir))).toBe(true)

    releaseStuck()
    closeConn()
  })

  it('finishes routines.reconcileActiveRuns before routines.start when slow or failing', async () => {
    // 1) Slow reconcile completes before routines.start() runs.
    let releaseReconcile!: () => void
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcile = resolve
    })
    const events: string[] = []
    let ready = false

    const host = await AgentHost.start({
      userDataPath: dir,
      homeDir: dir,
      appVersion: '0.1.109',
      platform: process.platform,
      nodeRuntime: { command: process.execPath, env: {} },
      fakeAgentPath: null,
      settings: hostSettings(DEFAULT_SETTINGS, 'en'),
      baseEnv: { PATH: '', HOME: dir, USERPROFILE: dir },
      onCreated: (created) => {
        const routines = (
          created as unknown as {
            routines: { reconcileActiveRuns: () => Promise<void>; start: () => void }
          }
        ).routines
        routines.reconcileActiveRuns = async () => {
          events.push('reconcile-start')
          await reconcileGate
          events.push('reconcile-end')
        }
        const origStart = routines.start.bind(routines)
        routines.start = () => {
          events.push('routines-start')
          origStart()
        }
      },
      send: (message) => {
        if (message.type === 'host:ready') ready = true
      },
    })
    hosts.push(host)

    expect(ready).toBe(true)
    expect(events).toEqual(['reconcile-start'])

    releaseReconcile()
    await vi.waitFor(() => {
      expect(events).toEqual(['reconcile-start', 'reconcile-end', 'routines-start'])
    })

    // 2) Failed reconcile still starts the routines scheduler afterwards.
    const dir2 = await mkdtemp(path.join(tmpdir(), 'kettu-startup-routines-fail-'))
    try {
      const failEvents: string[] = []
      const failLogs: string[] = []
      const host2 = await AgentHost.start({
        userDataPath: dir2,
        homeDir: dir2,
        appVersion: '0.1.109',
        platform: process.platform,
        nodeRuntime: { command: process.execPath, env: {} },
        fakeAgentPath: null,
        settings: hostSettings(DEFAULT_SETTINGS, 'en'),
        baseEnv: { PATH: '', HOME: dir2, USERPROFILE: dir2 },
        startup: {
          log: (_level, message) => failLogs.push(message),
        },
        onCreated: (created) => {
          const routines = (
            created as unknown as {
              routines: { reconcileActiveRuns: () => Promise<void>; start: () => void }
            }
          ).routines
          routines.reconcileActiveRuns = async () => {
            failEvents.push('reconcile-fail')
            throw Object.assign(new Error(`locked ${dir2}`), { code: 'SQLITE_BUSY' })
          }
          const origStart = routines.start.bind(routines)
          routines.start = () => {
            failEvents.push('routines-start')
            origStart()
          }
        },
        send: () => {},
      })
      hosts.push(host2)

      await vi.waitFor(() => {
        expect(failEvents).toEqual(['reconcile-fail', 'routines-start'])
      })
      expect(
        failLogs.some(
          (line) =>
            line.includes('Could not reconcile active routine runs') &&
            line.includes('(SQLITE_BUSY)'),
        ),
      ).toBe(true)
      expect(failLogs.every((line) => !line.includes(dir2))).toBe(true)
    } finally {
      for (const h of hosts.splice(1)) await h.shutdown()
      await rm(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
