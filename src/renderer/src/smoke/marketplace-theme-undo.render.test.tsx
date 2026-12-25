import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  BUILTIN_THEME_ID,
  type ThemeInstallResult,
  type ThemeMarketplaceInstallResult,
} from '@shared/themes'
import { Toaster } from '@renderer/components/ui/toast'
import { uninstallMarketplaceTheme } from '@renderer/features/marketplace/theme-hooks'
import { ThemeReplaceHost } from '@renderer/features/settings/theme-replace-dialog'
import { closeThemeReplace } from '@renderer/features/settings/theme-replace-store'
import { applyLanguage } from '@renderer/lib/i18n'
import { receiveThemes } from '@renderer/stores/themes'

const remove = vi.fn<(_id: string) => Promise<void>>()
const installMarketplace =
  vi.fn<
    (_listingId: string, _options?: { use?: boolean }) => Promise<ThemeMarketplaceInstallResult>
  >()
const replace = vi.fn<(_token: string) => Promise<ThemeInstallResult>>()
const getThemes = vi.fn(async () => ({
  installed: [],
  chosen: BUILTIN_THEME_ID,
  failed: null,
}))

beforeEach(async () => {
  applyLanguage('en')
  remove.mockReset().mockResolvedValue(undefined)
  installMarketplace.mockReset()
  replace.mockReset()
  getThemes.mockClear()
  closeThemeReplace()
  Object.defineProperty(window.kettu, 'themes', {
    value: {
      remove,
      installMarketplace,
      replace,
      get: getThemes,
    },
    configurable: true,
  })
  await act(async () => {
    receiveThemes({ installed: [], chosen: 'ocean', failed: null })
  })
})

afterEach(async () => {
  closeThemeReplace()
  cleanup()
  await act(async () => {
    receiveThemes({ installed: [], chosen: BUILTIN_THEME_ID, failed: null })
  })
  vi.restoreAllMocks()
})

it('asks before replacing an existing theme when undoing a removal hits a name conflict', async () => {
  installMarketplace.mockResolvedValue({
    status: 'conflict',
    token: 'replace-tok-1',
    name: 'Ocean',
    installedName: 'Ocean',
  })
  replace.mockResolvedValue({
    status: 'installed',
    id: 'ocean',
    ignored: [],
  })

  render(
    <>
      <Toaster />
      <ThemeReplaceHost />
    </>,
  )

  await act(async () => {
    await uninstallMarketplaceTheme({
      id: 'ocean',
      name: 'Ocean',
      listingId: 'ocean12345',
      formatReason: (error) => error.code,
    })
  })

  const undo = await screen.findByRole('button', { name: 'Undo' })
  fireEvent.click(undo)

  await waitFor(() => expect(installMarketplace).toHaveBeenCalledWith('ocean12345', { use: true }))

  const dialog = await screen.findByRole('alertdialog')
  expect(dialog.textContent).toContain('Ocean')
  expect(replace).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Replace' }))
  await waitFor(() => expect(replace).toHaveBeenCalledWith('replace-tok-1'))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
})

it('keeps the existing theme untouched when canceling the conflict replace dialog', async () => {
  await act(async () => {
    receiveThemes({ installed: [], chosen: BUILTIN_THEME_ID, failed: null })
  })
  installMarketplace.mockResolvedValue({
    status: 'conflict',
    token: 'replace-tok-2',
    name: 'Ocean',
    installedName: 'Ocean',
  })

  render(
    <>
      <Toaster />
      <ThemeReplaceHost />
    </>,
  )

  await act(async () => {
    await uninstallMarketplaceTheme({
      id: 'ocean',
      name: 'Ocean',
      listingId: 'ocean12345',
      formatReason: (error) => error.code,
    })
  })

  const undo = await screen.findByRole('button', { name: 'Undo' })
  fireEvent.click(undo)

  await waitFor(() => expect(installMarketplace).toHaveBeenCalledWith('ocean12345', { use: false }))
  await screen.findByRole('alertdialog')

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(replace).not.toHaveBeenCalled()
})

it('shows an error toast when confirming replacement after an undo conflict fails', async () => {
  installMarketplace.mockResolvedValue({
    status: 'conflict',
    token: 'replace-tok-3',
    name: 'Ocean',
    installedName: 'Ocean',
  })
  replace.mockResolvedValue({
    status: 'failed',
    file: 'ocean',
    error: { code: 'unreadable' },
  })

  render(
    <>
      <Toaster />
      <ThemeReplaceHost />
    </>,
  )

  await act(async () => {
    await uninstallMarketplaceTheme({
      id: 'ocean',
      name: 'Ocean',
      listingId: 'ocean12345',
      formatReason: (error) => error.code,
    })
  })

  const undo = await screen.findByRole('button', { name: 'Undo' })
  fireEvent.click(undo)

  await screen.findByRole('alertdialog')
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }))

  await waitFor(() => expect(replace).toHaveBeenCalledWith('replace-tok-3'))
  await waitFor(() => expect(document.body.textContent).toContain('unreadable'))
})
