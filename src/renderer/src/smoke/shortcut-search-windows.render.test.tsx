import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'

const FIND = 'Find in the session'

// The system is read as the modules load.
Object.assign(window.kettu, { platform: 'win32' })
const { applyLanguage } = await import('@renderer/lib/i18n')
const { ShortcutsDialog } = await import('@renderer/features/shell/shortcuts-dialog')
const { ShortcutsCheatSheet } = await import('@renderer/features/settings/shortcuts-rows')
const { seedStores } = await import('./fixtures')
const { useViewStore } = await import('@renderer/stores/view')

beforeEach(() => {
  applyLanguage('en')
  seedStores()
})
afterEach(() => {
  cleanup()
  useViewStore.setState({ shortcutsOpen: false })
})

it.each(['Ctrl+F', 'Ctrl F'])('the shortcuts dialog and Settings both find %s', (query) => {
  const sheet = render(
    <ShortcutsCheatSheet
      filter={query}
      recordingId={null}
      persistedConflicts={{}}
      onRecordingChange={() => {}}
    />,
  )
  expect(sheet.container.querySelectorAll('.k-sc-row').length).toBeGreaterThan(0)
  expect(sheet.container.textContent).toContain('Find in')
  cleanup()

  useViewStore.setState({ shortcutsOpen: true })
  render(<ShortcutsDialog />)
  const field = document.querySelector<HTMLInputElement>('input[type="search"]')!
  fireEvent.change(field, { target: { value: query } })
  expect(document.body.textContent).toContain(FIND)
})
