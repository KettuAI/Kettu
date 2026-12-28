import { describe, expect, it, vi } from 'vitest'
import { SessionChangeBatcher, type SessionChangeBatch } from './change-batcher'

describe('SessionChangeBatcher', () => {
  it('coalesces multiple same-tick session changes into a single flush', async () => {
    const flushed: SessionChangeBatch[] = []
    const batcher = new SessionChangeBatcher({
      onFlush: (batch) => flushed.push(batch),
    })
    const sentFolders = new Set(['/repo/a'])

    batcher.noteSummary(
      { id: 's1', archivedAt: null, projectPath: '/repo/a', origin: 'user' },
      false,
      sentFolders,
    )
    batcher.noteSummary(
      { id: 's2', archivedAt: null, projectPath: '/repo/a', origin: 'user' },
      false,
      sentFolders,
    )
    batcher.noteSummary(
      { id: 's1', archivedAt: null, projectPath: '/repo/a', origin: 'user' },
      false,
      sentFolders,
    )

    expect(flushed).toHaveLength(0)
    await Promise.resolve()
    expect(flushed).toHaveLength(1)
    expect([...flushed[0]!.changedIds].sort()).toEqual(['s1', 's2'])
    expect(flushed[0]!.folders).toBe(false)
    expect(flushed[0]!.botWorking).toBe(false)

    // Subsequent update to already-known unarchived session does not re-flag archiveStateChanged.
    batcher.noteSummary(
      { id: 's1', archivedAt: null, projectPath: '/repo/a', origin: 'user' },
      false,
      sentFolders,
    )
    await Promise.resolve()
    expect(flushed).toHaveLength(2)
    expect(flushed[1]!.archiveStateChanged).toBe(false)

    // Archiving sets archiveStateChanged = true; bot_work sets botWorking = true.
    batcher.noteSummary(
      { id: 's1', archivedAt: 1_000, projectPath: '/repo/a', origin: 'bot_work' },
      true,
      sentFolders,
    )
    await Promise.resolve()
    expect(flushed).toHaveLength(3)
    expect(flushed[2]!.archiveStateChanged).toBe(true)
    expect(flushed[2]!.folders).toBe(true)
    expect(flushed[2]!.botWorking).toBe(true)
  })

  it('cancels pending work on dispose', async () => {
    const onFlush = vi.fn()
    const batcher = new SessionChangeBatcher({ onFlush })
    batcher.noteRemoved('s1', true)
    batcher.dispose()
    await Promise.resolve()
    expect(onFlush).not.toHaveBeenCalled()
  })
})
