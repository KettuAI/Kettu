import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IdleSessionsSettings } from '@shared/idle-release'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { IdleRelease, MEMORY_READ_MS, type MemoryReading } from './idle-release'

function makeIdleRelease(options: {
  settings?: () => IdleSessionsSettings
  read?: () => Promise<MemoryReading>
}) {
  let currentSettings: IdleSessionsSettings = DEFAULT_SETTINGS.idleSessions
  const reads = vi.fn(
    options.read ?? (async (): Promise<MemoryReading> => ({ state: 'plenty', available: 45 })),
  )
  const changed = vi.fn()
  const logs: { level: string; message: string }[] = []
  const idle = new IdleRelease({
    platform: 'darwin',
    settings: options.settings ?? (() => currentSettings),
    log: (level, message) => logs.push({ level, message }),
    changed,
    read: () => reads(),
    totalBytes: () => 16 * 1024 ** 3,
  })
  return {
    idle,
    reads,
    changed,
    logs,
    setSettings: (next: IdleSessionsSettings) => {
      currentSettings = next
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('IdleRelease on-demand memory polling', () => {
  it('does not poll memory while idle with zero active local sessions', async () => {
    vi.useFakeTimers()
    const { idle, reads, changed } = makeIdleRelease({})

    idle.start()
    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS * 5)

    expect(reads).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(idle.memoryState()).toBe('unknown')

    idle.stop()
  })

  it('starts polling when a local session becomes active and stops once idle again', async () => {
    vi.useFakeTimers()
    let available = 50
    const { idle, reads, changed } = makeIdleRelease({
      read: async () => ({
        state: available >= 20 ? 'plenty' : 'tight',
        available,
      }),
    })

    idle.start()
    expect(reads).not.toHaveBeenCalled()

    idle.setActive(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toHaveBeenCalledTimes(1)
    expect(idle.memoryState()).toBe('plenty')
    expect(changed).toHaveBeenCalledTimes(1)

    // Subsequent 60s tick polls again while active.
    available = 15
    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS)
    expect(reads).toHaveBeenCalledTimes(2)
    expect(idle.memoryState()).toBe('tight')
    expect(changed).toHaveBeenCalledTimes(2)

    // Dropping to 0 local sessions stops the timer cleanly.
    idle.setActive(false)
    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS * 5)
    expect(reads).toHaveBeenCalledTimes(2)

    // Becoming active again restarts polling immediately.
    available = 60
    idle.setActive(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toHaveBeenCalledTimes(3)
    expect(idle.memoryState()).toBe('plenty')
    expect(changed).toHaveBeenCalledTimes(3)

    idle.stop()
    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS * 3)
    expect(reads).toHaveBeenCalledTimes(3)
  })

  it('skips polling when idle release mode is never/custom and resumes when switched back to auto', async () => {
    vi.useFakeTimers()
    const { idle, reads, setSettings } = makeIdleRelease({})

    setSettings({ ...DEFAULT_SETTINGS.idleSessions, release: 'never' })
    idle.start()
    idle.setActive(true)
    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS * 3)
    expect(reads).not.toHaveBeenCalled()

    setSettings({ ...DEFAULT_SETTINGS.idleSessions, release: 'custom' })
    idle.notify()
    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS * 3)
    expect(reads).not.toHaveBeenCalled()

    setSettings({ ...DEFAULT_SETTINGS.idleSessions, release: 'auto' })
    idle.notify()
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS)
    expect(reads).toHaveBeenCalledTimes(2)

    idle.stop()
  })

  it('reads memory once on demand for readState() without starting background polling', async () => {
    vi.useFakeTimers()
    const { idle, reads, changed } = makeIdleRelease({
      read: async () => ({ state: 'plenty', available: 42 }),
    })

    idle.start()
    const snapshot = await idle.readState()
    expect(snapshot.memory).toBe('plenty')
    expect(reads).toHaveBeenCalledTimes(1)
    expect(changed).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(MEMORY_READ_MS * 5)
    expect(reads).toHaveBeenCalledTimes(1)

    idle.stop()
  })
})
