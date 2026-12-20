import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentTrees } from './agent-trees'
import type { ProcessControl, ProcessRow } from './process-tree'
import type { AgentProcessesFile, JsonFile } from './storage'

function fakeFile(): JsonFile<AgentProcessesFile> {
  let saved: AgentProcessesFile = { version: 1, processes: [] }
  return {
    load: async () => saved,
    save: (data: AgentProcessesFile) => {
      saved = data
    },
    flush: async () => {},
  } as unknown as JsonFile<AgentProcessesFile>
}

function makeHarness(options: {
  platform: 'win32' | 'darwin' | 'linux'
  noteMs?: number
  rows?: () => Promise<ProcessRow[]>
  kill?: ProcessControl['kill']
  delay?: ProcessControl['delay']
}) {
  const file = fakeFile()
  const logs: { level: string; message: string }[] = []
  const list = vi.fn(async () => (options.rows ? await options.rows() : []))
  const kill = vi.fn(options.kill ?? (() => {}))
  const taskkill = vi.fn(async () => {})
  const control: ProcessControl = {
    platform: options.platform,
    list,
    kill,
    taskkill,
    delay: options.delay ?? (async () => {}),
  }
  const trees = new AgentTrees({
    file,
    control,
    graceMs: 100,
    ...(options.noteMs !== undefined ? { noteMs: options.noteMs } : {}),
    log: (level, message) => {
      logs.push({ level, message })
    },
  })
  return { trees, list, kill, taskkill, control, file, logs }
}

describe('AgentTrees Windows process-tree listing backoff', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('backs off 30s -> 60s -> 120s -> 240s (capped) on win32 while members are unchanged', async () => {
    const root = { pid: 100, startedAt: 1_000 }
    const rows: ProcessRow[] = [{ pid: 100, ppid: 1, pgid: 100, startedAt: 1_000 }]
    const { trees, list } = makeHarness({ platform: 'win32', rows: async () => rows })

    trees.launched(root)

    // 1st listing: 30s
    trees.active(root)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(list).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(list).toHaveBeenCalledTimes(1)

    // 2nd listing: 60s
    trees.active(root)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(list).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(list).toHaveBeenCalledTimes(2)

    // 3rd listing: 120s
    trees.active(root)
    await vi.advanceTimersByTimeAsync(119_999)
    expect(list).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(list).toHaveBeenCalledTimes(3)

    // 4th listing: 240s
    trees.active(root)
    await vi.advanceTimersByTimeAsync(239_999)
    expect(list).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(list).toHaveBeenCalledTimes(4)

    // 5th listing: capped at 240s
    trees.active(root)
    await vi.advanceTimersByTimeAsync(239_999)
    expect(list).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(list).toHaveBeenCalledTimes(5)

    await trees.close()
  })

  it('resets win32 backoff immediately when a child member is added, removed, or listing fails', async () => {
    const root = { pid: 100, startedAt: 1_000 }
    let currentRows: ProcessRow[] = [{ pid: 100, ppid: 1, pgid: 100, startedAt: 1_000 }]
    let shouldFail = false
    const { trees, list } = makeHarness({
      platform: 'win32',
      rows: async () => {
        if (shouldFail) throw new Error('cim failed')
        return currentRows
      },
    })

    trees.launched(root)

    // Advance streak to 1 (60s next).
    trees.active(root)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(list).toHaveBeenCalledTimes(1)

    // New child process appears on the 60s listing -> resets to 30s.
    currentRows = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: 1_000 },
      { pid: 200, ppid: 100, pgid: 200, startedAt: 2_000 },
    ]
    trees.active(root)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(2)

    // Next listing must run after 30s (not 120s).
    trees.active(root)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(list).toHaveBeenCalledTimes(3)

    // Now unchanged with [200] -> next is 60s. Fail that listing -> resets to 30s.
    shouldFail = true
    trees.active(root)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(4)

    shouldFail = false
    trees.active(root)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(list).toHaveBeenCalledTimes(5)

    // Child disappears on the 60s listing -> resets to 30s.
    currentRows = [{ pid: 100, ppid: 1, pgid: 100, startedAt: 1_000 }]
    trees.active(root)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(6)

    trees.active(root)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(list).toHaveBeenCalledTimes(7)

    await trees.close()
  })

  it('resets win32 backoff immediately on launched() and reap()', async () => {
    const rootA = { pid: 100, startedAt: 1_000 }
    const rootB = { pid: 300, startedAt: 3_000 }
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: 1_000 },
      { pid: 300, ppid: 1, pgid: 300, startedAt: 3_000 },
    ]
    const { trees, list } = makeHarness({ platform: 'win32', rows: async () => rows })

    trees.launched(rootA)

    // Reach 120s delay (2 unchanged listings: 30s, 60s).
    trees.active(rootA)
    await vi.advanceTimersByTimeAsync(30_000)
    trees.active(rootA)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(2)

    // Arm the 120s timer, then launch rootB -> timer resets immediately to 30s.
    trees.active(rootA)
    trees.launched(rootB)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(list).toHaveBeenCalledTimes(3)

    // Advance once more to reach 60s backoff, then reap rootB -> resets to 30s.
    trees.active(rootA)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(4)

    await trees.reap(rootB, 'agent-b')
    list.mockClear()

    trees.active(rootA)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(list).toHaveBeenCalledTimes(1)

    await trees.close()
  })

  it('preserves explicit noteMs override on win32 and keeps 10s interval on POSIX', async () => {
    const root = { pid: 100, startedAt: 1_000 }
    const rows: ProcessRow[] = [{ pid: 100, ppid: 1, pgid: 100, startedAt: 1_000 }]

    const winOverride = makeHarness({
      platform: 'win32',
      noteMs: 500,
      rows: async () => rows,
    })
    winOverride.trees.launched(root)
    for (let i = 1; i <= 4; i++) {
      winOverride.trees.active(root)
      await vi.advanceTimersByTimeAsync(500)
      expect(winOverride.list).toHaveBeenCalledTimes(i)
    }
    await winOverride.trees.close()

    const posix = makeHarness({ platform: 'darwin', rows: async () => rows })
    posix.trees.launched(root)
    for (let i = 1; i <= 4; i++) {
      posix.trees.active(root)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(posix.list).toHaveBeenCalledTimes(i)
    }
    await posix.trees.close()
  })
})

describe('AgentTrees detached daemon exemption (#7430)', () => {
  it.each(['darwin', 'linux'] as const)(
    'exempts explicitly detached daemons and their subtrees from note() and reap() while reaping normal descendants (%s)',
    async (platform) => {
      const root = { pid: 100, startedAt: 10_000 }
      let rows: ProcessRow[] = [
        { pid: 100, ppid: 50, pgid: 100, startedAt: 10_000 },
        // Detached broker daemon (own process group / session) and its worker child.
        { pid: 200, ppid: 100, pgid: 200, startedAt: 11_000 },
        { pid: 201, ppid: 200, pgid: 200, startedAt: 11_200 },
        // Normal non-detached child and grandchild sharing the agent's process group.
        { pid: 300, ppid: 100, pgid: 100, startedAt: 12_000 },
        { pid: 301, ppid: 300, pgid: 100, startedAt: 12_200 },
      ]
      const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
      const alivePids = new Set([200, 201, 300, 301])
      let releaseGrace!: () => void
      const graceDone = new Promise<void>((resolve) => {
        releaseGrace = resolve
      })
      const { trees, file, logs } = makeHarness({
        platform,
        rows: async () => rows,
        kill: (target, signal) => {
          signals.push({ target, signal })
          if (signal === 0) {
            if (!alivePids.has(target)) {
              throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
            }
            return
          }
          if (signal === 'SIGKILL' && target === -100) {
            alivePids.delete(300)
            alivePids.delete(301)
          }
        },
        delay: async () => {
          await graceDone
        },
      })

      trees.launched(root)
      await trees.note(root)

      const savedAfterNote = await file.load()
      expect(savedAfterNote.processes.map((entry) => entry.pid)).toEqual([100, 300, 301])
      expect(savedAfterNote.processes.find((entry) => entry.pid === 300)?.pgid).toBe(100)
      expect(savedAfterNote.processes.find((entry) => entry.pid === 301)?.pgid).toBe(100)

      // Agent exits; remaining children are reparented to pid 1 while preserving their pgid.
      rows = [
        { pid: 200, ppid: 1, pgid: 200, startedAt: 11_000 },
        { pid: 201, ppid: 200, pgid: 200, startedAt: 11_200 },
        { pid: 300, ppid: 1, pgid: 100, startedAt: 12_000 },
        { pid: 301, ppid: 300, pgid: 100, startedAt: 12_200 },
      ]

      await trees.reap(root, 'pi')
      expect(signals).toEqual([{ target: -100, signal: 'SIGTERM' }])
      expect(logs).toContainEqual({
        level: 'info',
        message: 'Stopping 2 process(es) pi left behind',
      })

      // After grace expires, surviving normal descendants receive SIGKILL, never the broker.
      releaseGrace()
      await vi.waitFor(() => {
        expect(signals).toContainEqual({ target: -100, signal: 'SIGKILL' })
      })
      expect(
        signals.some(
          (entry) =>
            entry.target === 200 ||
            entry.target === -200 ||
            entry.target === 201 ||
            entry.target === -201,
        ),
      ).toBe(false)
      expect(alivePids.has(200)).toBe(true)
      expect(alivePids.has(201)).toBe(true)
      expect(alivePids.has(300)).toBe(false)
      expect(alivePids.has(301)).toBe(false)

      await trees.close()
    },
  )

  it('sends no signals and logs nothing when only a detached daemon remains after agent exit', async () => {
    const root = { pid: 100, startedAt: 10_000 }
    let rows: ProcessRow[] = [
      { pid: 100, ppid: 50, pgid: 100, startedAt: 10_000 },
      { pid: 200, ppid: 100, pgid: 200, startedAt: 11_000 },
    ]
    const { trees, kill, file, logs } = makeHarness({
      platform: 'darwin',
      rows: async () => rows,
    })

    trees.launched(root)
    await trees.note(root)
    expect((await file.load()).processes.map((entry) => entry.pid)).toEqual([100])

    rows = [{ pid: 200, ppid: 1, pgid: 200, startedAt: 11_000 }]
    await trees.reap(root, 'pi')

    expect(kill).not.toHaveBeenCalled()
    expect(logs).toEqual([])
    expect((await file.load()).processes).toEqual([])
    await trees.close()
  })

  it('exempts detached daemons spawned by normal children and double-forked daemons reparented to root', async () => {
    const root = { pid: 100, startedAt: 10_000 }
    let rows: ProcessRow[] = [
      { pid: 100, ppid: 50, pgid: 100, startedAt: 10_000 },
      { pid: 300, ppid: 100, pgid: 100, startedAt: 11_000 },
      { pid: 301, ppid: 300, pgid: 100, startedAt: 11_500 },
      // Detached daemon spawned by normal child 300, plus its own worker.
      { pid: 200, ppid: 300, pgid: 200, startedAt: 12_000 },
      { pid: 201, ppid: 200, pgid: 200, startedAt: 12_200 },
      // Double-forked daemon reparented to root (e.g. Linux subreaper): pgid !== pid && pgid !== rootPgid.
      { pid: 250, ppid: 100, pgid: 249, startedAt: 12_500 },
    ]
    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const { trees, file } = makeHarness({
      platform: 'linux',
      rows: async () => rows,
      kill: (target, signal) => {
        signals.push({ target, signal })
        if (signal === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    })

    trees.launched(root)
    await trees.note(root)
    expect((await file.load()).processes.map((entry) => entry.pid)).toEqual([100, 300, 301])

    // Root exits while normal child 300 is still parent of detached daemon 200.
    rows = [
      { pid: 300, ppid: 1, pgid: 100, startedAt: 11_000 },
      { pid: 301, ppid: 300, pgid: 100, startedAt: 11_500 },
      { pid: 200, ppid: 300, pgid: 200, startedAt: 12_000 },
      { pid: 201, ppid: 200, pgid: 200, startedAt: 12_200 },
      { pid: 250, ppid: 1, pgid: 249, startedAt: 12_500 },
    ]
    await trees.reap(root, 'pi')

    expect(signals.filter((entry) => entry.signal !== 0)).toEqual([
      { target: -100, signal: 'SIGTERM' },
    ])
    await trees.close()
  })

  it('exempts a child that detached into its own group after note() recorded it', async () => {
    const root = { pid: 100, startedAt: 10_000 }
    // Initially in root's group when note() runs (e.g. between fork and setsid).
    let rows: ProcessRow[] = [
      { pid: 100, ppid: 50, pgid: 100, startedAt: 10_000 },
      { pid: 200, ppid: 100, pgid: 100, startedAt: 11_000 },
    ]
    const { trees, kill } = makeHarness({
      platform: 'darwin',
      rows: async () => rows,
    })

    trees.launched(root)
    await trees.note(root)

    // Child later calls setsid() and spawns a worker before root exits.
    rows = [
      { pid: 200, ppid: 1, pgid: 200, startedAt: 11_000 },
      { pid: 201, ppid: 200, pgid: 200, startedAt: 11_500 },
    ]
    await trees.reap(root, 'pi')
    expect(kill).not.toHaveBeenCalled()
    await trees.close()

    // Also exempts the worker if the child detached, spawned a worker, and exited before reap().
    const secondRoot = { pid: 400, startedAt: 20_000 }
    let secondRows: ProcessRow[] = [
      { pid: 400, ppid: 50, pgid: 400, startedAt: 20_000 },
      { pid: 500, ppid: 400, pgid: 400, startedAt: 21_000 },
    ]
    const second = makeHarness({
      platform: 'linux',
      rows: async () => secondRows,
    })
    second.trees.launched(secondRoot)
    await second.trees.note(secondRoot)
    secondRows = [{ pid: 501, ppid: 1, pgid: 500, startedAt: 21_500 }]
    await second.trees.reap(secondRoot, 'pi')
    expect(second.kill).not.toHaveBeenCalled()
    await second.trees.close()
  })

  it('preserves detached daemons during stopLeftovers() after a crash even if the old root still runs', async () => {
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: 10_000 },
      { pid: 300, ppid: 100, pgid: 100, startedAt: 11_000 },
      // Detached daemon still parented by the surviving old root.
      { pid: 210, ppid: 100, pgid: 210, startedAt: 11_500 },
      // Previously noted member that detached before the host restarted.
      { pid: 200, ppid: 100, pgid: 200, startedAt: 11_200 },
    ]
    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const { trees, file } = makeHarness({
      platform: 'darwin',
      rows: async () => rows,
      kill: (target, signal) => {
        signals.push({ target, signal })
        if (signal === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    })

    file.save({
      version: 1,
      processes: [
        { pid: 100, startedAt: 10_000, seenAt: 12_000, pgid: 100 },
        { pid: 200, startedAt: 11_200, seenAt: 12_000, pgid: 100 },
      ],
    })
    await trees.load()
    await trees.stopLeftovers()

    expect(signals.filter((entry) => entry.signal !== 0)).toEqual([
      { target: -100, signal: 'SIGTERM' },
    ])
    await trees.close()
  })

  it('reaps normal children by pid when root did not lead its own group without signalling the shared group', async () => {
    const root = { pid: 100, startedAt: 10_000 }
    let rows: ProcessRow[] = [
      { pid: 100, ppid: 50, pgid: 50, startedAt: 10_000 },
      { pid: 110, ppid: 100, pgid: 50, startedAt: 11_000 },
      { pid: 200, ppid: 100, pgid: 200, startedAt: 12_000 },
    ]
    const signals: { target: number; signal: NodeJS.Signals | 0 }[] = []
    const { trees, file } = makeHarness({
      platform: 'darwin',
      rows: async () => rows,
      kill: (target, signal) => {
        signals.push({ target, signal })
        if (signal === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
      },
    })

    trees.launched(root)
    await trees.note(root)
    expect((await file.load()).processes.map((entry) => entry.pid)).toEqual([100, 110])

    rows = [
      { pid: 110, ppid: 1, pgid: 50, startedAt: 11_000 },
      { pid: 200, ppid: 1, pgid: 200, startedAt: 12_000 },
    ]
    await trees.reap(root, 'pi')

    expect(signals.filter((entry) => entry.signal !== 0)).toEqual([
      { target: 110, signal: 'SIGTERM' },
    ])
    await trees.close()
  })

  it('keeps tracking and reaping normal descendants on win32 where pgid equals pid', async () => {
    const root = { pid: 100, startedAt: 10_000 }
    let rows: ProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, startedAt: 10_000 },
      { pid: 200, ppid: 100, pgid: 200, startedAt: 11_000 },
      { pid: 201, ppid: 200, pgid: 201, startedAt: 11_500 },
    ]
    const { trees, taskkill, file } = makeHarness({
      platform: 'win32',
      rows: async () => rows,
    })

    trees.launched(root)
    await trees.note(root)
    const saved = await file.load()
    expect(saved.processes.map((entry) => entry.pid)).toEqual([100, 200, 201])
    expect(saved.processes.every((entry) => entry.pgid === undefined)).toBe(true)

    rows = [
      { pid: 200, ppid: 100, pgid: 200, startedAt: 11_000 },
      { pid: 201, ppid: 200, pgid: 201, startedAt: 11_500 },
    ]
    await trees.reap(root, 'pi')
    await trees.close()

    expect(taskkill).toHaveBeenCalledTimes(1)
    expect(taskkill).toHaveBeenCalledWith([200, 201], {})
  })
})
