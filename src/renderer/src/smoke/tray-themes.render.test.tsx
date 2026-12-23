// The menu bar panel with a theme that draws its parts: what a template can never do there, that a
// bad one leaves Kettu's own widget in its place, and that no other theme has anything read.

import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { ThemeComponentSource } from '@shared/theme-components/files'
import type { InstalledTheme, ThemesState } from '@shared/themes'
import type { TrayPanelApi, TrayWidgetItem } from '@shared/tray'
import { showLanguage } from '@renderer/features/tray/i18n'
import { useTrayStore, type TrayController } from '@renderer/features/tray/store'
import { followThemeParts, useThemeParts } from '@renderer/features/tray/theme-parts'
import { TrayRoot } from '@renderer/features/tray/tray-panel'

const open = vi.fn()
const toggle = vi.fn()
const readComponents = vi.fn<(id: string) => Promise<ThemeComponentSource[]>>()

const WIDGETS: TrayWidgetItem[] = [
  { kind: 'new-session', size: '4x1' },
  { kind: 'sound', size: '2x1' },
]

let edits = 0

function themes(components: InstalledTheme['components']): ThemesState {
  const theme = { format: 2, name: 'Demo' } as InstalledTheme['theme']
  const demo = { id: 'demo', theme, ignored: [], assets: ['assets/a.png'], components }
  return { installed: [{ ...demo, edits: ++edits }], chosen: 'demo', failed: null }
}

async function show(files: Partial<ThemeComponentSource>[], state?: ThemesState): Promise<Element> {
  readComponents.mockResolvedValue(
    files.map((file) => ({ id: 'tray.widget', html: '', css: '', ...file })),
  )
  const settings: SettingsFile = {
    ...DEFAULT_SETTINGS,
    general: { ...DEFAULT_SETTINGS.general, language: 'en' },
    appearance: { ...DEFAULT_SETTINGS.appearance, trayWidgets: WIDGETS },
  }
  await showLanguage('en')
  await act(async () => {
    useTrayStore.setState({ settings, themes: state ?? themes(['tray.widget']), language: 'en' })
    followThemeParts(useTrayStore.getState())
  })
  const api = { tray: { open, resize: () => {} } } as unknown as TrayPanelApi
  const controller = { toggle, syncClock: () => {} } as unknown as TrayController
  const { container } = render(<TrayRoot api={api} controller={controller} />)
  if (!state) await waitFor(() => expect(useThemeParts.getState().views).not.toBeNull())
  await act(async () => {})
  return container
}

/** Leaves the theme too, so the next panel waits for its own. */
function leave(): void {
  cleanup()
  followThemeParts({ ...useTrayStore.getState(), themes: themes([]) })
}

const part = (panel: Element, kind: string): Element =>
  panel.querySelector(`[data-widget-kind="${kind}"]`)!
const style = (): string =>
  document.querySelector('[data-kettu-theme-style="components"]')?.textContent ?? ''

beforeEach(() => {
  Object.defineProperty(window.kettu, 'themes', {
    value: { readComponents },
    configurable: true,
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  leave()
  vi.restoreAllMocks()
  open.mockReset()
  toggle.mockReset()
  readComponents.mockReset()
})

it('takes no element a template may not hold, and keeps its own widget then', async () => {
  for (const html of [
    '<script>alert(1)</script>',
    '<iframe src="https://example.com"></iframe>',
    '<a href="https://example.com">x</a>',
    '<b onclick="x()">x</b>',
    '<b>',
  ]) {
    const panel = await show([{ html: `<p>theme</p>${html}` }])
    expect(panel.querySelector('[data-kc], script, iframe, a, [onclick]'), html).toBeNull()
    expect(part(panel, 'new-session').textContent).toContain('New session')
    expect(readComponents).toHaveBeenLastCalledWith('demo')
    leave()
  }
})

it('keeps a style sheet to the part, and out of the rest of the panel', async () => {
  const panel = await show([
    { html: '<b class="tray-footer">{title}</b>', css: '.tray-footer { color: red }' },
  ])
  expect(part(panel, 'sound').querySelector('[data-kc="tray.widget"]')?.textContent).toBe('Sound')
  expect(style()).toMatch(
    /@scope \(\[data-kc="tray\.widget"\]\[data-kc-by="demo"\]\) to \(\[data-kc-part\]\) \{\s*\.tray-footer/,
  )
})

it('runs only what the widget offers', async () => {
  // An action it does not have refuses the template; one that data names does nothing.
  const refused = await show([{ html: '<button k-action="quit">x</button>' }])
  expect(refused.querySelector('[data-kc]')).toBeNull()
  leave()
  const panel = await show([
    {
      html:
        '<button k-action="open">a</button><button k-action="settings">b</button>' +
        `<button k-action="{'quit'}">c</button><u k-action="{'constructor'}">d</u>`,
    },
  ])
  const sound = part(panel, 'sound')
  const press = (at: number): void => act(() => sound.querySelectorAll('button')[at]!.click())
  press(0)
  expect(toggle.mock.calls).toEqual([
    ['sound', DEFAULT_SETTINGS.notifications.sound ? 'off' : 'on'],
  ])
  press(1)
  expect(open.mock.calls).toEqual([[{ kind: 'setting', row: 'sound' }]])
  press(2)
  expect(sound.querySelectorAll('[data-kc-action]')).toHaveLength(2)
  expect(open).toHaveBeenCalledOnce()
  // Its place is the grid's while the widgets are arranged.
  act(() => panel.querySelector<HTMLElement>('.tray-footer-group > button')!.click())
  expect(sound.querySelector('.tray-themed')?.hasAttribute('inert')).toBe(true)
  expect(sound.querySelector(':scope > [data-edit-control]')).not.toBeNull()
})

it("loads nothing from an address outside the theme's package", async () => {
  const outside = await show([{ html: '<img src="https://example.com/a.png">' }])
  expect(outside.querySelector('img, [data-kc]')).toBeNull()
  leave()
  const panel = await show([
    {
      html: '<img src="assets/a.png"><i style="color: red; background: url(https://example.com/a.png)">x</i>',
      css: '.a { background: url("assets/a.png") }',
    },
  ])
  const sound = part(panel, 'sound')
  expect(sound.querySelector('img')?.getAttribute('src')).toMatch(/^kettu-theme:\/\/demo\/assets\//)
  expect(sound.querySelector('i')?.getAttribute('style')).toBe('color: red;')
  expect(style()).toContain('kettu-theme://demo/assets/a.png')
  expect(style()).not.toContain('example.com')
})

it('shows its own widget where drawing a template fails, and reads nothing without one', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const panel = await show([{ html: '<k-each of="pages.x.y" as="a"><b/></k-each>{title}' }])
  expect(part(panel, 'sound').textContent).toContain('Sound')
  leave()
  readComponents.mockClear()
  const plain = await show([], themes(['composer.foot']))
  expect(useThemeParts.getState()).toEqual({ views: null, held: false })
  expect(readComponents).not.toHaveBeenCalled()
  expect(plain.querySelector('[data-kc], .tray-themed')).toBeNull()
  expect(part(plain, 'sound').textContent).toContain('Sound')
})

it('reads the theme again once its files changed, and checks what it reads', async () => {
  const update = async (html: string, more: Partial<InstalledTheme>): Promise<void> => {
    readComponents.mockResolvedValue([{ id: 'tray.widget', html, css: '' }])
    const { themes: now } = useTrayStore.getState()
    const next = { ...now!, installed: [{ ...now!.installed[0]!, ...more }] }
    await act(async () => {
      useTrayStore.setState({ themes: next })
      followThemeParts(useTrayStore.getState())
    })
  }
  const panel = await show([{ html: '<b>one</b>' }])
  const sound = part(panel, 'sound')
  const reads = readComponents.mock.calls.length
  await update('<b>two</b>', { marketplace: { listingId: 'abcdefghjk', version: '1.0.1' } })
  expect(sound.textContent).toBe('one')
  expect(readComponents).toHaveBeenCalledTimes(reads)
  await update('<b>two</b>', { edits: ++edits })
  await waitFor(() => expect(sound.textContent).toBe('two'))
  await update('<b>three</b><script>x()</script>', { edits: ++edits })
  await waitFor(() => expect(sound.querySelector('[data-kc]')).toBeNull())
  expect(sound.textContent).toContain('Sound')
})

it("follows a plugin's theme that goes off and comes back with other files", async () => {
  const panel = await show([{ html: '<b>one</b>' }])
  const sound = part(panel, 'sound')
  const on = useTrayStore.getState().themes!
  const follow = async (next: ThemesState): Promise<void> => {
    await act(async () => {
      useTrayStore.setState({ themes: next })
      followThemeParts(useTrayStore.getState())
    })
  }
  await follow({
    ...on,
    installed: [],
    failed: { id: 'demo', failure: { code: 'missing' } },
  })
  await waitFor(() => expect(sound.querySelector('[data-kc]')).toBeNull())
  readComponents.mockResolvedValue([{ id: 'tray.widget', html: '<b>two</b>', css: '' }])
  await follow({ ...on, installed: [{ ...on.installed[0]!, edits: ++edits }] })
  await waitFor(() => expect(sound.textContent).toBe('two'))
})
