import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'

// Platform flags are read when modules load.
Object.assign(window.kettu, { platform: 'win32' })
const { applyLanguage } = await import('@renderer/lib/i18n')
const { CommandLineAccess } = await import('@renderer/features/marketplace/command-line')
const { useSettingsStore } = await import('@renderer/stores/settings')
const { useProjectsStore } = await import('@renderer/stores/projects')
const { seedStores } = await import('./fixtures')

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  useSettingsStore.setState({
    settings: {
      ...DEFAULT_SETTINGS,
      cli: { agents: { enabled: true } },
    },
  })
})

afterEach(() => {
  cleanup()
})

it('shows PowerShell and Command Prompt copy buttons when all arguments are representable', () => {
  useProjectsStore.setState({
    projects: [{ path: 'C:\\work\\my app', name: 'my app', missing: false } as never],
  })
  render(
    <CommandLineAccess
      cli={{ command: 'C:\\Program Files\\Kettu\\kettu.exe', args: ['agents'] }}
    />,
  )
  expect(screen.getByRole('button', { name: 'Copy for PowerShell' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Copy for Command Prompt' })).toBeTruthy()
})

it('omits Command Prompt copy and explains why when an argument has quotes or control characters', () => {
  useProjectsStore.setState({
    projects: [{ path: 'C:\\work\\a"b', name: 'project', missing: false } as never],
  })
  render(<CommandLineAccess cli={{ command: 'C:\\Kettu\\kettu.exe', args: ['agents'] }} />)

  expect(screen.getByRole('button', { name: 'Copy for PowerShell' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Copy for Command Prompt' })).toBeNull()
  expect(document.body.textContent).toContain('Command Prompt is unavailable')

  fireEvent.click(screen.getByRole('button', { name: 'More commands' }))
  const dialog = screen.getByRole('dialog')
  expect(dialog.textContent).toContain('Command Prompt is unavailable')
  // Only the two unaffected examples (list, help) should offer a Command Prompt copy button.
  expect(screen.getAllByRole('button', { name: 'Copy for Command Prompt' })).toHaveLength(2)
})
