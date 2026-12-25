// Queued prompt pause-state preservation across Kettu-initiated releases vs user close / restart.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IdleSessionsSettings } from '@shared/idle-release'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import { AgentRequestError, type PromptResult, type SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { IdleRelease, type MemoryReading } from '../idle-release'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { ThreadStore } from '../threads/store'
import type { SessionEvents } from './deps'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface SentTurn {
  text: string
  acpSessionId: string
  gate: Deferred<PromptResult>
}

interface HarnessOptions {
  withThreads?: boolean
  idleSettings?: () => IdleSessionsSettings
  memoryReading?: () => MemoryReading
  runsHeld?: () => string | null
}

let tmpDir = ''
let repoDir = ''
const cleanups: (() => Promise<void>)[] = []

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-released-queue-'))
  repoDir = path.join(tmpDir, 'repo')
  await mkdir(repoDir, { recursive: true })
})

afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanups.splice(0)) await fn()
  await rm(tmpDir, { recursive: true, force: true })
})

async function createHarness(options: HarnessOptions = {}) {
  const dataDir = path.join(tmpDir, 'data')
  await mkdir(dataDir, { recursive: true })

  let nextAcp = 0
  let resumeError: Error | null = null
  let nextPromptError: Error | null = null
  let autoFinishPrompts = false
  let resumeCalls = 0
  let loadCalls = 0
  const closedAcp: string[] = []
  const sentTurns: SentTurn[] = []
  const targets = new Map<string, SessionTarget>()
  let activeAgents: AgentManager | null = null

  const makeConfig = (): ConfigOption[] => [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      value: 'default',
      choices: [{ value: 'default', name: 'Default' }],
    },
  ]

  const connection = {
    isClosed: false,
    closed: new Promise<void>(() => {}),
    register: (sid: string, target: SessionTarget) => {
      targets.set(sid, target)
    },
    unregister: (sid: string) => {
      targets.delete(sid)
    },
    reopen: () => {},
    newSession: vi.fn(async () => ({
      sessionId: `acp-${++nextAcp}`,
      config: makeConfig(),
      commands: [],
    })),
    resumeSession: vi.fn(async (sid: string) => {
      resumeCalls += 1
      if (resumeError) throw resumeError
      return { sessionId: sid, config: makeConfig(), commands: [] }
    }),
    loadSession: vi.fn(async (sid: string) => {
      loadCalls += 1
      if (resumeError) throw resumeError
      return { sessionId: sid, config: makeConfig(), commands: [] }
    }),
    closeSession: vi.fn(async (sid: string) => {
      closedAcp.push(sid)
    }),
    cancel: vi.fn(async () => {}),
    prompt: vi.fn(async (sid: string, blocks: readonly { type: string; text?: string }[]) => {
      const text = blocks
        .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
        .join('\n')
      if (nextPromptError) {
        const err = nextPromptError
        nextPromptError = null
        throw err
      }
      const gate = deferred<PromptResult>()
      sentTurns.push({ text, acpSessionId: sid, gate })
      if (autoFinishPrompts) {
        gate.resolve({ stopReason: 'end_turn', tokens: null, models: [] })
      }
      return gate.promise
    }),
  }

  const runtime = {
    agentId: 'claude-code' as AgentId,
    init: {
      capabilities: { resumeSession: true, loadSession: false, closeSession: true },
      agentInfo: null,
    },
    connection,
  }

  const buildManager = async () => {
    let notifySessions: (() => void) | null = null
    const idleRelease = options.idleSettings
      ? new IdleRelease({
          platform: 'darwin',
          settings: options.idleSettings,
          log: () => {},
          changed: () => notifySessions?.(),
          read: async () =>
            options.memoryReading?.() ?? { state: 'plenty', available: 60, pressure: 1 },
          totalBytes: () => 16 * 1024 * 1024 * 1024,
        })
      : undefined
    const threads = options.withThreads
      ? new ThreadStore({
          file: path.join(dataDir, 'threads.db'),
          createWorker: (data) => inThreadWorker(data),
          log: () => {},
        })
      : null
    const agents = {
      has: (id: AgentId) => id === 'claude-code',
      name: () => 'Claude Code',
      isDisabled: () => false,
      assertEnabled: () => {},
      signedIn: () => {},
      authRequired: () => {},
      status: () => ({
        state: 'ready',
        capabilities: { ...runtime.init.capabilities, steering: false },
        limits: [],
      }),
      runtime: () => runtime,
      ensureReady: async () => runtime,
      whileOpening: <T>(_id: AgentId, start: Promise<T>) => start,
      runningConfig: () => ({ folder: null, chosen: null }),
      environmentConfig: () => null,
      sessionsChanged: () => {},
      sessionActivityChanged: () => {},
      restoreConfig: (_id: AgentId, config: unknown) => config,
      context: () => false,
      contextEstimates: () => false,
      usesRouter: () => false,
      onExit: () => () => {},
      onSignedIn: () => () => {},
      onAccountChanged: () => () => {},
    } as unknown as AgentManager
    activeAgents = agents

    const file = sessionsFile(dataDir, () => {})
    const returned = returnedFile(dataDir, () => {})
    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      projects: {
        list: () => [{ path: repoDir, name: 'repo', addedAt: 1, lastOpenedAt: 1 }],
        find: (p: string) =>
          p === repoDir ? { path: repoDir, name: 'repo', addedAt: 1, lastOpenedAt: 1 } : undefined,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file,
      returned,
      portOpen: () => true,
      threads,
      reportsDir: path.join(dataDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () =>
        ({
          startModes: {},
          startedSessions: { working: null, reports: null, unarchived: null },
        }) as never,
      ...(options.runsHeld ? { runsHeld: options.runsHeld } : {}),
      ...(idleRelease ? { idleRelease } : {}),
      timings: {
        releaseHiddenMs: 60_000,
        releaseShownMs: 30 * 60_000,
        releaseUnusedMs: 60_000,
        checkpointMs: 5,
      },
    })
    notifySessions = () => sessions.idleRulesChanged()
    idleRelease?.start()
    await sessions.load()

    const stop = async () => {
      idleRelease?.stop()
      sessions.shutdown()
      await sessions.flush()
      await file.flush()
      await returned.flush()
      if (threads) await threads.close()
    }
    cleanups.push(stop)
    return { sessions, idleRelease, stop }
  }

  const first = await buildManager()
  const triggerRelease = async (sessions: SessionManager, id: string, why: string) => {
    const internal = sessions as unknown as {
      live: Map<string, object>
      releasing: Map<string, Promise<void>>
      release(live: object, why: string): void
    }
    const live = internal.live.get(id)
    expect(live).toBeDefined()
    internal.release(live!, why)
    await internal.releasing.get(id)
    expect(internal.live.has(id)).toBe(false)
  }

  const triggerAccountChanged = async (agentId: AgentId = 'claude-code') => {
    await activeAgents?.hooks?.accountChanged?.(agentId)
  }

  return {
    sessions: first.sessions,
    stopFirst: first.stop,
    restartManager: buildManager,
    sentTurns,
    closedAcp,
    get resumeCalls() {
      return resumeCalls
    },
    get loadCalls() {
      return loadCalls
    },
    setResumeError(error: Error | null) {
      resumeError = error
    },
    setNextPromptError(error: Error | null) {
      nextPromptError = error
    },
    setAutoFinishPrompts(value: boolean) {
      autoFinishPrompts = value
    },
    finishTurn(index: number, stopReason: StopReason = 'end_turn') {
      sentTurns[index]!.gate.resolve({ stopReason, tokens: null, models: [] })
    },
    triggerRelease,
    triggerAccountChanged,
  }
}

describe('queued prompts across Kettu-initiated session releases (#11901)', () => {
  it.each([
    ['with stored threads', true],
    ['without stored threads', false],
  ] as const)(
    'preserves unpaused queue across Kettu release (%s) and drains FIFO once each on reopen',
    async (_label, withThreads) => {
      const h = await createHarness({ withThreads })
      const created = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'turn-0' }],
      })
      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))

      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-1' }])
      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-2' }])

      // Kettu releases the session while the two queued messages are unpaused.
      await h.triggerRelease(h.sessions, created.id, 'account changed')

      // Reopen concurrently twice: must resume sending queued-1 then queued-2 once each in order.
      const [openA, openB] = await Promise.all([
        h.sessions.open(created.id),
        h.sessions.open(created.id),
      ])
      expect(openA.session.queuePaused).toBe(false)
      expect(openB.session.queuePaused).toBe(false)

      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(2))
      expect(h.sentTurns[1]!.text).toBe('queued-1')
      h.finishTurn(1)

      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(3))
      expect(h.sentTurns[2]!.text).toBe('queued-2')
      h.finishTurn(2)

      await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
      expect(h.sentTurns.map((turn) => turn.text)).toEqual(['turn-0', 'queued-1', 'queued-2'])
      expect((await h.sessions.open(created.id)).session.queue).toEqual([])
    },
  )

  it('keeps an already-paused queue paused across Kettu release', async () => {
    const h = await createHarness({ withThreads: true })
    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'turn-0' }],
    })
    await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
    await h.sessions.queue(created.id, [{ type: 'text', text: 'paused-1' }])

    // Cancelling the running turn intentionally pauses the queue.
    await h.sessions.cancel(created.id)
    h.finishTurn(0, 'cancelled')
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect((await h.sessions.open(created.id)).session.queuePaused).toBe(true)

    await h.triggerRelease(h.sessions, created.id, 'over limit')

    const reopened = await h.sessions.open(created.id)
    expect(reopened.session.queuePaused).toBe(true)
    expect(reopened.session.queue).toHaveLength(1)
    expect(h.sentTurns).toHaveLength(1)
  })

  it('still pauses queued messages after explicit user close or Kettu restart', async () => {
    // 1. Explicit user close pauses queued messages.
    {
      const h = await createHarness({ withThreads: true })
      const created = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'turn-0' }],
      })
      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
      await h.sessions.queue(created.id, [{ type: 'text', text: 'after-user-close' }])

      await h.sessions.close(created.id)
      const reopened = await h.sessions.open(created.id)
      expect(reopened.session.queuePaused).toBe(true)
      expect(reopened.session.queue).toHaveLength(1)
      expect(h.sentTurns).toHaveLength(1)
    }

    // 2. Host restart pauses queued messages, even if Kettu released the session before restart.
    {
      const h = await createHarness({ withThreads: true })
      const created = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'turn-0' }],
      })
      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
      await h.sessions.queue(created.id, [{ type: 'text', text: 'after-restart' }])
      await h.triggerRelease(h.sessions, created.id, 'account changed')

      await h.stopFirst()
      const restarted = await h.restartManager()
      const reopened = await restarted.sessions.open(created.id)
      expect(reopened.session.queuePaused).toBe(true)
      expect(reopened.session.queue).toHaveLength(1)
      expect(h.sentTurns).toHaveLength(1)
    }
  })

  it('does not release a session for out-of-view while unpaused queued messages remain', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'))

    let held: string | null = null
    const settings: IdleSessionsSettings = {
      release: 'custom',
      outOfView: 1,
      inView: 5,
      limit: null,
    }
    const h = await createHarness({
      idleSettings: () => settings,
      runsHeld: () => held,
    })

    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'turn-0' }],
    })
    await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
    h.sessions.show([created.id], 'win-1')

    // Queue a follow-up while temporarily holding new run starts so the session becomes idle
    // with an unpaused queued prompt still waiting.
    await h.sessions.queue(created.id, [{ type: 'text', text: 'waiting-unpaused' }])
    held = 'update in progress'
    h.finishTurn(0)
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    // Move out of view past the 1-minute outOfView window: must NOT release while queue is unpaused.
    h.sessions.show([], 'win-1')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(h.closedAcp).toEqual([])
    expect(h.sessions.summary(created.id).status).toBe('ready')

    // Release hold and verify the queued prompt runs; once drained and empty, out-of-view releases normally.
    held = null
    await h.sessions.open(created.id)
    await vi.waitFor(() => expect(h.sentTurns).toHaveLength(2))
    expect(h.sentTurns[1]!.text).toBe('waiting-unpaused')
    h.finishTurn(1)
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('closed'))
    expect(h.closedAcp).toHaveLength(1)
  })

  it('preserves FIFO order when a new message is sent to a Kettu-released session with unpaused queued messages', async () => {
    const h = await createHarness({ withThreads: true })
    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'turn-0' }],
    })
    await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
    await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-1' }])
    await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-2' }])

    await h.triggerRelease(h.sessions, created.id, 'account changed')

    // Sending a third message must not cut ahead of queued-1/queued-2 or leave the queue stalled.
    await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-3' }])

    await vi.waitFor(() => expect(h.sentTurns).toHaveLength(2))
    expect(h.sentTurns[1]!.text).toBe('queued-1')
    h.finishTurn(1)

    await vi.waitFor(() => expect(h.sentTurns).toHaveLength(3))
    expect(h.sentTurns[2]!.text).toBe('queued-2')
    h.finishTurn(2)

    await vi.waitFor(() => expect(h.sentTurns).toHaveLength(4))
    expect(h.sentTurns[3]!.text).toBe('queued-3')
    h.finishTurn(3)

    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.sentTurns.map((turn) => turn.text)).toEqual([
      'turn-0',
      'queued-1',
      'queued-2',
      'queued-3',
    ])
  })

  it('does not retry in a loop or lose messages when reopening after account change fails with auth_required or quota exhausted', async () => {
    // 1. Account changed to an unsigned-in account (auth_required on attach).
    {
      let held: string | null = null
      const h = await createHarness({ withThreads: true, runsHeld: () => held })
      const created = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'turn-0' }],
      })
      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-1' }])
      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-2' }])

      held = 'hold'
      h.finishTurn(0)
      await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

      await h.triggerAccountChanged('claude-code')
      const internal = h.sessions as unknown as {
        live: Map<string, object>
        releasing: Map<string, Promise<void>>
      }
      await internal.releasing.get(created.id)
      expect(internal.live.has(created.id)).toBe(false)

      held = null
      h.setResumeError(new AgentRequestError('auth_required', 'Please sign in'))
      await h.sessions.open(created.id)
      await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('auth_required'))
      const callsAfterFirst = h.resumeCalls
      expect(callsAfterFirst).toBe(1)

      // Opening again must not retry repeatedly, and queued-1 + queued-2 must both be preserved.
      const again = await h.sessions.open(created.id)
      expect(again.session.status).toBe('auth_required')
      expect(again.session.queuePaused).toBe(true)
      expect(again.session.queue.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'queued-2' }],
      ])
      expect(
        again.entries.some(
          (entry) =>
            entry.kind === 'user' &&
            entry.content.some((part) => part.type === 'text' && part.text === 'queued-1'),
        ),
      ).toBe(true)
      expect(h.resumeCalls).toBe(callsAfterFirst)
    }

    // 2. Account changed to an account whose quota is exhausted (prompt fails with out-of-credit / limit).
    {
      let held: string | null = null
      const h = await createHarness({ withThreads: true, runsHeld: () => held })
      const created = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'turn-0' }],
      })
      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-1' }])
      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-2' }])

      held = 'hold'
      h.finishTurn(0)
      await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

      await h.triggerAccountChanged('claude-code')
      const internal = h.sessions as unknown as {
        live: Map<string, object>
        releasing: Map<string, Promise<void>>
      }
      await internal.releasing.get(created.id)
      expect(internal.live.has(created.id)).toBe(false)

      held = null
      h.setNextPromptError(new AgentRequestError('agent_error', 'Credit balance is too low'))
      await h.sessions.open(created.id)
      await vi.waitFor(async () => {
        const snap = await h.sessions.open(created.id)
        expect(snap.session.queuePaused).toBe(true)
      })
      const callsAfterFirst = h.resumeCalls
      const turnsAfterFirst = h.sentTurns.length

      // Reopening again must not retry or drop queued-1 / queued-2.
      const again = await h.sessions.open(created.id)
      expect(again.session.queuePaused).toBe(true)
      expect(again.session.queue.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'queued-2' }],
      ])
      expect(
        again.entries.some(
          (entry) =>
            entry.kind === 'user' &&
            entry.content.some((part) => part.type === 'text' && part.text === 'queued-1'),
        ),
      ).toBe(true)
      expect(h.resumeCalls).toBe(callsAfterFirst)
      expect(h.sentTurns).toHaveLength(turnsAfterFirst)
    }

    // 3. Without stored threads (runOpening reconnect path): auth_required on reopen fails once,
    //    pauses the queue without retrying on subsequent open(), and preserves both queued items.
    {
      let held: string | null = null
      const h = await createHarness({ withThreads: false, runsHeld: () => held })
      const created = await h.sessions.create({
        agentId: 'claude-code',
        projectPath: repoDir,
        prompt: [{ type: 'text', text: 'turn-0' }],
      })
      await vi.waitFor(() => expect(h.sentTurns).toHaveLength(1))
      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-1' }])
      await h.sessions.queue(created.id, [{ type: 'text', text: 'queued-2' }])

      held = 'hold'
      h.finishTurn(0)
      await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))

      await h.triggerAccountChanged('claude-code')
      held = null
      h.setResumeError(new AgentRequestError('auth_required', 'Please sign in'))
      const firstOpen = await h.sessions.open(created.id)
      expect(firstOpen.session.status).toBe('auth_required')
      expect(firstOpen.session.queuePaused).toBe(true)
      expect(firstOpen.session.queue.map((item) => item.content)).toEqual([
        [{ type: 'text', text: 'queued-1' }],
        [{ type: 'text', text: 'queued-2' }],
      ])
      const callsAfterFirst = h.resumeCalls
      expect(callsAfterFirst).toBe(1)

      const secondOpen = await h.sessions.open(created.id)
      expect(secondOpen.session.status).toBe('auth_required')
      expect(secondOpen.session.queuePaused).toBe(true)
      expect(secondOpen.session.queue).toHaveLength(2)
      expect(h.resumeCalls).toBe(callsAfterFirst)
      expect(h.sentTurns).toHaveLength(1)
    }
  })
})
