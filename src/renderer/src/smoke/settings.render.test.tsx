import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { applyLanguage } from '@renderer/lib/i18n'
import { SettingsContent } from '@renderer/features/settings/settings-page'
import { useClientParts, useSettingsSections } from '@renderer/features/settings/pages'
import { receiveSshVault } from '@renderer/stores/ssh-vault'
import { openSettings, type SettingsPart } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

afterEach(() => cleanup())

/** The ids of every Settings section, as the section list shows them. */
function SectionIds({ onIds }: { onIds: (ids: SettingsPart[]) => void }) {
  const groups = useSettingsSections(useClientParts())
  onIds(groups.flat().map((section) => section.id))
  return null
}

describe.each(['en', 'zh-CN'] as const)('Settings mounts every section (%s)', (locale) => {
  it('opens each section without a crash', async () => {
    applyLanguage(locale)
    seedStores()

    let ids: SettingsPart[] = []
    const probe = render(<SectionIds onIds={(found) => (ids = found)} />)
    probe.unmount()
    expect(ids.length).toBeGreaterThan(10)

    // Opened as the section list opens one, starting from the first so no earlier run's choice
    // carries over.
    openSettings(ids[0])

    const guard = mountGuard()
    try {
      render(<SettingsContent />, guard.rootOptions)
      for (const id of ids) {
        act(() => openSettings(id))
        await settle()
        guard.expectNoCrash(`Settings › ${id}`)
      }
    } finally {
      guard.restore()
    }
  })
})

describe.each(['en', 'zh-CN'] as const)('SSH servers opens its Add dialog (%s)', (locale) => {
  it('opens Add server without a crash', async () => {
    applyLanguage(locale)
    seedStores()
    receiveSshVault(null, { enabled: true, servers: [], credentials: [], plainTextSecrets: false })
    openSettings('ssh-servers')

    const guard = mountGuard()
    try {
      const view = render(<SettingsContent />, guard.rootOptions)
      await settle()
      const trigger = view.baseElement.querySelector('[data-ssh-add-trigger]')
      expect(trigger).not.toBeNull()
      act(() => {
        fireEvent.click(trigger!)
      })
      await settle()
      expect(view.baseElement.querySelector('[data-ssh-add-dialog]')).not.toBeNull()
      guard.expectNoCrash('Settings › SSH servers › Add server')
    } finally {
      guard.restore()
    }
  })
})
