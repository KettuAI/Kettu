import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, it } from 'vitest'
import Onboarding from '@renderer/features/onboarding/onboarding'
import { MigrationWizardHost } from '@renderer/features/migration/migration-wizard'
import { SettingsContent } from '@renderer/features/settings/settings-page'
import { applyLanguage } from '@renderer/lib/i18n'
import {
  closeMigrationWizard,
  openMigrationWizard,
  useMigrationStore,
} from '@renderer/stores/migration'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettings } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => {
  closeMigrationWizard()
  cleanup()
})

describe.each(['en', 'zh-CN'] as const)('External migration UI mounts (%s)', (locale) => {
  it('mounts Settings › Import & Migration, the Migration Wizard, and Onboarding strip without crashing', async () => {
    applyLanguage(locale)
    seedStores()
    useMigrationStore.setState({
      byHost: {
        local: {
          loaded: true,
          loading: false,
          sources: [
            {
              source: 'orca',
              label: 'Orca',
              detected: true,
              inspectedPaths: ['/Users/me/.orca/bots'],
              foundPaths: ['/Users/me/.orca/bots'],
            },
            {
              source: 't3',
              label: 'T3 Code',
              detected: true,
              inspectedPaths: ['/Users/me/.t3/userdata'],
              foundPaths: ['/Users/me/.t3/userdata'],
            },
            {
              source: 'paseo',
              label: 'Paseo',
              detected: false,
              inspectedPaths: ['/Users/me/.paseo/projects'],
              foundPaths: [],
            },
          ],
          cache: {
            cached: true,
            version: '0.1.0',
            sizeBytes: 31_120,
            sha256: 'a'.repeat(64),
            verified: true,
            updatedAt: '2026-12-21T00:00:00.000Z',
          },
          error: null,
        },
      },
      onboardingDismissed: false,
      wizard: null,
    })

    const guard = mountGuard()
    try {
      // 1. Settings › Import & Migration
      openSettings('migration')
      const settingsView = render(<SettingsContent />, guard.rootOptions)
      await settle()
      guard.expectNoCrash('Settings › migration')
      settingsView.unmount()

      // 2. Migration Wizard Dialog (Stage 1 scanning state)
      act(() => openMigrationWizard(null, { kind: 'source', source: 'orca' }))
      const wizardView = render(<MigrationWizardHost />, guard.rootOptions)
      await settle()
      guard.expectNoCrash('MigrationWizardHost')
      wizardView.unmount()
      closeMigrationWizard()

      // 3. First-run Onboarding Welcome screen with detected workbenches banner
      useSettingsStore.setState((s) => ({
        settings: {
          ...s.settings,
          onboarding: { ...s.settings.onboarding, done: false, step: 'welcome' },
        },
      }))
      const onboardingView = render(<Onboarding />, guard.rootOptions)
      await settle()
      guard.expectNoCrash('Onboarding › welcome (migration strip)')
      onboardingView.unmount()
    } finally {
      guard.restore()
    }
  })
})
