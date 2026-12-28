import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskLogResult } from '@shared/agent-host'
import { LOG_PAGE_BYTES, countLinesSincePause } from '@shared/board-run-log'
import type { SessionCommandRun } from './command-runs-model'

/** Pure UTF-8 slicer mirroring `sliceTextAsTaskLog` / `decodeAlignedBuffer` without crossing into `agent-host`. */
function sliceTextAsTaskLog(
  fullText: string,
  options: { maxBytes?: number; beforeOffset?: number } = {},
): TaskLogResult {
  const normalized = fullText.replace(/\r\n?/g, '\n')
  const fullBytes = new TextEncoder().encode(normalized)
  const totalBytes = fullBytes.length
  const maxBytes = Math.min(
    512 * 1024,
    Math.max(1024, Math.floor(options.maxBytes ?? LOG_PAGE_BYTES)),
  )
  const endOffset =
    options.beforeOffset !== undefined
      ? Math.max(0, Math.min(totalBytes, Math.floor(options.beforeOffset)))
      : totalBytes
  const rawStart = Math.max(0, endOffset - maxBytes)
  const chunk = fullBytes.subarray(rawStart, endOffset)
  let trimBytes = 0
  if (rawStart > 0) {
    while (trimBytes < chunk.length && (chunk[trimBytes]! & 0xc0) === 0x80) {
      trimBytes++
    }
    const nl = chunk.indexOf(0x0a, trimBytes)
    if (nl >= 0 && nl + 1 < chunk.length) {
      trimBytes = nl + 1
    }
  }
  const output = new TextDecoder('utf-8')
    .decode(trimBytes > 0 ? chunk.subarray(trimBytes) : chunk)
    .replace(/\r\n?/g, '\n')
  const startOffset = rawStart + trimBytes
  return {
    output,
    startOffset,
    endOffset,
    totalBytes,
    hasEarlier: startOffset > 0,
  }
}

interface EffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface StagedEffect {
  idx: number
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
}

interface HookInstance {
  cursor: number
  states: { value: unknown }[]
  refs: { current: unknown }[]
  callbacks: { deps: readonly unknown[] | undefined; fn: unknown }[]
  effects: (EffectSlot | undefined)[]
  stagedEffects: StagedEffect[]
  pendingEffects: number[]
  rendering: boolean
  renderDirty: boolean
  mounted: boolean
  renderFn: () => unknown
  lastResult: unknown
}

let activeInstance: HookInstance | null = null

function depsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushInstance(inst: HookInstance): void {
  const queue = inst.pendingEffects.splice(0)
  for (const idx of queue) {
    const slot = inst.effects[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runRender<T>(inst: HookInstance, flushEffects = true): T {
  const prev = activeInstance
  activeInstance = inst
  inst.rendering = true
  try {
    let passes = 0
    do {
      inst.renderDirty = false
      inst.cursor = 0
      inst.stagedEffects.length = 0
      inst.lastResult = inst.renderFn()
      passes += 1
      if (passes > 25) throw new Error('Too many render-phase state updates')
    } while (inst.renderDirty)
  } finally {
    inst.rendering = false
    activeInstance = prev
  }

  for (const staged of inst.stagedEffects) {
    const existing = inst.effects[staged.idx]
    if (!existing || depsChanged(existing.deps, staged.deps)) {
      inst.effects[staged.idx] = {
        deps: staged.deps,
        create: staged.create,
        cleanup: existing?.cleanup,
      }
      inst.pendingEffects.push(staged.idx)
    }
  }
  inst.stagedEffects.length = 0

  if (flushEffects) flushInstance(inst)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    refs: [],
    callbacks: [],
    effects: [],
    stagedEffects: [],
    pendingEffects: [],
    rendering: false,
    renderDirty: false,
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
      inst.pendingEffects.length = 0
    },
  }
}

vi.mock('react', () => {
  const api = {
    useState: <T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.states[idx]
      if (!slot) {
        slot = {
          value: typeof initial === 'function' ? (initial as () => T)() : initial,
        }
        inst.states[idx] = slot
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const nextVal =
          typeof next === 'function' ? (next as (prev: T) => T)(slot.value as T) : next
        if (Object.is(slot.value, nextVal)) return
        slot.value = nextVal
        if (inst.rendering) {
          inst.renderDirty = true
        } else if (inst.mounted) {
          runRender(inst)
        }
      }
      return [slot.value as T, setState]
    },
    useRef: <T>(initial: T): { current: T } => {
      const inst = activeInstance!
      const idx = inst.cursor++
      let slot = inst.refs[idx]
      if (!slot) {
        slot = { current: initial }
        inst.refs[idx] = slot
      }
      return slot as { current: T }
    },
    useCallback: <T>(fn: T, deps?: readonly unknown[]): T => {
      const inst = activeInstance!
      const idx = inst.cursor++
      const prev = inst.callbacks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.callbacks[idx] = { deps, fn }
        return fn
      }
      return prev.fn as T
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeInstance!
      const idx = inst.cursor++
      inst.stagedEffects.push({ idx, deps, create })
    },
  }
  return { ...api, default: api }
})

const hostMock = vi.fn()

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { stopTaskKey, useStopAgent, useStopTask } from './use-stop-task'
import { useCommandLog } from './use-task-log'
import { useTaskOutput } from './use-task-output'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

function makeNumberedLog(lineCount: number): string {
  const lines: string[] = []
  for (let i = 1; i <= lineCount; i++) {
    const prefix = `LINE-${String(i).padStart(4, '0')}:`
    lines.push(`${prefix}${'a'.repeat(1024 - prefix.length - 1)}\n`)
  }
  return lines.join('')
}

function extractLineNumbers(text: string): number[] {
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!trimmed) return []
  return trimmed.split('\n').map((line) => Number(line.slice(5, 9)))
}

function makeRun(overrides: Partial<SessionCommandRun> = {}): SessionCommandRun {
  return {
    id: 'run-1',
    taskId: 'task-1',
    kind: 'shell',
    title: 'Long command',
    command: 'pnpm dev',
    status: 'running',
    startedAt: 1_700_000_000_000,
    endedAt: null,
    durationMs: null,
    exitCode: null,
    summary: null,
    isBackground: true,
    isSchedule: false,
    outputReadable: true,
    stopCapability: 'process_tree',
    entryOutput: null,
    seq: 1,
    ...overrides,
  }
}

describe('useCommandLog regressions (#7152, #7153, #7155)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hostMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps line 194 in both display and download Blob when tail refreshes while earlier page is in flight (#7152)', async () => {
    let source = makeNumberedLog(256)
    const delayedEarlier = deferred<TaskLogResult>()
    let earlierCallCount = 0

    hostMock.mockImplementation(
      (method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        if (params.beforeOffset !== undefined) {
          earlierCallCount += 1
          if (earlierCallCount === 1) return delayedEarlier.promise
        }
        return Promise.resolve(sliceTextAsTaskLog(source, params))
      },
    )

    const hook = mountHook(() => useCommandLog('s-1', makeRun(), true))
    await flushMicrotasks()

    expect(extractLineNumbers(hook.current.text)[0]).toBe(194)
    expect(extractLineNumbers(hook.current.text).at(-1)).toBe(256)
    expect(hook.current.shownBytes).toBe(63 * 1024)

    // Click "Load earlier lines" (request delayed).
    hook.current.loadEarlier()
    expect(hook.current.loadingEarlier).toBe(true)

    // Line 257 is written and live tail poll fires before the earlier page resolves.
    source = makeNumberedLog(257)
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()

    expect(hook.current.loadingEarlier).toBe(true)
    expect(extractLineNumbers(hook.current.text)[0]).toBe(194)
    expect(extractLineNumbers(hook.current.text).at(-1)).toBe(257)

    // Delayed earlier response (captured against the 256-line log) now returns.
    delayedEarlier.resolve(
      sliceTextAsTaskLog(makeNumberedLog(256), { beforeOffset: 193 * 1024, maxBytes: 64 * 1024 }),
    )
    await flushMicrotasks()

    const nums = extractLineNumbers(hook.current.text)
    expect(nums[0]).toBe(131)
    expect(nums.at(-1)).toBe(257)
    expect(nums).toHaveLength(127)
    expect(nums.includes(194)).toBe(true)
    expect(hook.current.shownBytes).toBe(127 * 1024)
    expect(hook.current.totalBytes).toBe(257 * 1024)
    expect(hook.current.loadingEarlier).toBe(false)

    // Verify downloaded Blob matches exact displayed byte count and includes line 194.
    const blob = new Blob([hook.current.text], { type: 'text/plain;charset=utf-8' })
    expect(blob.size).toBe(hook.current.shownBytes)
    const downloaded = await blob.text()
    expect(extractLineNumbers(downloaded)).toEqual(nums)

    hook.unmount()
  })

  it.each([
    ['cleared', ''],
    ['replaced at the same size', makeNumberedLog(256).replaceAll('LINE-', 'NEXT-')],
  ])('drops an in-flight earlier page once the log is %s (#8764)', async (_case, next) => {
    let source = makeNumberedLog(256)
    const delayedEarlier = deferred<TaskLogResult>()
    let earlierCalls = 0
    hostMock.mockImplementation(
      (_method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        if (params.beforeOffset !== undefined && ++earlierCalls === 1) return delayedEarlier.promise
        return Promise.resolve(sliceTextAsTaskLog(source, params))
      },
    )
    const hook = mountHook(() => useCommandLog('s-1', makeRun(), true))
    await flushMicrotasks()
    hook.current.loadEarlier()
    const stalePage = sliceTextAsTaskLog(source, { beforeOffset: hook.current.startOffset })

    source = next
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    expect(hook.current.loadingEarlier).toBe(false)

    delayedEarlier.resolve(stalePage)
    await flushMicrotasks()
    const tail = sliceTextAsTaskLog(next)
    expect(hook.current.text).toBe(tail.output)
    expect(hook.current.totalBytes).toBe(tail.totalBytes)

    // The dropped request does not block loading history of the new content.
    hook.current.loadEarlier()
    await flushMicrotasks()
    expect(hook.current.text).toBe(next === '' ? '' : next.slice(130 * 1024))
    hook.unmount()
  })

  it('counts only output appended after the pause, not loaded history (#8765)', async () => {
    let source = 'a\n'.repeat(LOG_PAGE_BYTES)
    hostMock.mockImplementation(
      (_method: string, params: { maxBytes?: number; beforeOffset?: number }) =>
        Promise.resolve(sliceTextAsTaskLog(source, params)),
    )
    const hook = mountHook(() => useCommandLog('s-1', makeRun(), true))
    await flushMicrotasks()
    const paused = { endOffset: hook.current.endOffset, generation: hook.current.generation }
    const poll = async () => {
      await vi.advanceTimersByTimeAsync(2_000)
      await flushMicrotasks()
    }

    // The tail window slides: one line enters as another leaves.
    source += 'Z\n'
    await poll()
    expect(countLinesSincePause(hook.current, paused)).toBe(1)

    const before = hook.current.startOffset
    hook.current.loadEarlier()
    await flushMicrotasks()
    expect(hook.current.startOffset).toBeLessThan(before)
    expect(countLinesSincePause(hook.current, paused)).toBe(1)

    source += 'Y\nX'
    await poll()
    expect(countLinesSincePause(hook.current, paused)).toBe(3)

    // Replaced content is new output, but its lines cannot be counted from the old position.
    source = 'fresh\n'
    await poll()
    expect(countLinesSincePause(hook.current, paused)).toBeNull()
    hook.unmount()
  })

  it('shows a long command output from its end, a page more each time (#10506)', () => {
    const run = makeRun({
      taskId: undefined,
      status: 'completed',
      outputReadable: false,
      entryOutput: makeNumberedLog(150),
    })
    const hook = mountHook(() => useCommandLog('s-1', run, true))
    const shown = () => extractLineNumbers(hook.current.text)
    expect([shown()[0], shown().at(-1)]).toEqual([87, 150])
    expect(hook.current.shownBytes).toBe(64 * 1024)
    expect(hook.current.totalBytes).toBe(150 * 1024)
    expect(hook.current.hasEarlier).toBe(true)

    hook.current.loadEarlier()
    expect(shown()[0]).toBe(23)
    hook.current.loadEarlier()
    expect(shown()).toHaveLength(150)
    expect(hook.current.hasEarlier).toBe(false)
    expect(hostMock).not.toHaveBeenCalled()
    hook.unmount()
  })

  it('backfills a byte gap when an earlier response arrives with endOffset < current startOffset (#7152)', async () => {
    const log256 = makeNumberedLog(256)
    const log340 = makeNumberedLog(340)
    const delayedEarlier = deferred<TaskLogResult>()
    let phase: 'initial' | 'burst' = 'initial'
    let earlierCalls = 0

    hostMock.mockImplementation(
      (method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        if (params.beforeOffset !== undefined) {
          earlierCalls += 1
          if (earlierCalls === 1) return delayedEarlier.promise
          return Promise.resolve(sliceTextAsTaskLog(log340, params))
        }
        return Promise.resolve(sliceTextAsTaskLog(phase === 'initial' ? log256 : log340, params))
      },
    )

    const hook = mountHook(() => useCommandLog('s-1', makeRun(), true))
    await flushMicrotasks()

    // Start earlier load at 193 KiB, then simulate a > 64 KiB burst where tail moves to [277 KiB, 340 KiB).
    // Even if the tail backfill resolves first or advances startOffset, earlier merge never leaves a gap.
    hook.current.loadEarlier()
    phase = 'burst'
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()

    delayedEarlier.resolve(
      sliceTextAsTaskLog(log256, { beforeOffset: 193 * 1024, maxBytes: 64 * 1024 }),
    )
    await flushMicrotasks()

    const nums = extractLineNumbers(hook.current.text)
    for (let i = 1; i < nums.length; i++) {
      expect(nums[i]).toBe(nums[i - 1]! + 1)
    }
    expect(nums[0]).toBe(131)
    expect(nums.at(-1)).toBe(340)
    expect(hook.current.shownBytes).toBe(nums.length * 1024)
    expect(new Blob([hook.current.text]).size).toBe(hook.current.shownBytes)

    hook.unmount()
  })

  it('directly backfills a small gap and deduplicates overlap inside loadEarlier when endOffset < startOffset (#7152)', async () => {
    const log257 = makeNumberedLog(257)
    let earlierCall = 0
    const seenBeforeOffsets: number[] = []

    hostMock.mockImplementation(
      (method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        if (params.beforeOffset !== undefined) {
          seenBeforeOffsets.push(params.beforeOffset)
          earlierCall += 1
          if (earlierCall === 1) {
            // Simulate an earlier slice ending 2 KiB before current startOffset (194 KiB -> 192 KiB).
            return Promise.resolve(
              sliceTextAsTaskLog(log257, { beforeOffset: 192 * 1024, maxBytes: 64 * 1024 }),
            )
          }
          return Promise.resolve(sliceTextAsTaskLog(log257, params))
        }
        return Promise.resolve(sliceTextAsTaskLog(log257, params))
      },
    )

    const hook = mountHook(() => useCommandLog('s-1', makeRun({ status: 'completed' }), true))
    await flushMicrotasks()
    expect(hook.current.startOffset).toBe(194 * 1024)

    hook.current.loadEarlier()
    await flushMicrotasks()

    // First call asked for 194 KiB (returned up to 192 KiB); second call backfilled from 194 KiB.
    expect(seenBeforeOffsets).toEqual([194 * 1024, 194 * 1024])
    const nums = extractLineNumbers(hook.current.text)
    expect(nums[0]).toBe(130)
    expect(nums.at(-1)).toBe(257)
    expect(nums).toHaveLength(128)
    for (let i = 1; i < nums.length; i++) {
      expect(nums[i]).toBe(nums[i - 1]! + 1)
    }
    expect(hook.current.shownBytes).toBe(128 * 1024)
    expect(new Blob([hook.current.text]).size).toBe(128 * 1024)

    hook.unmount()
  })

  it('discards a stale disconnected earlier page after a >512 KiB burst and fetches a contiguous page instead (#7152)', async () => {
    const log256 = makeNumberedLog(256)
    const log900 = makeNumberedLog(900)
    const delayedEarlier = deferred<TaskLogResult>()
    let source = log256
    let earlierCall = 0

    hostMock.mockImplementation(
      (method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        if (params.beforeOffset !== undefined) {
          earlierCall += 1
          if (earlierCall === 1) return delayedEarlier.promise
          return Promise.resolve(sliceTextAsTaskLog(source, params))
        }
        return Promise.resolve(sliceTextAsTaskLog(source, params))
      },
    )

    const hook = mountHook(() => useCommandLog('s-1', makeRun(), true))
    await flushMicrotasks()

    hook.current.loadEarlier()
    // Huge +644 KiB burst forces tail reset to [837 KiB, 900 KiB).
    source = log900
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    expect(hook.current.startOffset).toBe(837 * 1024)

    // Old earlier slice [130 KiB, 193 KiB) arrives late; must NOT stitch across the 644 KiB hole.
    delayedEarlier.resolve(
      sliceTextAsTaskLog(log256, { beforeOffset: 193 * 1024, maxBytes: 64 * 1024 }),
    )
    await flushMicrotasks()

    const nums = extractLineNumbers(hook.current.text)
    expect(nums[0]).toBe(775)
    expect(nums.at(-1)).toBe(900)
    expect(nums).toHaveLength(126)
    for (let i = 1; i < nums.length; i++) {
      expect(nums[i]).toBe(nums[i - 1]! + 1)
    }
    expect(hook.current.shownBytes).toBe(126 * 1024)
    expect(new Blob([hook.current.text]).size).toBe(126 * 1024)

    hook.unmount()
  })

  it('keeps loaded history when live polling ends on task completion (#7153)', async () => {
    const fixedLog = makeNumberedLog(256)
    hostMock.mockImplementation(
      (method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        return Promise.resolve(sliceTextAsTaskLog(fixedLog, params))
      },
    )

    let run = makeRun({ status: 'running' })
    const hook = mountHook(() => useCommandLog('s-1', run, true))
    await flushMicrotasks()

    hook.current.loadEarlier()
    await flushMicrotasks()
    expect(extractLineNumbers(hook.current.text)[0]).toBe(131)

    // Task transitions from running -> completed, triggering a final tail read.
    run = makeRun({ status: 'completed', exitCode: 0 })
    hook.rerender()
    await flushMicrotasks()

    const nums = extractLineNumbers(hook.current.text)
    expect(nums[0]).toBe(131)
    expect(nums.at(-1)).toBe(256)
    expect(nums).toHaveLength(126)

    hook.unmount()
  })

  it('preserves all loaded history pages (lines 68..256) across polling cycles when output is paused (#7153)', async () => {
    const fixedLog = makeNumberedLog(256)
    hostMock.mockImplementation(
      (method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        return Promise.resolve(sliceTextAsTaskLog(fixedLog, params))
      },
    )

    const hook = mountHook(() => useCommandLog('s-1', makeRun(), true))
    await flushMicrotasks()
    expect(extractLineNumbers(hook.current.text)[0]).toBe(194)

    // Load earlier twice before any polling tick.
    hook.current.loadEarlier()
    await flushMicrotasks()
    expect(extractLineNumbers(hook.current.text)[0]).toBe(131)

    hook.current.loadEarlier()
    await flushMicrotasks()
    expect(extractLineNumbers(hook.current.text)[0]).toBe(68)
    expect(extractLineNumbers(hook.current.text).at(-1)).toBe(256)
    expect(hook.current.shownBytes).toBe(189 * 1024)

    // Wait through 4 polling cycles with unchanged host log: loaded history must not vanish.
    for (let tick = 0; tick < 4; tick++) {
      await vi.advanceTimersByTimeAsync(2_000)
      await flushMicrotasks()
      const nums = extractLineNumbers(hook.current.text)
      expect(nums[0]).toBe(68)
      expect(nums.at(-1)).toBe(256)
      expect(nums).toHaveLength(189)
      expect(hook.current.shownBytes).toBe(189 * 1024)
    }

    hook.unmount()
  })

  it('retains loaded output, surfaces earlierError across tail polls, and clears it on successful retry (#7155)', async () => {
    const fullLog = makeNumberedLog(256)
    let failEarlier = true

    hostMock.mockImplementation(
      (method: string, params: { maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        if (params.beforeOffset !== undefined && failEarlier) {
          return Promise.reject(new Error('Host stream timeout'))
        }
        return Promise.resolve(sliceTextAsTaskLog(fullLog, params))
      },
    )

    const hook = mountHook(() => useCommandLog('s-1', makeRun(), true))
    await flushMicrotasks()

    expect(extractLineNumbers(hook.current.text)).toHaveLength(63)
    expect(hook.current.error).toBeNull()
    expect(hook.current.earlierError).toBeNull()

    // Trigger "Load earlier lines" -> fails while tail output already exists.
    hook.current.loadEarlier()
    await flushMicrotasks()

    expect(extractLineNumbers(hook.current.text)).toHaveLength(63)
    expect(hook.current.loadingEarlier).toBe(false)
    expect(hook.current.error).toBeNull()
    expect(hook.current.earlierError).toBe('Host stream timeout')
    expect(hook.current.hasEarlier).toBe(true)

    // A subsequent healthy tail poll must NOT erase earlierError before the user sees/retries it.
    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    expect(hook.current.earlierError).toBe('Host stream timeout')
    expect(extractLineNumbers(hook.current.text)).toHaveLength(63)

    // Recover connection and retry: earlier page loads (126 lines) and clears earlierError.
    failEarlier = false
    hook.current.loadEarlier()
    expect(hook.current.loadingEarlier).toBe(true)
    expect(hook.current.earlierError).toBeNull()
    await flushMicrotasks()

    const nums = extractLineNumbers(hook.current.text)
    expect(nums[0]).toBe(131)
    expect(nums.at(-1)).toBe(256)
    expect(nums).toHaveLength(126)
    expect(hook.current.loadingEarlier).toBe(false)
    expect(hook.current.earlierError).toBeNull()

    hook.unmount()
  })

  it('still surfaces initial read failures on error when no output has been loaded (#7155)', async () => {
    hostMock.mockRejectedValue(new Error('Permission denied'))

    const hook = mountHook(() => useCommandLog('s-1', makeRun({ status: 'completed' }), true))
    await flushMicrotasks()

    expect(hook.current.text).toBe('')
    expect(hook.current.loading).toBe(false)
    expect(hook.current.error).toBe('Permission denied')
    expect(hook.current.earlierError).toBeNull()

    hook.unmount()
  })

  it('ignores stale earlier responses after switching runs', async () => {
    const fullLog = makeNumberedLog(256)
    const slowEarlierA = deferred<TaskLogResult>()

    hostMock.mockImplementation(
      (method: string, params: { taskId: string; maxBytes?: number; beforeOffset?: number }) => {
        expect(method).toBe('sessions.taskLog')
        if (params.taskId === 'task-a' && params.beforeOffset !== undefined) {
          return slowEarlierA.promise
        }
        return Promise.resolve(sliceTextAsTaskLog(fullLog, params))
      },
    )

    let currentRun = makeRun({ id: 'run-a', taskId: 'task-a', status: 'completed' })
    const hook = mountHook(() => useCommandLog('s-1', currentRun, true))
    await flushMicrotasks()

    hook.current.loadEarlier()
    expect(hook.current.loadingEarlier).toBe(true)

    // Switch to task-b before task-a's earlier request settles.
    currentRun = makeRun({ id: 'run-b', taskId: 'task-b', status: 'completed' })
    hook.rerender()
    await flushMicrotasks()
    expect(hook.current.loadingEarlier).toBe(false)
    expect(extractLineNumbers(hook.current.text)).toHaveLength(63)

    // Stale task-a rejection must not leak into task-b.
    slowEarlierA.reject(new Error('stale task-a failure'))
    await flushMicrotasks()
    expect(hook.current.earlierError).toBeNull()
    expect(hook.current.error).toBeNull()

    hook.unmount()
  })
})

describe('useStopTask and useStopAgent isolation (#7080)', () => {
  beforeEach(() => {
    hostMock.mockReset()
  })

  it('builds collision-free (sessionId, taskId) keys and rejects empty IDs', () => {
    expect(stopTaskKey('', 'task-a')).toBeNull()
    expect(stopTaskKey('s1', '')).toBeNull()
    expect(stopTaskKey('s1:a', 'b')).not.toBe(stopTaskKey('s1', 'a:b'))
    expect(stopTaskKey('s1', 'task-a')).not.toBe(stopTaskKey('s2', 'task-a'))
  })

  it('isolates stopping, requested, and error state per (sessionId, taskId) across switches and late completions', async () => {
    const reqA = deferred<void>()
    const reqB = deferred<void>()
    const reqARetry = deferred<void>()
    let aCalls = 0

    hostMock.mockImplementation((method: string, params: { sessionId: string; taskId: string }) => {
      expect(method).toBe('sessions.stopTask')
      if (params.taskId === 'task-a') {
        aCalls += 1
        return aCalls === 1 ? reqA.promise : reqARetry.promise
      }
      if (params.taskId === 'task-b') return reqB.promise
      return Promise.resolve(undefined)
    })

    let sessionId = 'session-1'
    let taskId = 'task-a'
    const hook = mountHook(() => useStopTask(sessionId, taskId))

    // 1. Stop task A; duplicate clicks while in flight are ignored.
    hook.current.stop()
    hook.current.stop()
    expect(hostMock).toHaveBeenCalledTimes(1)
    expect(hostMock).toHaveBeenCalledWith('sessions.stopTask', {
      sessionId: 'session-1',
      taskId: 'task-a',
    })
    expect(hook.current.stopping).toBe(true)
    expect(hook.current.requested).toBe(false)
    expect(hook.current.error).toBeNull()

    // 2. Switch to task B before A returns: B stays idle and stoppable.
    taskId = 'task-b'
    hook.rerender()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.requested).toBe(false)
    expect(hook.current.error).toBeNull()

    // 3. A fails while viewing B: B stays clean; switching back to A shows A's error.
    reqA.reject(new Error('task A stop failed'))
    await flushMicrotasks()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.requested).toBe(false)
    expect(hook.current.error).toBeNull()

    taskId = 'task-a'
    hook.rerender()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.requested).toBe(false)
    expect(hook.current.error).toBe('task A stop failed')

    // 4. Retry A, switch to B before A resolves -> A succeeding does NOT mark B as requested.
    hook.current.stop()
    expect(hook.current.stopping).toBe(true)
    expect(hook.current.error).toBeNull()

    taskId = 'task-b'
    hook.rerender()
    expect(hook.current.stopping).toBe(false)

    reqARetry.resolve()
    await flushMicrotasks()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.requested).toBe(false)
    expect(hook.current.error).toBeNull()

    // Switching back to A reflects A's requested=true state.
    taskId = 'task-a'
    hook.rerender()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.requested).toBe(true)
    expect(hook.current.error).toBeNull()

    // Switching to a different session with the same taskId stays isolated.
    sessionId = 'session-2'
    hook.rerender()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.requested).toBe(false)
    expect(hook.current.error).toBeNull()

    // Empty taskId is idle and calling stop() is a no-op.
    taskId = ''
    hook.rerender()
    const callsBefore = hostMock.mock.calls.length
    hook.current.stop()
    expect(hostMock.mock.calls.length).toBe(callsBefore)

    // Unmounting while a stop request is in flight ignores late rejections cleanly.
    sessionId = 'session-1'
    taskId = 'task-b'
    hook.rerender()
    hook.current.stop()
    expect(hook.current.stopping).toBe(true)
    hook.unmount()
    reqB.reject(new Error('after unmount'))
    await flushMicrotasks()
  })

  it('isolates useStopAgent state per agentSessionId', async () => {
    const cancelA = deferred<void>()
    hostMock.mockImplementation((method: string, params: { sessionId: string }) => {
      expect(method).toBe('sessions.cancel')
      if (params.sessionId === 'agent-a') return cancelA.promise
      return Promise.resolve(undefined)
    })

    let agentId = 'agent-a'
    const hook = mountHook(() => useStopAgent(agentId))
    hook.current.stop()
    expect(hook.current.stopping).toBe(true)

    agentId = 'agent-b'
    hook.rerender()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.error).toBeNull()

    cancelA.reject(new Error('cancel A failed'))
    await flushMicrotasks()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.error).toBeNull()

    agentId = 'agent-a'
    hook.rerender()
    expect(hook.current.stopping).toBe(false)
    expect(hook.current.error).toBe('cancel A failed')

    hook.unmount()
  })
})

describe('hidden-window task log polling pause (C6)', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    hostMock.mockReset()
  })

  function installVisibilityStub(initialHidden: boolean) {
    let hidden = initialHidden
    const listeners = new Set<() => void>()
    vi.stubGlobal('document', {
      get hidden() {
        return hidden
      },
      addEventListener(event: string, listener: () => void) {
        if (event === 'visibilitychange') listeners.add(listener)
      },
      removeEventListener(event: string, listener: () => void) {
        if (event === 'visibilitychange') listeners.delete(listener)
      },
    })
    return {
      setHidden(next: boolean) {
        hidden = next
        for (const listener of [...listeners]) listener()
      },
    }
  }

  it('pauses useCommandLog polling while hidden and immediately catches up when visible again', async () => {
    vi.useFakeTimers()
    const vis = installVisibilityStub(false)
    let pollCount = 0
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.taskLog') {
        pollCount += 1
        return sliceTextAsTaskLog(`line-${pollCount}\n`)
      }
      throw new Error(`unexpected ${method}`)
    })

    const run = makeRun({ status: 'running' })
    const hook = mountHook(() => useCommandLog('session-vis', run, true))
    await flushMicrotasks()
    expect(pollCount).toBe(1)

    // Hide the window: multiple poll intervals elapse with zero host RPCs.
    vis.setHidden(true)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(pollCount).toBe(1)

    // Returning to visibility immediately catches up once and resumes periodic polling.
    vis.setHidden(false)
    await flushMicrotasks()
    expect(pollCount).toBe(2)

    await vi.advanceTimersByTimeAsync(2_000)
    await flushMicrotasks()
    expect(pollCount).toBe(3)

    hook.unmount()
  })

  it('pauses useTaskOutput polling while hidden and catches up immediately on visibility return', async () => {
    vi.useFakeTimers()
    const vis = installVisibilityStub(true)
    let readCount = 0
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'sessions.taskOutput') {
        readCount += 1
        return { output: `out-${readCount}`, truncated: false }
      }
      throw new Error(`unexpected ${method}`)
    })

    const hook = mountHook(() =>
      useTaskOutput('session-vis', 'task-1', { enabled: true, live: true, every: 2_000 }),
    )
    await vi.advanceTimersByTimeAsync(6_000)
    expect(readCount).toBe(0)

    vis.setHidden(false)
    await flushMicrotasks()
    expect(readCount).toBe(1)
    expect(hook.current.text).toBe('out-1')

    vis.setHidden(true)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(readCount).toBe(1)

    vis.setHidden(false)
    await flushMicrotasks()
    expect(readCount).toBe(2)
    expect(hook.current.text).toBe('out-2')

    hook.unmount()
  })
})
