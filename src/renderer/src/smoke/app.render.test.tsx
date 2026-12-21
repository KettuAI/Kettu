import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, it } from 'vitest'
import { SIDEBAR_PAGES } from '@shared/settings'
import { SIDEBAR_STYLES } from '@shared/sidebar-style'
import { newSession } from '@renderer/app/actions'
import { Root } from '@renderer/app/root'
import { OPEN_PAGE } from '@renderer/features/sidebar/sidebar-pages'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => cleanup())

const RUNS = (['en', 'zh-CN'] as const).flatMap((locale) =>
  SIDEBAR_STYLES.map((style) => [locale, style] as const),
)

describe.each(RUNS)('App shell mounts every page (%s, %s sidebar)', (locale, style) => {
  it('opens New session and each page without a crash', async () => {
    applyLanguage(locale)
    seedStores()
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        onboarding: { ...s.settings.onboarding, done: true },
        appearance: { ...s.settings.appearance, sidebarStyle: style },
      },
    }))
    newSession()

    const guard = mountGuard()
    try {
      render(<Root />, guard.rootOptions)
      await settle()
      guard.expectNoCrash('App › New session')
      for (const page of SIDEBAR_PAGES) {
        act(() => OPEN_PAGE[page]())
        await settle()
        guard.expectNoCrash(`App › ${page}`)
      }
    } finally {
      guard.restore()
    }
  })
})
