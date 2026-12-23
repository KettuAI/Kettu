import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MIGRATION_SOURCE_IDS } from '@shared/migration-contract'
import Onboarding from '@renderer/features/onboarding/onboarding'
import { ImportBotDialog } from '@renderer/features/migration/import-bot-dialog'
import { MigrationWizardHost } from '@renderer/features/migration/migration-wizard'
import { SettingsContent } from '@renderer/features/settings/settings-page'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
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

describe.each([
  ['en', true],
  ['en', false],
  ['zh-CN', true],
  ['zh-CN', false],
] as const)('External migration UI mounts (%s, can migrate: %s)', (locale, canMigrate) => {
  it('mounts every place that offers a migration, which only a host that can migrate gets', async () => {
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
          canMigrate,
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
      const offers = (row: string): number =>
        settingsView.container.querySelectorAll(`[data-setting-row="${row}"] .ui-sg-control button`)
          .length
      for (const source of MIGRATION_SOURCE_IDS) {
        expect(offers(`migration-${source}`)).toBe(canMigrate ? 1 : 0)
      }
      expect(offers('migration-offline')).toBe(1)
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
      const start = onboardingView.queryByTestId('onboarding-migration-start')
      expect(start !== null).toBe(canMigrate)
      expect(onboardingView.queryByTestId('onboarding-import-options') !== null).toBe(!canMigrate)
      onboardingView.unmount()

      // 4. Import Bot, which scans Orca by itself where it can
      const botView = render(
        <ImportBotDialog open hostId={null} onClose={() => {}} />,
        guard.rootOptions,
      )
      await settle()
      guard.expectNoCrash('ImportBotDialog (Orca detected)')
      const texts = botView.baseElement.textContent ?? ''
      expect(texts.includes(i18n.t('bots:importDialog.scanningDetected'))).toBe(canMigrate)
      expect(texts.includes(i18n.t('bots:importDialog.orcaUnavailable'))).toBe(!canMigrate)
      botView.unmount()
    } finally {
      guard.restore()
    }
  })
})
