import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentId, ConfigOption, StopReason } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, PromptResult, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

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

const tempDirs: string[] = []
const managers: SessionManager[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function createUndoHarness() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-unqueue-undo-'))
  tempDirs.push(dir)
  const repoDir = path.join(dir, 'repo')
  await mkdir(repoDir, { recursive: true })

  let clock = 10_000
  let acpSeq = 0
  const promptGates: Deferred<PromptResult>[] = []
  const releasedAttachments: string[][] = []
  const targets = new Map<string, SessionTarget>()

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

  const connection: Partial<AgentConnection> = {
    isClosed: false,
    newSession: async () => ({ sessionId: `acp-${++acpSeq}`, config: makeConfig() }),
    resumeSession: async (acpSessionId) => ({ sessionId: acpSessionId, config: makeConfig() }),
    setConfigOption: async () => makeConfig(),
    prompt: async () => {
      const gate = deferred<PromptResult>()
      promptGates.push(gate)
      return gate.promise
    },
    cancel: async () => {},
    register: (acpId, target) => {
      targets.set(acpId, target)
    },
    unregister: (acpId) => {
      targets.delete(acpId)
    },
    reopen: () => {},
    closeSession: async () => {},
  }

  const runtime = {
    init: { capabilities: { resumeSession: true, closeSession: true } },
    connection,
  }

  const sessions = new SessionManager({
    platform: 'darwin',
    now: () => clock,
    agents: {
      has: (id: AgentId) => id === 'claude-code',
      name: () => 'Claude Code',
      isDisabled: () => false,
      assertEnabled: () => {},
      runningConfig: () => null,
      sessionsChanged: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({ capabilities: { steering: false }, signIn: 'signed-in' }),
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      runtime: () => runtime,
      ensureReady: async () => runtime,
      authRequired: () => {},
      signedIn: () => {},
    } as unknown as AgentManager,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false, create: async () => dir } as unknown as ScratchFolders,
    attachments: {
      sent: { use: () => {}, sessionsRemoved: async () => {} },
      view: (id: string) => ({
        id,
        name: 'note.txt',
        mimeType: 'text/plain',
        size: 12,
        type: 'text' as const,
        uri: null,
        sent: null,
        thumb: null,
        blob: null,
      }),
      release: async (ids: readonly string[]) => {
        releasedAttachments.push([...ids])
      },
    } as never,
    file: sessionsFile(dir, () => {}),
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(dir, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
    settings: () => ({ startModes: {} }) as never,
  })
  managers.push(sessions)
  await sessions.load()

  const created = await sessions.create(
    {
      agentId: 'claude-code',
      projectPath: repoDir,
      prompt: [{ type: 'text', text: 'First running turn' }],
    },
    'win-1',
  )
  await vi.waitFor(() => expect(promptGates).toHaveLength(1))

  return {
    sessions,
    sessionId: created.id,
    promptGates,
    releasedAttachments,
    advanceClock(ms: number) {
      clock += ms
    },
    finishTurn(index = 0, stopReason: StopReason = 'end_turn') {
      promptGates[index]!.resolve({ stopReason, tokens: null, models: [] })
    },
  }
}

describe('SessionManager unqueue undo revival recovery (#6018)', () => {
  it('preserves the held prompt when revival fails transiently and restores it on retry', async () => {
    const h = await createUndoHarness()
    const queued = await h.sessions.queue(
      h.sessionId,
      [{ type: 'text', text: 'Long instruction to restore' }],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()

    await h.sessions.unqueue(h.sessionId, queued.itemId!, true)
    h.finishTurn(0)
    await vi.waitFor(() => expect(h.sessions.summary(h.sessionId).status).toBe('ready'))

    // Simulate the live session being evicted from memory before Undo runs.
    const internal = h.sessions as unknown as {
      live: Map<string, unknown>
      readThread: (...args: unknown[]) => Promise<unknown>
    }
    internal.live.delete(h.sessionId)

    let failOnce = true
    const originalReadThread = internal.readThread.bind(h.sessions)
    internal.readThread = async (...args: unknown[]) => {
      if (failOnce) {
        failOnce = false
        throw new Error('transient stored-thread read failure')
      }
      return originalReadThread(...args)
    }

    await expect(h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)).rejects.toThrow(
      'transient stored-thread read failure',
    )

    // Retry within the remaining undo window succeeds and restores the held item.
    h.advanceClock(30_000)
    const retry = await h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)
    expect(retry).toEqual({ restored: true })

    const snap = await h.sessions.open(h.sessionId)
    expect(snap.session.queue).toHaveLength(1)
    expect(snap.session.queue[0]!.id).toBe(queued.itemId)
    expect(snap.session.queue[0]!.content).toEqual([
      { type: 'text', text: 'Long instruction to restore' },
    ])
    expect(snap.session.queuePaused).toBe(true)

    // A second Undo after successful restoration returns restored: false.
    expect(await h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)).toEqual({
      restored: false,
    })
  })

  it('gives a reason when a message already left the queue, unlike a missing session', async () => {
    const h = await createUndoHarness()
    const queued = await h.sessions.queue(h.sessionId, [{ type: 'text', text: 'Once' }], 'win-1')
    await h.sessions.unqueue(h.sessionId, queued.itemId!)
    const gone = { code: 'not_found', data: { reason: 'not_queued' } }
    await expect(h.sessions.unqueue(h.sessionId, queued.itemId!)).rejects.toMatchObject(gone)
    await expect(h.sessions.sendNow(h.sessionId, queued.itemId!)).rejects.toMatchObject(gone)
    await expect(h.sessions.unqueue('no-such-session', queued.itemId!)).rejects.not.toMatchObject({
      data: { reason: 'not_queued' },
    })
  })

  it('coalesces concurrent restoreUnqueued calls without duplicating or prematurely consuming the hold', async () => {
    const h = await createUndoHarness()
    const queued = await h.sessions.queue(
      h.sessionId,
      [{ type: 'text', text: 'Coalesced undo prompt' }],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()
    await h.sessions.unqueue(h.sessionId, queued.itemId!, true)
    h.finishTurn(0)
    await vi.waitFor(() => expect(h.sessions.summary(h.sessionId).status).toBe('ready'))

    const internal = h.sessions as unknown as {
      live: Map<string, unknown>
      readThread: (...args: unknown[]) => Promise<unknown>
    }
    internal.live.delete(h.sessionId)

    const gate = deferred<void>()
    let reads = 0
    const originalReadThread = internal.readThread.bind(h.sessions)
    internal.readThread = async (...args: unknown[]) => {
      reads += 1
      await gate.promise
      return originalReadThread(...args)
    }

    const first = h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)
    const second = h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)
    gate.resolve()

    const [r1, r2] = await Promise.all([first, second])
    expect(r1).toEqual({ restored: true })
    expect(r2).toEqual({ restored: true })
    expect(reads).toBe(1)

    const snap = await h.sessions.open(h.sessionId)
    expect(snap.session.queue.map((item) => item.id)).toEqual([queued.itemId])
  })

  it('expires the held prompt after its remaining TTL window and rejects stale retries', async () => {
    const h = await createUndoHarness()
    const queued = await h.sessions.queue(
      h.sessionId,
      [
        {
          type: 'ref',
          ref: {
            kind: 'attachment',
            attachment: {
              id: 'att-1',
              name: 'note.txt',
              mimeType: 'text/plain',
              size: 12,
              type: 'text',
              uri: null,
              sent: null,
              thumb: null,
              blob: null,
            },
          },
        },
        { type: 'text', text: 'Expiring undo prompt' },
      ],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await h.sessions.unqueue(h.sessionId, queued.itemId!, true)
    h.finishTurn(0)
    await vi.waitFor(() => expect(h.sessions.summary(h.sessionId).status).toBe('ready'))

    const internal = h.sessions as unknown as {
      live: Map<string, unknown>
      readThread: (...args: unknown[]) => Promise<unknown>
    }
    internal.live.delete(h.sessionId)

    const originalReadThread = internal.readThread.bind(h.sessions)
    let fail = true
    internal.readThread = async (...args: unknown[]) => {
      if (fail) throw new Error('temporary read error')
      return originalReadThread(...args)
    }

    // Fail at t + 4m so 1m remains in the 5m undo window.
    h.advanceClock(4 * 60_000)
    await expect(h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)).rejects.toThrow(
      'temporary read error',
    )
    expect(h.releasedAttachments).toHaveLength(0)

    // Advancing past the remaining 1m window fires the re-armed expiry timer and releases attachments.
    fail = false
    h.advanceClock(60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.releasedAttachments).toEqual([['att-1']])

    const retryAfterExpiry = await h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)
    expect(retryAfterExpiry).toEqual({ restored: false })
  })

  it('discards immediately when a failed revival ends past the undo TTL window', async () => {
    const h = await createUndoHarness()
    const queued = await h.sessions.queue(
      h.sessionId,
      [{ type: 'text', text: 'Slow failing revive' }],
      'win-1',
    )
    expect(queued.itemId).not.toBeNull()
    await h.sessions.unqueue(h.sessionId, queued.itemId!, true)
    h.finishTurn(0)
    await vi.waitFor(() => expect(h.sessions.summary(h.sessionId).status).toBe('ready'))

    const internal = h.sessions as unknown as {
      live: Map<string, unknown>
      readThread: (...args: unknown[]) => Promise<unknown>
    }
    internal.live.delete(h.sessionId)

    const originalReadThread = internal.readThread.bind(h.sessions)
    let fail = true
    internal.readThread = async (...args: unknown[]) => {
      if (fail) {
        h.advanceClock(5 * 60_000 + 1)
        throw new Error('slow read failure after TTL')
      }
      return originalReadThread(...args)
    }

    await expect(h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)).rejects.toThrow(
      'slow read failure after TTL',
    )

    fail = false
    expect(await h.sessions.restoreUnqueued(h.sessionId, queued.itemId!)).toEqual({
      restored: false,
    })
  })

  it('holds edit-in-composer unqueues without releasing attachments on discard or expiry and restores them cleanly on rollback (#7082, #7083)', async () => {
    const h = await createUndoHarness()
    const screenshotRef = (id: string) => ({
      type: 'ref' as const,
      ref: {
        kind: 'attachment' as const,
        attachment: {
          id,
          name: `${id}.png`,
          mimeType: 'image/png',
          size: 128,
          type: 'image' as const,
          uri: null,
          sent: null,
          thumb: null,
          blob: null,
        },
      },
    })

    const first = await h.sessions.queue(
      h.sessionId,
      [screenshotRef('att-edit-1'), { type: 'text', text: 'First queued screenshot' }],
      'win-1',
    )
    const second = await h.sessions.queue(
      h.sessionId,
      [screenshotRef('att-edit-2'), { type: 'text', text: 'Second queued screenshot' }],
      'win-1',
    )
    const removedForUndo = await h.sessions.queue(
      h.sessionId,
      [screenshotRef('att-undo-3'), { type: 'text', text: 'Removed with undo' }],
      'win-1',
    )

    // 1. Remove third item with holdForUndo, then unqueue first item with holdForEdit:
    //    the edit hold must NOT clobber or release the active undo hold.
    await h.sessions.unqueue(h.sessionId, removedForUndo.itemId!, true)
    await h.sessions.unqueue(h.sessionId, first.itemId!, false, true)
    expect(h.releasedAttachments).toEqual([])

    // 2. Roll back the edit hold (e.g. after in-flight attachment capacity race):
    //    restores first item to its original position with attachment intact.
    const rolledBack = await h.sessions.restoreUnqueued(h.sessionId, first.itemId!)
    expect(rolledBack).toEqual({ restored: true })
    expect(h.releasedAttachments).toEqual([])

    const afterRollback = await h.sessions.open(h.sessionId)
    expect(afterRollback.session.queue.map((item) => item.id)).toEqual([
      first.itemId,
      second.itemId,
    ])

    // Active undo hold for the third item still survives and can be restored independently.
    const undoRestored = await h.sessions.restoreUnqueued(h.sessionId, removedForUndo.itemId!)
    expect(undoRestored).toEqual({ restored: true })

    // 3. Successful edit flow: unqueue with holdForEdit -> discardUnqueued drops the edit hold
    //    WITHOUT releasing the attachment now owned by the composer draft.
    await h.sessions.unqueue(h.sessionId, first.itemId!, false, true)
    await h.sessions.discardUnqueued(h.sessionId, first.itemId!)
    expect(h.releasedAttachments).toEqual([])
    expect(await h.sessions.restoreUnqueued(h.sessionId, first.itemId!)).toEqual({
      restored: false,
    })

    // 4. Even if the edit hold TTL expires without discardUnqueued, attachments are never released.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await h.sessions.unqueue(h.sessionId, second.itemId!, false, true)
    h.advanceClock(5 * 60_000)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(h.releasedAttachments).toEqual([])
    expect(await h.sessions.restoreUnqueued(h.sessionId, second.itemId!)).toEqual({
      restored: false,
    })
  })
})
