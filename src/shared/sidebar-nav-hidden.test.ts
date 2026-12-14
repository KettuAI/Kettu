import { describe, expect, it } from 'vitest'
import { SIDEBAR_PAGES, type SidebarPage } from './settings'
import {
  isHiddenSidebarPageActive,
  partitionSidebarPages,
  sidebarPageForSearchAction,
} from './sidebar-nav-hidden'

describe('sidebar hidden pages temporary access (#4730)', () => {
  it('keeps all pages visible and produces an empty hidden list when nothing is hidden', () => {
    const result = partitionSidebarPages(SIDEBAR_PAGES, [])
    expect(result.visible).toEqual([...SIDEBAR_PAGES])
    expect(result.hidden).toEqual([])
    expect(isHiddenSidebarPageActive('marketplace', result.hidden)).toBe(false)
  })

  it('partitions visible and hidden pages in user-configured sidebarOrder without duplicates', () => {
    const order: SidebarPage[] = [
      'marketplace',
      'overview',
      'usage',
      'artifacts',
      'routines',
      'remoteDesktop',
    ]
    const hidden: SidebarPage[] = ['routines', 'marketplace', 'routines']
    const result = partitionSidebarPages(order, hidden)
    expect(result.visible).toEqual(['overview', 'usage', 'artifacts', 'remoteDesktop'])
    expect(result.hidden).toEqual(['marketplace', 'routines'])
  })

  it('omits conditionally unavailable pages from both visible and hidden lists', () => {
    const result = partitionSidebarPages(SIDEBAR_PAGES, ['remoteDesktop'], ['remoteDesktop'])
    expect(result.visible).toEqual(['overview', 'artifacts', 'routines', 'marketplace', 'usage'])
    expect(result.hidden).toEqual([])
    expect(partitionSidebarPages(SIDEBAR_PAGES, [], ['remoteDesktop']).visible).toEqual([
      'overview',
      'artifacts',
      'routines',
      'marketplace',
      'usage',
    ])
  })

  it('marks the More entry active only when the currently open page is hidden', () => {
    const hidden: SidebarPage[] = ['marketplace', 'usage']
    expect(isHiddenSidebarPageActive('marketplace', hidden)).toBe(true)
    expect(isHiddenSidebarPageActive('usage', hidden)).toBe(true)
    expect(isHiddenSidebarPageActive('overview', hidden)).toBe(false)
    expect(isHiddenSidebarPageActive(null, hidden)).toBe(false)
  })

  it('maps command palette navigation actions to their sidebar pages', () => {
    expect(sidebarPageForSearchAction('openOverview')).toBe('overview')
    expect(sidebarPageForSearchAction('openUsage')).toBe('usage')
    expect(sidebarPageForSearchAction('openArtifacts')).toBe('artifacts')
    expect(sidebarPageForSearchAction('openRoutines')).toBe('routines')
    expect(sidebarPageForSearchAction('openMarketplace')).toBe('marketplace')
    expect(sidebarPageForSearchAction('openRemoteDesktop')).toBe('remoteDesktop')
    expect(sidebarPageForSearchAction('newSession')).toBeNull()
    expect(sidebarPageForSearchAction('openSettings')).toBeNull()
  })
})
