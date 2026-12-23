// A new version of an installed theme: the page reads its files again when they changed, whichever
// part of the page uses the theme, and leaves everything alone when they did not.

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { BUILTIN_THEME_ID, type InstalledTheme, type ThemesState } from '@shared/themes'
import { useThemeComponentsStore } from '@renderer/features/theme-components/active'
import ComponentPreview from '@renderer/features/theme-components/preview'
import { themePreviewRevision } from '@renderer/lib/theme-assets'
import { useSettingsStore } from '@renderer/stores/settings'
import { receiveThemes, useThemesStore } from '@renderer/stores/themes'

const readCss = vi.fn<(id: string) => Promise<string>>()
let html = ''

function pack(edits: number, release: number): InstalledTheme {
  const theme = { format: 2, name: 'Part Pack' } as InstalledTheme['theme']
  return {
    id: 'part-pack',
    theme,
    ignored: [],
    hasCss: true,
    components: ['composer.foot'],
    assets: ['assets/a.png'],
    marketplace: { listingId: 'abcdefghjk', version: `1.0.${release}` },
    github: {
      url: 'https://github.com/maker/part-pack',
      repo: 'maker/part-pack',
      commit: String(release).padStart(40, '0'),
    },
    ...(edits > 0 ? { edits } : {}),
  }
}

async function receive(chosen: string, edits: number, release: number): Promise<number> {
  const state: ThemesState = { installed: [pack(edits, release)], chosen, failed: null }
  await act(async () => receiveThemes(state))
  return useThemesStore.getState().revision
}

function setAppearance(patch: Partial<SettingsFile['appearance']>): void {
  const appearance = { ...DEFAULT_SETTINGS.appearance, ...patch }
  useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, appearance } })
}

const drawn = (): unknown =>
  JSON.stringify(useThemeComponentsStore.getState().active['composer.foot']?.template ?? null)

beforeEach(() => {
  html = '<b>one</b><img src="assets/a.png">'
  readCss.mockReset().mockResolvedValue('.surface { opacity: 0.9; }')
  Object.defineProperty(window.kettu, 'themes', {
    value: {
      readCss,
      readComponents: () => Promise.resolve([{ id: 'composer.foot', html, css: '' }]),
    },
    configurable: true,
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(async () => {
  cleanup()
  setAppearance({})
  await act(async () => receiveThemes({ installed: [], chosen: BUILTIN_THEME_ID, failed: null }))
  vi.restoreAllMocks()
})

it.each([
  ['the whole theme', 'part-pack', {}],
  ['one part of it', BUILTIN_THEME_ID, { themeComponents: { 'composer.foot': 'part-pack' } }],
] as const)('reads an update of %s, and nothing for the same files', async (_, chosen, look) => {
  setAppearance(look)
  const first = await receive(chosen, 0, 1)
  await waitFor(() => expect(drawn()).toContain('one'))
  const cssReads = readCss.mock.calls.length

  html = '<b>two</b><img src="assets/a.png">'
  expect(await receive(chosen, 0, 2)).toBe(first)
  expect(drawn()).toContain('one')
  expect(readCss).toHaveBeenCalledTimes(cssReads)

  expect(await receive(chosen, 1, 2)).toBe(first + 1)
  await waitFor(() => expect(drawn()).toContain('two'))
  expect(readCss).toHaveBeenCalledTimes(chosen === 'part-pack' ? cssReads + 1 : 0)

  // What arrives is checked as ever.
  html = '<b>three</b><script>x()</script>'
  await receive(chosen, 2, 2)
  await waitFor(() => expect(drawn()).toBe('null'))
})

it("reads a plugin's theme again when it is back on with other files", async () => {
  const id = 'p0123456789ab--part-pack'
  const plugin = { id: 'p0123456789ab', title: 'Part Kit' }
  const receivePlugin = async (edits: number | null): Promise<void> => {
    const item: InstalledTheme = { ...pack(edits ?? 0, 1), id, plugin }
    delete item.marketplace
    delete item.github
    const failed = { id, failure: { code: 'missing' } } as const
    const state: ThemesState =
      edits === null
        ? { installed: [], chosen: id, failed }
        : { installed: [item], chosen: id, failed: null }
    await act(async () => receiveThemes(state))
  }
  await receivePlugin(0)
  await waitFor(() => expect(drawn()).toContain('one'))
  const { container } = render(<ComponentPreview id="composer.foot" by={id} />)
  await waitFor(() => expect(container.textContent).toContain('one'))
  html = '<b>two</b>'
  await receivePlugin(1)
  await waitFor(() => expect(drawn()).toContain('two'))
  await waitFor(() => expect(container.textContent).toContain('two'))
  await receivePlugin(null)
  await waitFor(() => expect(drawn()).toBe('null'))
  html = '<b>three</b>'
  await receivePlugin(2)
  await waitFor(() => expect(drawn()).toContain('three'))
  await waitFor(() => expect(container.textContent).toContain('three'))
})

it('gives what a mix borrows a new address', async () => {
  setAppearance({ themeMix: { backgrounds: 'part-pack' } })
  const first = await receive(BUILTIN_THEME_ID, 0, 1)
  expect(await receive(BUILTIN_THEME_ID, 0, 2)).toBe(first)
  expect(await receive(BUILTIN_THEME_ID, 1, 2)).toBe(first + 1)
})

it("draws a part's preview and a theme's cover again", async () => {
  await receive(BUILTIN_THEME_ID, 0, 1)
  const { container } = render(<ComponentPreview id="composer.foot" by="part-pack" />)
  await waitFor(() => expect(container.textContent).toContain('one'))
  html = '<b>two</b>'
  await receive(BUILTIN_THEME_ID, 1, 1)
  await waitFor(() => expect(container.textContent).toContain('two'))

  expect(themePreviewRevision(pack(1, 1))).not.toBe(themePreviewRevision(pack(0, 1)))
  expect(themePreviewRevision(pack(1, 2))).toBe(themePreviewRevision(pack(1, 1)))
})
