import { describe, expect, it } from 'vitest'
import {
  isAccidentalMenuStop,
  MENU_STOP_GUARD_MS,
  multiSessionMenuGroups,
  sessionMenuGroups,
  type SessionMenuContext,
} from './session-menu-model'

const BASE_SUMMARY = {
  status: 'ready' as const,
  parentId: null,
  origin: 'user' as const,
  pr: null,
  prs: undefined,
}

const BASE_CONTEXT: SessionMenuContext = {
  canFork: true,
  local: true,
  terminal: true,
  resume: true,
}

describe('sessionMenuGroups closeTerminals item', () => {
  it('omits closeTerminals when the session has no open terminals', () => {
    const row = sessionMenuGroups(BASE_SUMMARY, { ...BASE_CONTEXT, place: 'row' }).flat()
    const more = sessionMenuGroups(BASE_SUMMARY, { ...BASE_CONTEXT, place: 'more' }).flat()
    expect(row).not.toContain('closeTerminals')
    expect(more).not.toContain('closeTerminals')
  })

  it('omits closeTerminals when terminals are not allowed on the host', () => {
    const groups = sessionMenuGroups(BASE_SUMMARY, {
      ...BASE_CONTEXT,
      place: 'more',
      terminal: false,
      hasTerminals: true,
    }).flat()
    expect(groups).not.toContain('closeTerminals')
    expect(groups).not.toContain('openTerminal')
  })

  it('places closeTerminals right after openTerminal in the header More menu when terminals exist', () => {
    const groups = sessionMenuGroups(BASE_SUMMARY, {
      ...BASE_CONTEXT,
      place: 'more',
      hasTerminals: true,
    })
    const terminalGroup = groups.find((group) => group.includes('openTerminal'))
    expect(terminalGroup).toEqual([
      'openInEditor',
      'showInFolder',
      'openTerminal',
      'closeTerminals',
    ])
  })

  it('places closeTerminals in the ending group of the sidebar row menu when terminals exist', () => {
    const groups = sessionMenuGroups(BASE_SUMMARY, {
      ...BASE_CONTEXT,
      place: 'row',
      hasTerminals: true,
    })
    const ending = groups.at(-1)
    expect(ending).toEqual(['closeTerminals', 'archive', 'delete'])
  })

  it('offers closeTerminals for a subagent only when it has open terminals', () => {
    const subagent = { ...BASE_SUMMARY, parentId: 'parent-1', origin: 'subagent' as const }
    expect(
      sessionMenuGroups(subagent, { ...BASE_CONTEXT, hasTerminals: false }).flat(),
    ).not.toContain('closeTerminals')
    expect(sessionMenuGroups(subagent, { ...BASE_CONTEXT, hasTerminals: true }).flat()).toContain(
      'closeTerminals',
    )
  })
})

describe('sessionMenuGroups copySessionId item', () => {
  it('places copySessionId right after copyResume in both row and more menus', () => {
    const rowGroup = sessionMenuGroups(BASE_SUMMARY, { ...BASE_CONTEXT, place: 'row' }).find(
      (group) => group.includes('copySessionId'),
    )
    const moreGroup = sessionMenuGroups(BASE_SUMMARY, { ...BASE_CONTEXT, place: 'more' }).find(
      (group) => group.includes('copySessionId'),
    )
    expect(rowGroup).toEqual([
      'openInSplit',
      'copyResume',
      'copySessionId',
      'showInFolder',
      'exportConversation',
    ])
    expect(moreGroup).toEqual(['copyResume', 'copySessionId', 'exportConversation'])
  })

  it('keeps copySessionId in row and more menus on web/remote hosts and without a resume command', () => {
    const remoteContext: SessionMenuContext = {
      ...BASE_CONTEXT,
      local: false,
      terminal: false,
      resume: false,
    }
    const rowGroup = sessionMenuGroups(BASE_SUMMARY, { ...remoteContext, place: 'row' }).find(
      (group) => group.includes('copySessionId'),
    )
    const moreGroup = sessionMenuGroups(BASE_SUMMARY, { ...remoteContext, place: 'more' }).find(
      (group) => group.includes('copySessionId'),
    )
    expect(rowGroup).toEqual(['openInSplit', 'copySessionId', 'exportConversation'])
    expect(moreGroup).toEqual(['copySessionId', 'exportConversation'])
  })

  it('includes copySessionId for sub-sessions and keeps subagent menus consistent across places', () => {
    const subSession = { ...BASE_SUMMARY, parentId: 'parent-1', origin: 'user' as const }
    expect(sessionMenuGroups(subSession, { ...BASE_CONTEXT, place: 'row' }).flat()).toContain(
      'copySessionId',
    )
    expect(sessionMenuGroups(subSession, { ...BASE_CONTEXT, place: 'more' }).flat()).toContain(
      'copySessionId',
    )

    const subagent = { ...BASE_SUMMARY, parentId: 'parent-1', origin: 'subagent' as const }
    expect(sessionMenuGroups(subagent, { ...BASE_CONTEXT, place: 'row' }).flat()).not.toContain(
      'copySessionId',
    )
    expect(sessionMenuGroups(subagent, { ...BASE_CONTEXT, place: 'more' }).flat()).not.toContain(
      'copySessionId',
    )
  })

  it('treats workflow task step sessions as nested rows with copy/export/delete actions but no pin, archive, or fork', () => {
    const taskStep = { ...BASE_SUMMARY, parentId: null, origin: 'task' as const }
    const rowItems = sessionMenuGroups(taskStep, {
      ...BASE_CONTEXT,
      place: 'row',
      rename: false,
    }).flat()
    const moreItems = sessionMenuGroups(taskStep, {
      ...BASE_CONTEXT,
      place: 'more',
    }).flat()

    expect(rowItems).toContain('copyResume')
    expect(rowItems).toContain('copySessionId')
    expect(rowItems).toContain('openInSplit')
    expect(rowItems).toContain('exportConversation')
    expect(rowItems).toContain('delete')
    expect(rowItems).not.toContain('pin')
    expect(rowItems).not.toContain('archive')
    expect(rowItems).not.toContain('fork')
    expect(rowItems).not.toContain('rename')

    expect(moreItems).toContain('copyResume')
    expect(moreItems).toContain('copySessionId')
    expect(moreItems).not.toContain('pin')
    expect(moreItems).not.toContain('archive')
    expect(moreItems).not.toContain('fork')
  })
})

describe('sessionMenuGroups destructive stop placement (#3398)', () => {
  it('does not place destructive stop at index 0 for running sessions in row or more menus', () => {
    const running = { ...BASE_SUMMARY, status: 'running' as const }
    const rowGroups = sessionMenuGroups(running, { ...BASE_CONTEXT, place: 'row' })
    const moreGroups = sessionMenuGroups(running, { ...BASE_CONTEXT, place: 'more' })

    expect(rowGroups[0]?.[0]).not.toBe('stop')
    expect(rowGroups[0]).toEqual(['pin', 'unread', 'rename', 'regenerateTitle'])
    expect(rowGroups.at(-1)).toContain('stop')

    expect(moreGroups[0]?.[0]).not.toBe('stop')
    expect(moreGroups[0]).toEqual(['rename', 'regenerateTitle', 'pin', 'fork'])
    expect(moreGroups.at(-1)).toContain('stop')
  })

  it('places stop after non-destructive items for running subagents and multi-selection', () => {
    const subagent = {
      ...BASE_SUMMARY,
      status: 'running' as const,
      parentId: 'parent-1',
      origin: 'subagent' as const,
    }
    const subagentGroups = sessionMenuGroups(subagent, { ...BASE_CONTEXT, place: 'row' })
    expect(subagentGroups[0]).toEqual(['open'])
    expect(subagentGroups.at(-1)).toEqual(['stop'])

    const multiGroups = multiSessionMenuGroups([
      {
        status: 'running',
        parentId: null,
        origin: 'user',
        attention: 'none',
        pinnedAt: null,
      },
      {
        status: 'awaiting_permission',
        parentId: null,
        origin: 'user',
        attention: 'none',
        pinnedAt: null,
      },
    ])
    expect(multiGroups[0]?.[0]).not.toBe('stop')
    expect(multiGroups.at(-1)).toEqual(['stop', 'archive'])
  })

  it('keeps non-destructive retry in the leading group for failed sessions', () => {
    const failed = { ...BASE_SUMMARY, status: 'failed' as const }
    const rowGroups = sessionMenuGroups(failed, { ...BASE_CONTEXT, place: 'row' })
    expect(rowGroups[0]).toEqual(['retry'])
  })

  it('guards rapid pointer Stop clicks right after menu open while allowing keyboard and intentional clicks', () => {
    expect(isAccidentalMenuStop(null, 100, 1)).toBe(true)
    expect(isAccidentalMenuStop(100, 100 + MENU_STOP_GUARD_MS - 1, 1)).toBe(true)
    expect(isAccidentalMenuStop(100, 100 + MENU_STOP_GUARD_MS, 1)).toBe(false)
    expect(isAccidentalMenuStop(100, 100, 0)).toBe(false)
    expect(isAccidentalMenuStop(null, 100, undefined)).toBe(false)
  })
})

describe('sessionMenuGroups regenerateTitle item (#3827)', () => {
  it('places regenerateTitle immediately after rename in both sidebar row and header More menus', () => {
    const rowGroup = sessionMenuGroups(BASE_SUMMARY, { ...BASE_CONTEXT, place: 'row' }).find(
      (group) => group.includes('rename'),
    )
    const moreGroup = sessionMenuGroups(BASE_SUMMARY, { ...BASE_CONTEXT, place: 'more' }).find(
      (group) => group.includes('rename'),
    )
    expect(rowGroup).toEqual(['pin', 'unread', 'rename', 'regenerateTitle'])
    expect(moreGroup).toEqual(['rename', 'regenerateTitle', 'pin', 'fork'])

    const subSession = { ...BASE_SUMMARY, parentId: 'parent-1', origin: 'user' as const }
    const subRowGroup = sessionMenuGroups(subSession, { ...BASE_CONTEXT, place: 'row' }).find(
      (group) => group.includes('rename'),
    )
    expect(subRowGroup).toEqual(['unread', 'rename', 'regenerateTitle'])
  })

  it('omits regenerateTitle when rename is unavailable or for subagents', () => {
    expect(
      sessionMenuGroups(BASE_SUMMARY, { ...BASE_CONTEXT, place: 'row', rename: false }).flat(),
    ).not.toContain('regenerateTitle')
    const subagent = { ...BASE_SUMMARY, parentId: 'parent-1', origin: 'subagent' as const }
    expect(sessionMenuGroups(subagent, { ...BASE_CONTEXT, place: 'row' }).flat()).not.toContain(
      'regenerateTitle',
    )
    expect(sessionMenuGroups(subagent, { ...BASE_CONTEXT, place: 'more' }).flat()).not.toContain(
      'regenerateTitle',
    )
  })
})

describe('sessionMenuGroups read-only Bot work sessions (#3901)', () => {
  it('offers only read-only inspection actions and stop while running for bot_work sessions', () => {
    const idleWork = { ...BASE_SUMMARY, origin: 'bot_work' as const, status: 'ready' as const }
    const runningWork = { ...BASE_SUMMARY, origin: 'bot_work' as const, status: 'running' as const }
    const failedWork = { ...BASE_SUMMARY, origin: 'bot_work' as const, status: 'failed' as const }

    const forbidden = [
      'rename',
      'regenerateTitle',
      'pin',
      'unread',
      'retry',
      'fork',
      'forkSame',
      'newSubSession',
      'openTerminal',
      'closeTerminals',
      'removeWorktree',
      'archive',
      'delete',
      'copyResume',
    ]

    for (const place of ['row', 'more'] as const) {
      const idleItems = sessionMenuGroups(idleWork, {
        ...BASE_CONTEXT,
        place,
        hasTerminals: true,
        worktree: true,
        removeWorktree: true,
        leave: place === 'more',
      }).flat()
      for (const item of forbidden) expect(idleItems).not.toContain(item)
      expect(idleItems).toContain('copySessionId')
      expect(idleItems).toContain('exportConversation')
      expect(idleItems).toContain('showInFolder')
      expect(idleItems).not.toContain('stop')

      const runningItems = sessionMenuGroups(runningWork, { ...BASE_CONTEXT, place }).flat()
      expect(runningItems).toContain('stop')
      expect(runningItems[0]).not.toBe('stop')

      const failedItems = sessionMenuGroups(failedWork, { ...BASE_CONTEXT, place }).flat()
      expect(failedItems).not.toContain('retry')
    }
  })

  it('excludes bot_work sessions from pin, archive, and delete in multi-select menus', () => {
    const groups = multiSessionMenuGroups([
      {
        status: 'running',
        parentId: null,
        origin: 'bot_work',
        attention: 'none',
        pinnedAt: null,
      },
      {
        status: 'running',
        parentId: null,
        origin: 'user',
        attention: 'none',
        pinnedAt: null,
      },
    ])
    const flat = groups.flat()
    expect(flat).not.toContain('pin')
    expect(flat).not.toContain('archive')
    expect(flat).not.toContain('delete')
    expect(flat).toContain('stop')
  })
})
