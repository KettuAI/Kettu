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
}) {
  const list = vi.fn(async () => (options.rows ? await options.rows() : []))
  const control: ProcessControl = {
    platform: options.platform,
    list,
    kill: vi.fn(),
    taskkill: vi.fn(async () => {}),
    delay: async () => {},
  }
  const trees = new AgentTrees({
    file: fakeFile(),
    control,
    graceMs: 100,
    ...(options.noteMs !== undefined ? { noteMs: options.noteMs } : {}),
    log: () => {},
  })
  return { trees, list, control }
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
