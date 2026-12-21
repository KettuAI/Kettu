import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, it } from 'vitest'
import { ONBOARDING_STEPS } from '@shared/settings'
import Onboarding from '@renderer/features/onboarding/onboarding'
import { applyLanguage } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => cleanup())

describe.each(['en', 'zh-CN'] as const)('Onboarding mounts every step (%s)', (locale) => {
  it.each(ONBOARDING_STEPS)('mounts the %s step without a crash', async (step) => {
    applyLanguage(locale)
    seedStores()
    // An onboarding resumed at a step, with the choice that leads there.
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        onboarding: { ...s.settings.onboarding, done: false, step },
        cloud: { ...s.settings.cloud, enabled: step === 'sign-in' },
      },
    }))

    const guard = mountGuard()
    try {
      render(<Onboarding />, guard.rootOptions)
      await settle()
      guard.expectNoCrash(`Onboarding › ${step}`)
    } finally {
      guard.restore()
    }
  })
})
