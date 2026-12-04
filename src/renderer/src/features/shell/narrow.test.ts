import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const RENDERER_SRC = path.resolve(import.meta.dirname, '../..')

const originalWindow = globalThis.window
const originalLocalStorage = globalThis.localStorage

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
  }
}

function matchMaxWidth(query: string, viewportWidth: number): boolean {
  const match = query.match(/max-width:\s*(\d+)px/)
  if (!match) return false
  return viewportWidth <= Number(match[1])
}

async function setupViewport(options: { client: 'desktop' | 'web'; width: number }) {
  vi.resetModules()
  Object.defineProperty(globalThis, 'localStorage', { value: memoryStorage(), configurable: true })
  Object.defineProperty(globalThis, 'window', {
    value: {
      kettu: {
        platform: 'darwin',
        client: options.client,
        systemLocale: 'en',
        browser: { selectTab: vi.fn() },
      },
      matchMedia: (query: string) => ({
        matches: matchMaxWidth(query, options.width),
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    },
    configurable: true,
  })

  const narrow = await import('./narrow')
  const view = await import('@renderer/stores/view')
  return { narrow, view }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  Object.defineProperty(globalThis, 'window', {
    value: originalWindow,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  })
})

describe('narrow window breakpoint and phone client scoping (#3357)', () => {
  it('switches the sidebar into drawer mode below 760px and keeps it persistent at 760px+', async () => {
    const at640 = await setupViewport({ client: 'desktop', width: 640 })
    expect(at640.narrow.NARROW_WINDOW_BREAKPOINT).toBe(760)
    expect(at640.narrow.NARROW_WINDOW_MAX_WIDTH).toBe(759)
    expect(at640.narrow.NARROW_WINDOW).toBe('(max-width: 759px)')
    expect(at640.narrow.isNarrowWindow()).toBe(true)

    const at759 = await setupViewport({ client: 'desktop', width: 759 })
    expect(at759.narrow.isNarrowWindow()).toBe(true)

    const at760 = await setupViewport({ client: 'desktop', width: 760 })
    expect(at760.narrow.isNarrowWindow()).toBe(false)
  })

  it('scopes phone-only layout detection to the web client so 640-719px desktop stays desktop', async () => {
    const desktop640 = await setupViewport({ client: 'desktop', width: 640 })
    expect(desktop640.narrow.isNarrowWindow()).toBe(true)
    expect(desktop640.narrow.isPhoneWindow()).toBe(false)

    const desktop719 = await setupViewport({ client: 'desktop', width: 719 })
    expect(desktop719.narrow.isNarrowWindow()).toBe(true)
    expect(desktop719.narrow.isPhoneWindow()).toBe(false)

    const web719 = await setupViewport({ client: 'web', width: 719 })
    expect(web719.narrow.isNarrowWindow()).toBe(true)
    expect(web719.narrow.isPhoneWindow()).toBe(true)

    const web720 = await setupViewport({ client: 'web', width: 720 })
    expect(web720.narrow.isNarrowWindow()).toBe(true)
    expect(web720.narrow.isPhoneWindow()).toBe(false)
  })

  it('routes toggleSidebar to sidebarDrawer below 760px and sidebarCollapsed at 760px+', async () => {
    const narrowEnv = await setupViewport({ client: 'desktop', width: 640 })
    expect(narrowEnv.view.useViewStore.getState().sidebarDrawer).toBe(false)
    expect(narrowEnv.view.useViewStore.getState().sidebarCollapsed).toBe(false)

    narrowEnv.view.toggleSidebar()
    expect(narrowEnv.view.useViewStore.getState().sidebarDrawer).toBe(true)
    expect(narrowEnv.view.useViewStore.getState().sidebarCollapsed).toBe(false)

    narrowEnv.view.toggleSidebar()
    expect(narrowEnv.view.useViewStore.getState().sidebarDrawer).toBe(false)
    expect(narrowEnv.view.useViewStore.getState().sidebarCollapsed).toBe(false)

    const wideEnv = await setupViewport({ client: 'desktop', width: 760 })
    wideEnv.view.toggleSidebar()
    expect(wideEnv.view.useViewStore.getState().sidebarCollapsed).toBe(true)
    expect(wideEnv.view.useViewStore.getState().sidebarDrawer).toBe(false)
  })

  it('keeps desktop Settings in two-pane mode at 640px while web phone uses list drill-down', async () => {
    const desktop640 = await setupViewport({ client: 'desktop', width: 640 })
    desktop640.view.openSettings('appearance')
    desktop640.view.openSettings()
    expect(desktop640.view.useViewStore.getState().settings).toMatchObject({
      open: true,
      section: 'appearance',
    })
    desktop640.view.settingsBack()
    expect(desktop640.view.useViewStore.getState().settings.open).toBe(false)

    const web640 = await setupViewport({ client: 'web', width: 640 })
    web640.view.openSettings('appearance')
    web640.view.settingsBack()
    expect(web640.view.useViewStore.getState().settings).toMatchObject({
      open: true,
      section: null,
    })
  })

  it('keeps shell CSS, AppShell, and desktop frame breakpoints aligned at 759px (< 760px)', () => {
    const appShell = readFileSync(
      path.join(RENDERER_SRC, 'components/affect/app-shell.tsx'),
      'utf8',
    )
    const affectCss = readFileSync(path.join(RENDERER_SRC, 'styles/affect.css'), 'utf8')
    // The window's stylesheet with the theme it imports, which holds the phone variant.
    const globalsCss =
      readFileSync(path.join(RENDERER_SRC, 'styles/globals.css'), 'utf8') +
      readFileSync(path.join(RENDERER_SRC, 'styles/theme.css'), 'utf8')
    const appTsx = readFileSync(path.join(RENDERER_SRC, 'app/app.tsx'), 'utf8')

    expect(appShell).toContain('const NARROW = 759;')
    expect(appShell).toContain('@container ui-as (max-width: 759px)')
    expect(appShell).not.toContain('@container ui-as (max-width: 900px)')

    expect(affectCss).toContain('@container ui-as (max-width: 759px)')
    expect(affectCss).toContain(
      '.kettu-frame.kettu-band.ui-as-app > :is(.ui-as-side, .ui-as-scrim)',
    )
    expect(affectCss).toContain(":root[data-client='desktop'] .kettu-settings.ui-as")
    expect(affectCss).toContain('.kettu-composer .kettu-model-picker .ui-mdpc__trigger')

    expect(globalsCss).toMatch(/@custom-variant phone\s*\{[\s\S]*?:root\[data-client='web'\]/)
    expect(appTsx).toContain('const NARROW_FRAME = NARROW_WINDOW_MAX_WIDTH')
  })
})
