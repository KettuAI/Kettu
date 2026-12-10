import { describe, expect, it } from 'vitest'
import {
  compareSortableSidebarRows,
  isGloballyPinned,
  isProjectPinned,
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
  it('distinguishes unpinned, legacy global pin, explicit global pin, and project pin', () => {
    expect(sessionPinScope({ pinnedAt: null, scratch: false })).toBeNull()
    expect(sessionPinScope({ pinnedAt: null, pinScope: 'project', scratch: false })).toBeNull()
    expect(sessionPinScope({ pinnedAt: 10, scratch: false })).toBe('global')
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'global', scratch: false })).toBe('global')
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'project', scratch: false })).toBe('project')

    expect(isGloballyPinned({ pinnedAt: 10, scratch: false })).toBe(true)
    expect(isProjectPinned({ pinnedAt: 10, scratch: false })).toBe(false)
    expect(isGloballyPinned({ pinnedAt: 10, pinScope: 'project', scratch: false })).toBe(false)
    expect(isProjectPinned({ pinnedAt: 10, pinScope: 'project', scratch: false })).toBe(true)
  })

  it('always resolves scratch (No project) sessions to global pin and disallows project pin', () => {
    expect(sessionPinScope({ pinnedAt: 10, pinScope: 'project', scratch: true })).toBe('global')
    expect(isProjectPinned({ pinnedAt: 10, pinScope: 'project', scratch: true })).toBe(false)
    expect(isGloballyPinned({ pinnedAt: 10, pinScope: 'project', scratch: true })).toBe(true)

    expect(supportsProjectPin({ parentId: null, origin: 'user', scratch: false })).toBe(true)
    expect(supportsProjectPin({ parentId: null, origin: 'user', scratch: true })).toBe(false)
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
