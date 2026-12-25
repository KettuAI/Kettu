import { mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { BotManager } from './manager'
import type { BotSessionBridge } from './manager-deps'
import { BotQueueDrainer } from './queue-drainer'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('BotQueueDrainer (#11700)', () => {
  it('preserves coalesced drain requests for other Bots and still runs onIdle when a pass throws', async () => {
    const passes: string[][] = []
    const errors: { error: unknown; bots: string[] }[] = []
    let idleCount = 0
    const drainer = new BotQueueDrainer(
      async (botIds) => {
        const list = [...botIds]
        passes.push(list)
        if (list.includes('botA')) {
          void drainer.drain(['botB'])
          throw new Error('transient disk error')
        }
      },
      () => {
        idleCount += 1
      },
      () => false,
      {
        onError: (error, botIds) => {
          errors.push({ error, bots: [...botIds] })
        },
        baseBackoffMs: 5_000,
      },
    )

    await drainer.drain(['botA'])

    expect(passes).toEqual([['botA'], ['botB']])
    expect(idleCount).toBe(1)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.bots).toEqual(['botA'])
    drainer.clear()
  })

  it('isolates a failed multi-bot batch so healthy Bots still run immediately while only the failing Bot backs off', async () => {
    const passes: string[][] = []
    let idleCount = 0
    const drainer = new BotQueueDrainer(
      async (botIds) => {
        const list = [...botIds]
        passes.push(list)
        if (list.includes('botA')) throw new Error('botA exploded')
      },
      () => {
        idleCount += 1
      },
      () => false,
      {
        onError: () => {},
        baseBackoffMs: 5_000,
      },
    )

    await drainer.drain(['botA', 'botB'])

    expect(passes).toEqual([['botA', 'botB'], ['botA'], ['botB']])
    expect(idleCount).toBe(1)
    drainer.clear()
  })

  it('backs off a persistently failing Bot exponentially without spinning and resets backoff after recovery', async () => {
    vi.useFakeTimers()
    let now = 10_000
    let attemptsA = 0
    let failA = true
    let idleCount = 0
    const drainer = new BotQueueDrainer(
      async (botIds) => {
        if (botIds.has('botA')) {
          attemptsA += 1
          if (failA) {
            // Re-entrant drain for the same failing Bot must not spin inside the active loop.
            void drainer.drain(['botA'])
            throw new Error(`fail #${attemptsA}`)
          }
        }
      },
      () => {
        idleCount += 1
        // Re-triggering the failing Bot from onIdle must also respect backoff instead of spinning.
        if (attemptsA === 1) void drainer.drain(['botA'])
      },
      () => false,
      {
        onError: () => {},
        now: () => now,
        baseBackoffMs: 1_000,
        maxBackoffMs: 4_000,
        maxAutoRetries: 3,
      },
    )

    await drainer.drain(['botA'])
    expect(attemptsA).toBe(1)
    expect(idleCount).toBe(1)

    // Repeated calls during backoff window (0..999ms) do not spin.
    now += 500
    await drainer.drain(['botA'])
    expect(attemptsA).toBe(1)

    // 1st backoff (1000ms) expires -> attempt #2 fails -> next backoff is 2000ms.
    now += 500
    await vi.advanceTimersByTimeAsync(1_000)
    expect(attemptsA).toBe(2)

    now += 1_500
    await vi.advanceTimersByTimeAsync(1_500)
    expect(attemptsA).toBe(2)

    // 2nd backoff (2000ms) expires -> attempt #3 fails -> next backoff is 4000ms.
    now += 500
    await vi.advanceTimersByTimeAsync(500)
    expect(attemptsA).toBe(3)

    // Recover before 3rd backoff expires -> succeeds and clears failure streak.
    failA = false
    now += 4_000
    await vi.advanceTimersByTimeAsync(4_000)
    expect(attemptsA).toBe(4)

    // After recovery, a fresh call runs immediately with no backoff delay.
    await drainer.drain(['botA'])
    expect(attemptsA).toBe(5)
    drainer.clear()
  })

  it('stops automatic retries after maxAutoRetries and cancels timers on clear/dispose', async () => {
    vi.useFakeTimers()
    let now = 20_000
    let attempts = 0
    let disposed = false

    const drainer = new BotQueueDrainer(
      async () => {
        attempts += 1
        throw new Error('always fails')
      },
      () => {},
      () => disposed,
      {
        onError: () => {},
        now: () => now,
        baseBackoffMs: 100,
        maxBackoffMs: 400,
        maxAutoRetries: 2,
      },
    )

    await drainer.drain(['botA'])
    expect(attempts).toBe(1)

    now += 100
    await vi.advanceTimersByTimeAsync(100)
    expect(attempts).toBe(2)

    now += 200
    await vi.advanceTimersByTimeAsync(200)
    expect(attempts).toBe(3)

    // Exceeded maxAutoRetries (2): no further automatic retries fire even after long idle.
    now += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    expect(attempts).toBe(3)

    disposed = true
    drainer.clear()
  })

  it('logs warnings and keeps draining other Bots via BotManager.scheduleDrainForBots without unhandled rejections', async () => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kettu-qdrain-mgr-')))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))

    const warnings: string[] = []
    let createdSessions = 0
    const bridge = {
      createMainSession: async () => ({ sessionId: `main-${++createdSessions}` }),
      createWorkSession: async () => ({
        sessionId: `work-${++createdSessions}`,
        branch: null,
        worktree: false,
      }),
      sendMessage: async () => {},
      readLatestReply: async () => 'done',
      archiveSession: async () => {},
      deleteSession: async () => {},
      countBotWorkSessions: () => 0,
      isSessionRunning: () => false,
      upsertReceiptJob: () => {},
      addHandoffEntry: () => null,
      updateHandoffEntry: () => {},
    } as BotSessionBridge

    const manager = new BotManager({
      userDataPath: dir,
      platform: process.platform as Platform,
      homeDir: dir,
      hostName: () => 'Test',
      settings: () => ({ ...DEFAULT_SETTINGS, bots: { maxConcurrent: 4 } }) as never,
      projects: () => [],
      agents: () => [],
      sessions: bridge,
      emit: () => {},
      log: (level, message) => {
        if (level === 'warn') warnings.push(message)
      },
      reportDebounceMs: 1,
    })
    cleanups.push(async () => {
      await manager.dispose()
    })
    await manager.load()

    const botA = await manager.create({ name: 'BotA', handle: 'bota', agentId: 'codex' })
    const botB = await manager.create({ name: 'BotB', handle: 'botb', agentId: 'codex' })

    const internal = manager as unknown as {
      scheduleDrainForBots(botIds: Iterable<string>): void
      drainQueueOnce(botIds: ReadonlySet<string>): Promise<void>
      wakeWaitingMessages(): void
    }
    const drained: string[][] = []
    let woke = 0
    const origWake = internal.wakeWaitingMessages.bind(manager)
    internal.wakeWaitingMessages = () => {
      woke += 1
      origWake()
    }
    internal.drainQueueOnce = async (botIds) => {
      const list = [...botIds]
      drained.push(list)
      if (list.includes(botA.id)) {
        internal.scheduleDrainForBots([botB.id])
        throw new Error('simulated drain failure')
      }
    }

    internal.scheduleDrainForBots([botA.id])

    await vi.waitFor(() => {
      expect(drained).toEqual([[botA.id], [botB.id]])
      expect(woke).toBeGreaterThanOrEqual(1)
    })
    expect(warnings.some((msg) => msg.includes('simulated drain failure'))).toBe(true)
  })
})
