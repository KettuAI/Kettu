import { describe, expect, it } from 'vitest'
import {
  compareSortableSidebarRows,
  hostPinScope,
  hostSupportsSidebarPins,
  isGloballyPinned,
  isHostPinned,
  isProjectPinned,
  isSidebarPinned,
  mergePinnedSessionOrder,
  reorderPinnedProjectOrder,
  reorderSectionRowIds,
  sessionPinScope,
  supportsProjectPin,
  type SortableSidebarRow,
} from './session-pin'

function row(id: string, overrides: Partial<SortableSidebarRow> = {}): SortableSidebarRow {
  return {
    id,
    projectPinned: false,
    pinnedAt: 0,
    updatedAt: 100,
    createdAt: 100,
    title: id,
    ...overrides,
  }
}

describe('session pin scope resolution', () => {
  it('distinguishes unpinned, on-computer global pin, sidebar pin, unknown scope, and project pin', () => {
    expect(sessionPinScope({ pinnedAt: null, scratch: false })).toBeNull()
    expect(sessionPinScope({ pinnedAt: null, pinScope: 'project', scratch: false })).toBeNull()
    expect(sessionPinScope({ pinnedAt: null, pinScope: 'sidebar', scratch: false })).toBeNull()
    expect(sessionPinScope({ pinnedAt: 10, scratch: false })).toBe('global')
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'global', scratch: false })).toBe('global')
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'project', scratch: false })).toBe('project')
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'sidebar', scratch: false })).toBe('sidebar')
    // Unknown values from a future host read as absent (on-computer 'global').
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'future' as 'global', scratch: false })).toBe(
      'global',
    )

    expect(isGloballyPinned({ pinnedAt: 10, scratch: false })).toBe(true)
    expect(isHostPinned({ pinnedAt: 10, scratch: false })).toBe(true)
    expect(isSidebarPinned({ pinnedAt: 10, scratch: false })).toBe(false)
    expect(isProjectPinned({ pinnedAt: 10, scratch: false })).toBe(false)

    expect(isGloballyPinned({ pinnedAt: 10, pinScope: 'sidebar', scratch: false })).toBe(true)
    expect(isHostPinned({ pinnedAt: 10, pinScope: 'sidebar', scratch: false })).toBe(false)
    expect(isSidebarPinned({ pinnedAt: 10, pinScope: 'sidebar', scratch: false })).toBe(true)
    expect(isProjectPinned({ pinnedAt: 10, pinScope: 'sidebar', scratch: false })).toBe(false)

    expect(isGloballyPinned({ pinnedAt: 10, pinScope: 'project', scratch: false })).toBe(false)
    expect(isProjectPinned({ pinnedAt: 10, pinScope: 'project', scratch: false })).toBe(true)

    expect(hostPinScope({ pinnedAt: null })).toBeNull()
    expect(hostPinScope({ pinnedAt: 10 })).toBe('global')
    expect(hostPinScope({ pinnedAt: 10, pinScope: 'sidebar' })).toBe('sidebar')
    expect(hostPinScope({ pinnedAt: 10, pinScope: 'unknown' })).toBe('global')

    expect(hostSupportsSidebarPins(undefined)).toBe(false)
    expect(hostSupportsSidebarPins({ pinnedAt: null })).toBe(false)
    expect(hostSupportsSidebarPins({ pinnedAt: null, sidebarPins: true })).toBe(true)
  })

  it('supports project pin on scratch (No project) sessions when the host allows it', () => {
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'project', scratch: true })).toBe('project')
    expect(isProjectPinned({ pinnedAt: 10, pinScope: 'project', scratch: true })).toBe(true)
    expect(isGloballyPinned({ pinnedAt: 10, pinScope: 'project', scratch: true })).toBe(false)

    expect(supportsProjectPin({ parentId: null, origin: 'user', scratch: false })).toBe(true)
    expect(supportsProjectPin({ parentId: null, origin: 'user', scratch: true })).toBe(false)
    expect(
      supportsProjectPin({ parentId: null, origin: 'user', scratch: true }, { allowScratch: true }),
    ).toBe(true)
    expect(supportsProjectPin({ parentId: 'p', origin: 'user', scratch: false })).toBe(false)
    expect(supportsProjectPin({ parentId: null, origin: 'routine', scratch: false })).toBe(false)
    expect(supportsProjectPin({ parentId: null, origin: 'bot_main', scratch: false })).toBe(false)
    expect(supportsProjectPin({ parentId: null, origin: 'bot_work', scratch: false })).toBe(false)
    expect(supportsProjectPin({ parentId: null, origin: 'task', scratch: false })).toBe(false)
  })
})

describe('compareSortableSidebarRows', () => {
  it('keeps project-pinned rows stably at the top across activity, created, and name modes', () => {
    const items = [
      row('u-latest', { updatedAt: 900, createdAt: 900, title: 'AAA' }),
      row('p-second', {
        projectPinned: true,
        pinnedAt: 20,
        updatedAt: 999,
        createdAt: 999,
        title: 'AAA',
      }),
      row('u-older', { updatedAt: 500, createdAt: 500, title: 'BBB' }),
      row('p-first', {
        projectPinned: true,
        pinnedAt: 10,
        updatedAt: 100,
        createdAt: 100,
        title: 'ZZZ',
      }),
    ]

    for (const mode of ['activity', 'created', 'name'] as const) {
      const ids = [...items]
        .sort(compareSortableSidebarRows(mode, undefined, 'top', 'en'))
        .map((r) => r.id)
      expect(ids).toEqual(['p-first', 'p-second', 'u-latest', 'u-older'])
    }
  })

  it('honors custom order within project-pinned and unpinned sections independently', () => {
    const items = [
      row('u-new', { updatedAt: 500, createdAt: 500 }),
      row('u-1', { updatedAt: 200, createdAt: 200 }),
      row('u-2', { updatedAt: 300, createdAt: 300 }),
      row('p-1', { projectPinned: true, pinnedAt: 10 }),
      row('p-2', { projectPinned: true, pinnedAt: 20 }),
      row('p-new', { projectPinned: true, pinnedAt: 30 }),
    ]

    const ids = [...items]
      .sort(compareSortableSidebarRows('custom', ['p-2', 'p-1', 'u-2', 'u-1'], 'top'))
      .map((r) => r.id)

    // Ordered project-pinned rows follow customOrder, newly pinned unlisted rows append in pin
    // order; unpinned rows stay below with newly created unlisted rows at the top of unpinned.
    expect(ids).toEqual(['p-2', 'p-1', 'p-new', 'u-new', 'u-2', 'u-1'])
  })

  it('keeps Pinned group sorting behavior unchanged when no row is project-pinned', () => {
    const items = [
      row('g-2', { pinnedAt: 20 }),
      row('g-1', { pinnedAt: 10 }),
      row('g-3', { pinnedAt: 30 }),
    ]

    expect(
      [...items].sort(compareSortableSidebarRows('pin', undefined, 'bottom')).map((r) => r.id),
    ).toEqual(['g-1', 'g-2', 'g-3'])
    expect(
      [...items]
        .sort(compareSortableSidebarRows('custom', ['g-2', 'g-1'], 'bottom'))
        .map((r) => r.id),
    ).toEqual(['g-2', 'g-1', 'g-3'])
  })

  it('orders sidebar-pinned rows before on-computer rows in pin mode and for unlisted custom rows', () => {
    const items = [
      row('host-1', { pinnedAt: 10, sidebarPinned: false }),
      row('side-2', { pinnedAt: 30, sidebarPinned: true }),
      row('side-1', { pinnedAt: 20, sidebarPinned: true }),
      row('host-2', { pinnedAt: 15, sidebarPinned: false }),
    ]

    expect(
      [...items].sort(compareSortableSidebarRows('pin', undefined, 'bottom')).map((r) => r.id),
    ).toEqual(['side-1', 'side-2', 'host-1', 'host-2'])
    expect(
      [...items].sort(compareSortableSidebarRows('custom', ['side-2'], 'bottom')).map((r) => r.id),
    ).toEqual(['side-2', 'side-1', 'host-1', 'host-2'])
  })
})

describe('reorderSectionRowIds', () => {
  const rows = [
    { id: 'p1', projectPinned: true },
    { id: 'p2', projectPinned: true },
    { id: 'u1', projectPinned: false },
    { id: 'u2', projectPinned: false },
  ]

  it('reorders within the project-pinned or unpinned section', () => {
    expect(reorderSectionRowIds(rows, 'p2', 'p1', 'before')).toEqual(['p2', 'p1', 'u1', 'u2'])
    expect(reorderSectionRowIds(rows, 'u2', 'u1', 'before')).toEqual(['p1', 'p2', 'u2', 'u1'])
    expect(reorderSectionRowIds(rows, 'p1', 'p2', 'after')).toEqual(['p2', 'p1', 'u1', 'u2'])
  })

  it('rejects cross-section moves and no-op moves', () => {
    expect(reorderSectionRowIds(rows, 'u1', 'p1', 'before')).toBeNull()
    expect(reorderSectionRowIds(rows, 'p1', 'u2', 'after')).toBeNull()
    expect(reorderSectionRowIds(rows, 'u1', 'u1', 'before')).toBeNull()
    expect(reorderSectionRowIds(rows, 'p1', 'p2', 'before')).toBeNull()
  })
})

describe('mergePinnedSessionOrder', () => {
  it('reorders one host in place inside an interleaved custom order without moving other hosts', () => {
    expect(
      mergePinnedSessionOrder({
        sortMode: 'custom',
        customOrder: ['A1', 'B1', 'A2', 'B2'],
        globalOrder: ['A1', 'B1', 'A2', 'B2'],
        reordered: ['A2', 'A1'],
      }),
    ).toEqual(['A2', 'B1', 'A1', 'B2'])
  })

  it('seeds from the full displayed global order when customOrder is absent', () => {
    expect(
      mergePinnedSessionOrder({
        sortMode: 'pin',
        customOrder: undefined,
        globalOrder: ['A1', 'B1', 'A2', 'B2'],
        reordered: ['A2', 'A1'],
      }),
    ).toEqual(['A2', 'B1', 'A1', 'B2'])

    expect(
      mergePinnedSessionOrder({
        sortMode: 'custom',
        customOrder: [],
        globalOrder: ['A1', 'B1', 'A2', 'B2'],
        reordered: ['B2', 'B1'],
      }),
    ).toEqual(['A1', 'B2', 'A2', 'B1'])
  })

  it('preserves displayed global positions when switching from non-custom mode with a stale customOrder', () => {
    expect(
      mergePinnedSessionOrder({
        sortMode: 'activity',
        customOrder: ['B2', 'C1', 'A2', 'B1', 'A1'],
        globalOrder: ['A1', 'B1', 'A2', 'B2'],
        reordered: ['A2', 'A1'],
      }),
    ).toEqual(['A2', 'B1', 'A1', 'B2', 'C1'])
  })

  it('preserves offline host entries and newly pinned items in custom mode', () => {
    expect(
      mergePinnedSessionOrder({
        sortMode: 'custom',
        customOrder: ['A1', 'C1', 'B1', 'A2', 'B2'],
        globalOrder: ['A1', 'B1', 'A2', 'B2', 'A3'],
        reordered: ['A3', 'A1', 'A2'],
      }),
    ).toEqual(['A3', 'C1', 'B1', 'A1', 'B2', 'A2'])
  })

  it('keeps offline host entries in place when reordering in global view', () => {
    expect(
      mergePinnedSessionOrder({
        sortMode: 'custom',
        customOrder: ['A1', 'C1', 'B1', 'A2'],
        globalOrder: ['A1', 'B1', 'A2'],
        reordered: ['A2', 'A1', 'B1'],
      }),
    ).toEqual(['A2', 'C1', 'A1', 'B1'])
  })
})

describe('reorderPinnedProjectOrder', () => {
  it('seeds from the global order across all hosts when no custom order exists yet', () => {
    expect(reorderPinnedProjectOrder(null, ['A1', 'A2'], 1, 0, ['A1', 'B1', 'A2', 'B2'])).toEqual([
      'A2',
      'B1',
      'A1',
      'B2',
    ])

    expect(reorderPinnedProjectOrder([], ['B1', 'B2'], 0, 1, ['A1', 'B1', 'A2', 'B2'])).toEqual([
      'A1',
      'B2',
      'A2',
      'B1',
    ])
  })

  it('keeps other hosts pinned projects in their existing global slots when reordering under one host', () => {
    const current = ['A1', 'B1', 'A2', 'B2']
    expect(reorderPinnedProjectOrder(current, ['A1', 'A2'], 1, 0, current)).toEqual([
      'A2',
      'B1',
      'A1',
      'B2',
    ])
    expect(reorderPinnedProjectOrder(current, ['A1', 'A2'], 0, 1, current)).toEqual([
      'A2',
      'B1',
      'A1',
      'B2',
    ])
  })

  it('preserves offline host entries and newly pinned projects from other hosts', () => {
    expect(
      reorderPinnedProjectOrder(['A1', 'C1', 'B1', 'A2'], ['A1', 'A2', 'A3'], 2, 0, [
        'A1',
        'B1',
        'A2',
        'A3',
        'B2',
      ]),
    ).toEqual(['A3', 'C1', 'B1', 'A1', 'A2', 'B2'])
  })

  it('keeps hidden or offline entries in place when reordering in the combined view', () => {
    expect(
      reorderPinnedProjectOrder(
        ['A1', 'no-project:offline', 'B1', 'A2'],
        ['A1', 'B1', 'A2'],
        2,
        0,
        ['A1', 'B1', 'A2'],
      ),
    ).toEqual(['A2', 'no-project:offline', 'A1', 'B1'])
  })

  it('returns null for no-op or out-of-range moves', () => {
    expect(reorderPinnedProjectOrder(null, ['A1', 'A2'], 0, 0, ['A1', 'A2'])).toBeNull()
    expect(reorderPinnedProjectOrder(null, ['A1', 'A2'], -1, 1, ['A1', 'A2'])).toBeNull()
    expect(reorderPinnedProjectOrder(null, ['A1', 'A2'], 0, 2, ['A1', 'A2'])).toBeNull()
  })

  it('preserves legacy bare custom pin order for host-scoped remote sessions (#11158)', () => {
    const hostA = 'a'.repeat(32)
    const rows = [
      {
        id: 'local-1',
        projectPinned: false,
        pinnedAt: 100,
        updatedAt: 100,
        createdAt: 100,
        title: 'Local',
      },
      {
        id: `kettu-host:${hostA}:remote-1`,
        projectPinned: false,
        pinnedAt: 200,
        updatedAt: 200,
        createdAt: 200,
        title: 'Remote',
      },
    ]
    rows.sort(compareSortableSidebarRows('custom', ['remote-1', 'local-1'], 'bottom'))
    expect(rows.map((r) => r.id)).toEqual([`kettu-host:${hostA}:remote-1`, 'local-1'])
  })
})
