import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TOOLBAR_HIDDEN,
  DEFAULT_TOOLBAR_LEFT,
  DEFAULT_TOOLBAR_RIGHT,
  isDefaultToolbar,
  isToolbarHiddenList,
  isToolbarItemList,
  isToolbarPartition,
  normalizeToolbarSettings,
  TOOLBAR_ITEMS,
} from './toolbar'

describe('toolbar settings normalization', () => {
  it('returns the default layout when nothing is stored', () => {
    expect(normalizeToolbarSettings(undefined, undefined, undefined)).toEqual({
      toolbarLeft: ['pin'],
      toolbarRight: [
        'search',
        'activity',
        'new-session',
        'overview',
        'all-history',
        'terminal',
        'settings',
      ],
      toolbarHidden: ['new-session', 'overview', 'all-history', 'terminal', 'settings'],
    })
  })

  it('keeps stored sides and hidden entries including history', () => {
    const result = normalizeToolbarSettings(
      ['search', 'pin'],
      ['activity', 'terminal', 'new-session', 'overview', 'all-history', 'settings'],
      ['history', 'new-session', 'overview', 'all-history', 'settings'],
    )
    expect(result).toEqual({
      toolbarLeft: ['search', 'pin'],
      toolbarRight: ['activity', 'terminal', 'new-session', 'overview', 'all-history', 'settings'],
      toolbarHidden: ['history', 'new-session', 'overview', 'all-history', 'settings'],
    })
  })

  it('drops unknown ids, removes duplicates across sides, and appends missing items to the right hidden', () => {
    const result = normalizeToolbarSettings(
      ['search', 'future-item', 'search', 42],
      ['search', 'activity', null, 'activity'],
      ['history', 'future-item', 'history'],
    )
    expect(result.toolbarLeft).toEqual(['search'])
    expect(result.toolbarRight).toEqual([
      'activity',
      'pin',
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
    expect(result.toolbarHidden).toEqual([
      'history',
      'pin',
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
  })

  it('appends newly added catalog items to the right list as hidden when migrating older layouts', () => {
    const result = normalizeToolbarSettings(['pin'], ['search', 'activity'], [])
    expect(result.toolbarLeft).toEqual(['pin'])
    expect(result.toolbarRight).toEqual([
      'search',
      'activity',
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
    expect(result.toolbarHidden).toEqual([
      'new-session',
      'overview',
      'all-history',
      'terminal',
      'settings',
    ])
  })

  it('preserves default sides when only toolbarHidden is stored', () => {
    const result = normalizeToolbarSettings(undefined, undefined, ['history', 'pin'])
    expect(result).toEqual({
      toolbarLeft: [...DEFAULT_TOOLBAR_LEFT],
      toolbarRight: [...DEFAULT_TOOLBAR_RIGHT],
      toolbarHidden: ['history', 'pin'],
    })
  })

  it('allows moving all items to one side without inventing missing entries', () => {
    const allLeft = normalizeToolbarSettings([...TOOLBAR_ITEMS], [], [])
    expect(allLeft.toolbarLeft).toEqual([...TOOLBAR_ITEMS])
    expect(allLeft.toolbarRight).toEqual([])
    expect(allLeft.toolbarHidden).toEqual([])

    const allRight = normalizeToolbarSettings([], [...TOOLBAR_ITEMS], ['pin'])
    expect(allRight.toolbarLeft).toEqual([])
    expect(allRight.toolbarRight).toEqual([...TOOLBAR_ITEMS])
    expect(allRight.toolbarHidden).toEqual(['pin'])
  })

  it('falls back to defaults for non-array values', () => {
    expect(normalizeToolbarSettings('pin', { right: true }, 123)).toEqual({
      toolbarLeft: [...DEFAULT_TOOLBAR_LEFT],
      toolbarRight: [...DEFAULT_TOOLBAR_RIGHT],
      toolbarHidden: [...DEFAULT_TOOLBAR_HIDDEN],
    })
  })
})

describe('toolbar validation and default checks', () => {
  it('validates strict item lists, hidden lists and full partitions', () => {
    expect(isToolbarItemList(['pin', 'search'])).toBe(true)
    expect(isToolbarItemList(['pin', 'pin'])).toBe(false)
    expect(isToolbarItemList(['history'])).toBe(false)
    expect(isToolbarItemList(['unknown'])).toBe(false)

    expect(isToolbarHiddenList(['history', 'pin'])).toBe(true)
    expect(isToolbarHiddenList(['history', 'history'])).toBe(false)
    expect(isToolbarHiddenList(['toggle'])).toBe(false)

    expect(isToolbarPartition(DEFAULT_TOOLBAR_LEFT, DEFAULT_TOOLBAR_RIGHT)).toBe(true)
    expect(isToolbarPartition(['pin', 'search'], ['search', 'activity'])).toBe(false)
    expect(isToolbarPartition(['pin'], ['search', 'activity'])).toBe(false)
  })

  it('detects default state with and without Always on top', () => {
    const defaults = {
      toolbarLeft: [...DEFAULT_TOOLBAR_LEFT],
      toolbarRight: [...DEFAULT_TOOLBAR_RIGHT],
      toolbarHidden: [...DEFAULT_TOOLBAR_HIDDEN],
    }
    expect(isDefaultToolbar(defaults, { includePin: true })).toBe(true)
    expect(isDefaultToolbar(defaults, { includePin: false })).toBe(true)

    expect(
      isDefaultToolbar({ ...defaults, toolbarHidden: ['history', ...DEFAULT_TOOLBAR_HIDDEN] }),
    ).toBe(false)

    // Pin position or visibility is ignored on platforms that do not list it in the toolbar.
    const pinMoved = {
      toolbarLeft: [],
      toolbarRight: [...DEFAULT_TOOLBAR_RIGHT, 'pin'] as typeof DEFAULT_TOOLBAR_RIGHT,
      toolbarHidden: [...DEFAULT_TOOLBAR_HIDDEN, 'pin'] as typeof DEFAULT_TOOLBAR_HIDDEN,
    }
    expect(isDefaultToolbar(pinMoved, { includePin: true })).toBe(false)
    expect(isDefaultToolbar(pinMoved, { includePin: false })).toBe(true)
  })
})
