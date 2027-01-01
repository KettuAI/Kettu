import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { newSession } from '@renderer/app/actions'
import { Root } from '@renderer/app/root'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  MARKETPLACE_INSTALLED_TABS,
  openMarketplace,
  readLastMarketplaceView,
  setMarketplaceSubtab,
  useViewStore,
  type MarketplaceInstalledTabLink,
  type MarketplaceTabLink,
} from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => cleanup())

const RAIL: MarketplaceTabLink[] = [
  'all',
  'mcp',
  'skills',
  'workflow',
  'templates',
  'plugins',
  'themes',
  'installed',
  'published',
]

// Links older versions and other pages still open: each must land in its new home.
const LEGACY: {
  tab: MarketplaceTabLink
  subtab?: MarketplaceInstalledTabLink
  item?: string
}[] = [
  { tab: 'cards' },
  { tab: 'updates' },
  { tab: 'builtin' },
  { tab: 'installed', subtab: 'overview' },
  { tab: 'installed', subtab: 'cards' },
  { tab: 'installed', subtab: 'mcp', item: 'builtin:kettu' },
  { tab: 'installed', subtab: 'commands' },
]

describe.each(['en', 'zh-CN'] as const)('Marketplace mounts every page (%s)', (locale) => {
  it('opens each rail entry, Installed tab and old link without a crash', async () => {
    applyLanguage(locale)
    seedStores()
    useSettingsStore.setState((s) => ({
      settings: { ...s.settings, onboarding: { ...s.settings.onboarding, done: true } },
    }))
    newSession()

    const guard = mountGuard()
    try {
      render(<Root />, guard.rootOptions)
      await settle()
      for (const tab of RAIL) {
        act(() => openMarketplace({ tab }))
        await settle()
        guard.expectNoCrash(`Marketplace › ${tab}`)
      }
      act(() => openMarketplace({ tab: 'installed' }))
      for (const subtab of MARKETPLACE_INSTALLED_TABS) {
        act(() => setMarketplaceSubtab(subtab))
        await settle()
        guard.expectNoCrash(`Marketplace › Installed › ${subtab}`)
      }
      for (const link of LEGACY) {
        act(() => openMarketplace(link))
        await settle()
        guard.expectNoCrash(`Marketplace › ${link.tab}${link.subtab ? ` › ${link.subtab}` : ''}`)
      }

      // Leaving Marketplace for another view and returning must preserve the exact Installed subtab.
      act(() => openMarketplace({ tab: 'installed', subtab: 'skills' }))
      await settle()
      act(() => newSession())
      await settle()
      act(() => openMarketplace())
      await settle()
      expect(useViewStore.getState().main).toMatchObject({
        kind: 'marketplace',
        tab: 'installed',
        subtab: 'skills',
      })

      // Clicking Marketplace while already on Marketplace must stay in place instead of resetting to Discover.
      act(() => openMarketplace())
      await settle()
      expect(useViewStore.getState().main).toMatchObject({
        kind: 'marketplace',
        tab: 'installed',
        subtab: 'skills',
      })

      // Persisted Marketplace views sanitize legacy cards routes into themes (Appearance).
      expect(readLastMarketplaceView({ kind: 'marketplace', tab: 'cards' })).toEqual({
        kind: 'marketplace',
        tab: 'themes',
      })
      expect(
        readLastMarketplaceView({ kind: 'marketplace', tab: 'installed', subtab: 'cards' }),
      ).toEqual({
        kind: 'marketplace',
        tab: 'installed',
        subtab: 'themes',
      })
    } finally {
      guard.restore()
    }
  })
})
