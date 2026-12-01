import { createElement, type ReactNode } from 'react'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import type { PluginLinkCard } from '@shared/plugin-refs'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { CATALOG } from '@shared/settings-catalog'

const hostAtMock = vi.fn()
const i18nState = vi.hoisted(
  (): { instance: ReturnType<typeof i18next.createInstance> | null } => ({
    instance: null,
  }),
)

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)
vi.mock('@hugeicons/react', () => ({ HugeiconsIcon: () => null }))

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  const make = <T>(initializer: StateCreator<T, [], []>) => {
    const api = actual.createStore(initializer)
    const read = <U = T>(selector?: (state: T) => U): U =>
      selector ? selector(api.getState()) : (api.getState() as unknown as U)
    return Object.assign(read, api)
  }
  const create = <T>(initializer?: StateCreator<T, [], []>) =>
    initializer ? make(initializer) : (fn: StateCreator<T, [], []>) => make(fn)
  return { ...actual, create }
})

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  formatShortcut: (shortcut: string) => shortcut,
  isMod: () => false,
}))

vi.mock('@renderer/lib/i18n', () => ({
  get i18n() {
    return i18nState.instance
  },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.url ? `${key}:${String(params.url)}` : key,
  }),
}))

vi.mock('@renderer/lib/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/lib/host')>()
  return {
    ...actual,
    hostAt: (...args: unknown[]) => hostAtMock(...args),
    sessionHost: () => null,
  }
})

vi.mock('@renderer/components/ui/hover-card', () => ({
  HoverCard: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-preview-kind': 'hover-card' }, children),
  HoverCardTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    createElement('span', { 'data-hover-trigger': 'true' }, render, children),
  HoverCardContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-preview-content': 'hover-card' }, children),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-preview-kind': 'tooltip' }, children),
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    createElement('span', { 'data-tooltip-trigger': 'true' }, render, children),
  TooltipContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-preview-content': 'tooltip' }, children),
}))

vi.mock('@renderer/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ContextMenuTrigger: ({ render }: { render?: ReactNode }) => createElement('span', null, render),
  ContextMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-context-menu': 'true' }, children),
  ContextMenuItem: ({ children }: { children?: ReactNode }) =>
    createElement('button', null, children),
  ContextMenuSeparator: () => null,
  ContextMenuShortcut: ({ children }: { children?: ReactNode }) =>
    createElement('span', null, children),
}))

vi.mock('@renderer/stores/site-icons', () => ({
  iconFor: () => undefined,
  loadSiteIcons: () => {},
  requestSiteIcon: () => {},
  useDefaultBrowser: () => ({ name: 'Safari', icon: null }),
  useSiteIcon: () => undefined,
  useSiteIconsStore: { getState: () => ({ sites: {}, linked: {}, browser: null }) },
}))

vi.mock('../open-link', () => ({
  openLinkIn: () => {},
  rememberDestination: () => {},
  useLinkSessionId: () => 's1',
  sessionLinkProps: (url: string) => ({ href: url }),
}))

vi.mock('@renderer/hooks/use-no-hover', () => ({
  useNoHover: () => false,
}))

vi.mock('./use-plugin-link', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./use-plugin-link')>()
  const { useWebPreviewCard } = await import('@renderer/stores/web-previews')
  return {
    ...actual,
    usePluginLink: () => ({ link: null, failure: null, matched: false }),
    // SSR does not execute useEffect/IntersectionObserver; model a link already scrolled into view.
    useWebPreview: (url: string, _anchor: unknown, enabled: boolean) =>
      useWebPreviewCard(null, url, enabled),
  }
})

import { matches, type RowDef } from '@renderer/features/settings/model'
import { webClusters } from '@renderer/features/settings/web-sections'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { useWebPreviewsStore } from '@renderer/stores/web-previews'
import { WebLink } from './web-link'

const testI18n = i18next.createInstance()
i18nState.instance = testI18n

beforeAll(async () => {
  await testI18n.init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'settings',
    ns: ['settings'],
    resources: { en: { settings: enSettings }, 'zh-CN': { settings: zhSettings } },
    interpolation: { escapeValue: false },
  })
})

const URL_UNDER_TEST = 'https://example.com/docs/guide?ref=reply'
const CACHED_CARD: PluginLinkCard = {
  template: 'summary',
  label: 'example.com',
  title: 'Example Guide Title',
  body: 'Detailed Open Graph summary for the page.',
  icon: 'globe',
  footer: { text: 'Example Docs' },
}

describe('WebLink rendering with automatic web link previews setting (#3283)', () => {
  beforeEach(() => {
    hostAtMock.mockReset()
    useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true })
    useWebPreviewsStore.setState({
      cards: {
        [`\n${URL_UNDER_TEST}`]: { status: 'ready', card: CACHED_CARD },
      },
    })
  })

  afterEach(() => {
    useWebPreviewsStore.setState({ cards: {} })
  })

  it('renders plain link without preview card when webLinkPreviews is false, and restores preview card when true', () => {
    // Enabled by default: renders preview card and page title for bare link.
    const enabledHtml = renderToStaticMarkup(
      createElement(WebLink, { url: URL_UNDER_TEST, confirm: () => null }, URL_UNDER_TEST),
    )
    expect(enabledHtml).toContain('data-preview-kind="hover-card"')
    expect(enabledHtml).toContain('Example Guide Title')
    expect(enabledHtml).toContain('Detailed Open Graph summary for the page.')

    // Disabled: renders clean plain link with tooltip only and zero preview card markup or fetches.
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        thread: { ...DEFAULT_SETTINGS.thread, webLinkPreviews: false },
      },
      loaded: true,
    })
    const disabledHtml = renderToStaticMarkup(
      createElement(WebLink, { url: URL_UNDER_TEST, confirm: () => null }, URL_UNDER_TEST),
    )
    expect(disabledHtml).toContain('data-preview-kind="tooltip"')
    expect(disabledHtml).not.toContain('data-preview-kind="hover-card"')
    expect(disabledHtml).not.toContain('Example Guide Title')
    expect(disabledHtml).not.toContain('Detailed Open Graph summary for the page.')
    expect(disabledHtml).toContain('example.com')
    expect(disabledHtml).toContain('/docs/guide?ref=reply')
    expect(hostAtMock).not.toHaveBeenCalled()

    // Re-enabled: renders preview card again.
    useSettingsStore.setState({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        thread: { ...DEFAULT_SETTINGS.thread, webLinkPreviews: true },
      },
      loaded: true,
    })
    const reenabledHtml = renderToStaticMarkup(
      createElement(WebLink, { url: URL_UNDER_TEST, confirm: () => null }, URL_UNDER_TEST),
    )
    expect(reenabledHtml).toContain('data-preview-kind="hover-card"')
    expect(reenabledHtml).toContain('Example Guide Title')
  })
})

describe('Settings catalog and searchability for general.web-link-previews (#3283)', () => {
  it('registers general.web-link-previews in catalog, matches en and zh-CN queries, and stays visible in desktop and web', async () => {
    const entry = CATALOG['general.web-link-previews']
    expect(entry).toBeDefined()
    expect(entry.section).toBe('general')
    expect(entry.row).toBe('web-link-previews')
    expect(entry.group).toBe('general.groups.thread')
    expect(entry.kind).toBe('switch')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(true)
    expect(entry.patch?.(false, DEFAULT_SETTINGS, null)).toEqual({
      thread: { webLinkPreviews: false },
    })

    const row: RowDef = {
      id: 'web-link-previews',
      setting: 'general.web-link-previews',
      render: () => null,
    }

    await testI18n.changeLanguage('en')
    expect(matches(row, 'web link preview')).toBe(true)
    expect(matches(row, 'open graph')).toBe(true)
    expect(matches(row, 'automatic')).toBe(true)

    await testI18n.changeLanguage('zh-CN')
    const zhEntry = (zhSettings.general as Record<string, { name?: string; keywords?: string }>)
      .webLinkPreviews
    expect(zhEntry?.name).toBeTruthy()
    expect(matches(row, zhEntry!.name!)).toBe(true)
    const zhKeywords = (zhEntry?.keywords ?? '').split(/\s+/).filter(Boolean)
    expect(zhKeywords.length).toBeGreaterThan(0)
    expect(matches(row, zhKeywords[0]!)).toBe(true)
    expect(matches(row, 'open graph')).toBe(true)

    // Verify wired in Settings > General and kept in web client settings.
    const sectionDefs = readFileSync(
      fileURLToPath(new URL('../../settings/section-defs.tsx', import.meta.url)),
      'utf8',
    )
    expect(sectionDefs).toContain("setting: 'general.web-link-previews'")

    const filtered = webClusters([
      [
        {
          id: 'general',
          title: 'General',
          description: '',
          icon: [] as never,
          rows: [row],
        },
      ],
    ])
    expect(filtered[0]?.[0]?.rows.map((r) => r.id)).toContain('web-link-previews')
  })
})
