import { describe, expect, it } from 'vitest'
import {
  archiveWavesForAlone,
  canArchiveSession,
  rootSessionIds,
  type ArchivableSession,
} from './session-archive'

function summary(overrides: Partial<ArchivableSession> = {}): ArchivableSession {
  return {
    status: 'ready',
    parentId: null,
    origin: 'user',
    archivedAt: null,
    ...overrides,
  }
}

describe('canArchiveSession', () => {
  it('allows ordinary top-level sessions and ordinary sub-sessions', () => {
    expect(canArchiveSession(summary())).toBe(true)
    expect(canArchiveSession(summary({ parentId: 'parent-1' }))).toBe(true)
    expect(canArchiveSession(summary({ parentId: 'parent-1', status: 'running' }))).toBe(true)
    expect(canArchiveSession(summary({ parentId: 'parent-1', archivedAt: undefined }))).toBe(true)
  })

  it('allows finished top-level bot_work while blocking running, nested, or archived bot_work', () => {
    expect(canArchiveSession(summary({ origin: 'bot_work', status: 'ready' }))).toBe(true)
    expect(canArchiveSession(summary({ origin: 'bot_work', status: 'closed' }))).toBe(true)
    expect(canArchiveSession(summary({ origin: 'bot_work', status: 'starting' }))).toBe(false)
    expect(canArchiveSession(summary({ origin: 'bot_work', status: 'running' }))).toBe(false)
    expect(canArchiveSession(summary({ origin: 'bot_work', status: 'awaiting_permission' }))).toBe(
      false,
    )
    expect(
      canArchiveSession(summary({ origin: 'bot_work', status: 'ready', workPending: true })),
    ).toBe(false)
    expect(
      canArchiveSession(
        summary({
          origin: 'bot_work',
          status: 'ready',
          stillRunning: { commands: 1, subagents: 0, reportsBack: false },
        }),
      ),
    ).toBe(false)
    expect(
      canArchiveSession(summary({ origin: 'bot_work', status: 'ready', activeBotRequest: true })),
    ).toBe(false)
    expect(canArchiveSession(summary({ origin: 'bot_work', status: 'failed' }))).toBe(true)
    expect(
      canArchiveSession(summary({ origin: 'bot_work', status: 'ready', parentId: 'parent-1' })),
    ).toBe(false)
    expect(canArchiveSession(summary({ origin: 'bot_work', status: 'ready', archivedAt: 1 }))).toBe(
      false,
    )
  })

  it('preserves boundaries for subagent, bot_main, task, and already-archived sessions', () => {
    expect(canArchiveSession(summary({ origin: 'subagent', parentId: 'parent-1' }))).toBe(false)
    expect(canArchiveSession(summary({ origin: 'bot_main' }))).toBe(false)
    expect(canArchiveSession(summary({ origin: 'task' }))).toBe(false)
    expect(canArchiveSession(summary({ origin: 'task', parentId: 'parent-1' }))).toBe(false)
    expect(canArchiveSession(summary({ archivedAt: 100 }))).toBe(false)
    expect(canArchiveSession(summary({ parentId: 'parent-1', archivedAt: 100 }))).toBe(false)
  })

  it('supports bulk-archive eligibility across sub-sessions, mixed parents, and finished bot_work', () => {
    const canArchiveAll = (items: readonly ArchivableSession[]) =>
      items.length > 0 && items.every(canArchiveSession)

    expect(
      canArchiveAll([summary({ parentId: 'parent-1' }), summary({ parentId: 'parent-1' })]),
    ).toBe(true)
    expect(canArchiveAll([summary(), summary({ parentId: 'parent-1' })])).toBe(true)
    expect(
      canArchiveAll([
        summary({ parentId: 'parent-1' }),
        summary({ origin: 'bot_work', status: 'ready' }),
      ]),
    ).toBe(true)
    expect(
      canArchiveAll([
        summary({ parentId: 'parent-1' }),
        summary({ origin: 'subagent', parentId: 'parent-1' }),
      ]),
    ).toBe(false)
    expect(
      canArchiveAll([summary({ parentId: 'parent-1' }), summary({ origin: 'bot_main' })]),
    ).toBe(false)
    expect(canArchiveAll([summary({ parentId: 'parent-1' }), summary({ origin: 'task' })])).toBe(
      false,
    )
    expect(
      canArchiveAll([
        summary({ parentId: 'parent-1' }),
        summary({ origin: 'bot_work', status: 'running' }),
      ]),
    ).toBe(false)
  })
})

describe('multi-session parent/child archive planning', () => {
  const byId = {
    p: { parentId: null },
    c1: { parentId: 'p' },
    c2: { parentId: 'p' },
    g1: { parentId: 'c1' },
    other: { parentId: null },
  }

  it('deduplicates descendants under selected ancestors for rootSessionIds', () => {
    expect(rootSessionIds(['c1', 'c2'], byId)).toEqual(['c1', 'c2'])
    expect(rootSessionIds(['p', 'c1', 'g1', 'other'], byId)).toEqual(['p', 'other'])
    expect(rootSessionIds(['c1', 'c1'], byId)).toEqual(['c1'])
  })

  it('orders nested selections deepest-first for archiveWavesForAlone and keeps non-nested selections parallel', () => {
    expect(archiveWavesForAlone([], byId)).toEqual([])
    expect(archiveWavesForAlone(['c1'], byId)).toEqual([['c1']])
    expect(archiveWavesForAlone(['c1', 'c2', 'other'], byId)).toEqual([['c1', 'c2', 'other']])
    expect(archiveWavesForAlone(['p', 'c1', 'other'], byId)).toEqual([['c1'], ['p', 'other']])
    expect(archiveWavesForAlone(['p', 'c1', 'g1'], byId)).toEqual([['g1'], ['c1'], ['p']])
  })

  it('guards against cyclic parent references without infinite loops', () => {
    const cyclic = {
      a: { parentId: 'b' },
      b: { parentId: 'a' },
    }
    expect(rootSessionIds(['a', 'b'], cyclic)).toEqual([])
    expect(archiveWavesForAlone(['a', 'b'], cyclic)).toEqual([['a', 'b']])
  })
})
