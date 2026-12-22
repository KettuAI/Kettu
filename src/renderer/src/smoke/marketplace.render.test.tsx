import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, it } from 'vitest'
import { newSession } from '@renderer/app/actions'
import { Root } from '@renderer/app/root'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  MARKETPLACE_INSTALLED_TABS,
  openMarketplace,
  setMarketplaceSubtab,
  type MarketplaceInstalledTabLink,
  type MarketplaceTabLink,
} from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => cleanup())

const RAIL: MarketplaceTabLink[] = [
  'all',
  'plugins',
  'skills',
  'mcp',
  'workflow',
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
  { tab: 'updates' },
  { tab: 'builtin' },
  { tab: 'installed', subtab: 'overview' },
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
    } finally {
      guard.restore()
    }
  })
})
