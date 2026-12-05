import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PaintBoardIcon } from '@hugeicons/core-free-icons'
import { APP_ICONS, DEFAULT_SETTINGS, type AppIcon, type SettingsPatch } from '@shared/settings'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'

let mockIsWeb = false
let mockAppIcon: AppIcon = 'kettu'
let capturedOnValueChange: ((next: unknown[]) => void) | undefined
const updateMock = vi.fn<(patch: SettingsPatch) => Promise<void>>(async () => {})

vi.mock('@renderer/lib/platform', () => ({
  get isWeb() {
    return mockIsWeb
  },
  get isHosted() {
    return false
  },
  isMac: true,
  isWindows: false,
  platform: 'darwin',
  formatShortcut: (s: string) => s,
}))

vi.mock('@base-ui/react/toggle-group', () => ({
  ToggleGroup: ({
    value,
    onValueChange,
    children,
    ...rest
  }: {
    value?: unknown[]
    onValueChange?: (next: unknown[]) => void
    children?: ReactNode
  }) => {
    capturedOnValueChange = onValueChange
    return createElement(
      'div',
      { role: 'group', 'data-selected': String(value?.[0] ?? ''), ...rest },
      children,
    )
  },
}))

vi.mock('@base-ui/react/toggle', () => ({
  Toggle: ({
    value,
    children,
    ...rest
  }: {
    value: string
    children?: ReactNode
    className?: string
  }) =>
    createElement(
      'button',
      {
        type: 'button',
        'aria-pressed': value === mockAppIcon ? 'true' : 'false',
        'data-value': value,
        ...rest,
      },
      children,
    ),
}))

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-testid': 'check-icon' }),
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string) => {
      const parts = key.split('.')
      let cur: unknown = enSettings
      for (const part of parts) {
        if (typeof cur !== 'object' || cur === null || !(part in cur)) return key
        cur = (cur as Record<string, unknown>)[part]
      }
      return typeof cur === 'string' ? cur : key
    },
  }),
}))

vi.mock('@renderer/stores/host-scope', () => ({
  useHostScope: () => ({
    useSettingsStore: Object.assign(
      <T>(selector: (state: { settings: typeof DEFAULT_SETTINGS }) => T): T =>
        selector({
          settings: {
            ...DEFAULT_SETTINGS,
            appearance: { ...DEFAULT_SETTINGS.appearance, appIcon: mockAppIcon },
          },
        }),
      {
        getState: () => ({
          update: updateMock,
        }),
      },
    ),
  }),
}))

vi.mock('@renderer/stores/settings-store', () => ({
  useSettingsStore: <T>(selector: (state: { settings: typeof DEFAULT_SETTINGS }) => T): T =>
    selector({
      settings: {
        ...DEFAULT_SETTINGS,
        appearance: { ...DEFAULT_SETTINGS.appearance, appIcon: mockAppIcon },
      },
    }),
}))

import { BrandIcon } from '@renderer/components/brand'
import { appIconUrl } from '@renderer/lib/app-icons'
import { AppIconTiles } from './app-icon-section'
import type { SectionDef } from './model'
import { webClusters } from './web-sections'

describe('AppIconTiles', () => {
  beforeEach(() => {
    mockIsWeb = false
    mockAppIcon = 'kettu'
    capturedOnValueChange = undefined
    updateMock.mockClear()
  })

  it('renders all classic and origami app icons with group labels, previews and selected state', () => {
    mockAppIcon = 'origami-kettu'
    const html = renderToStaticMarkup(createElement(AppIconTiles))

    expect(html).toContain(enSettings.appearance.appIcon.groups.classic)
    expect(html).toContain(enSettings.appearance.appIcon.groups.origami)
    for (const icon of APP_ICONS) {
      const encodedSrc = appIconUrl(icon).replaceAll("'", '&#x27;')
      expect(html).toContain(`data-app-icon="${icon}"`)
      expect(html).toContain(enSettings.appearance.appIcon.options[icon])
      expect(html).toContain(`src="${encodedSrc}"`)
    }
    expect(html).toContain('data-selected="origami-kettu"')
    expect(html).toContain('aria-pressed="true" data-value="origami-kettu"')
    expect(html).toContain('data-testid="check-icon"')
  })

  it('dispatches a settings update when switching to a different icon and ignores no-op clicks', () => {
    mockAppIcon = 'kettu'
    renderToStaticMarkup(createElement(AppIconTiles))

    capturedOnValueChange?.(['kettu'])
    expect(updateMock).not.toHaveBeenCalled()

    capturedOnValueChange?.(['origami-indigo'])
    expect(updateMock).toHaveBeenCalledTimes(1)
    expect(updateMock).toHaveBeenCalledWith({ appearance: { appIcon: 'origami-indigo' } })
  })

  it('hides the desktop app icon picker in the web client', () => {
    mockIsWeb = true
    expect(renderToStaticMarkup(createElement(AppIconTiles))).toBe('')

    const appearance: SectionDef = {
      id: 'appearance',
      title: 'Appearance',
      description: 'Look and feel',
      icon: PaintBoardIcon,
      rows: [
        { id: 'theme', setting: 'appearance.theme', render: () => null },
        { id: 'app-icon', setting: 'appearance.app-icon', render: () => null },
        { id: 'zoom', setting: 'appearance.zoom', render: () => null },
        { id: 'text-size', setting: 'appearance.text-size', render: () => null },
      ],
    }
    const filtered = webClusters([[appearance]])
    expect(filtered[0]?.[0]?.rows.map((row) => row.id)).toEqual(['theme', 'text-size'])
  })
})

describe('BrandIcon synchronization and bilingual labels', () => {
  beforeEach(() => {
    mockIsWeb = false
    mockAppIcon = 'kettu'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('follows the selected desktop app icon unless pinned or running in web', () => {
    mockAppIcon = 'orange-flat'
    const desktopHtml = renderToStaticMarkup(createElement(BrandIcon, { size: 48 }))
    expect(desktopHtml).toContain(`src="${appIconUrl('orange-flat')}"`)

    const pinnedHtml = renderToStaticMarkup(createElement(BrandIcon, { size: 40, icon: 'kettu' }))
    expect(pinnedHtml).toContain(`src="${appIconUrl('kettu')}"`)

    vi.stubGlobal('window', { kettu: { client: 'web' } })
    const webHtml = renderToStaticMarkup(createElement(BrandIcon, { size: 48 }))
    expect(webHtml).toContain(`src="${appIconUrl('kettu')}"`)
  })

  it('keeps English and Simplified Chinese labels aligned for all classic and origami icons', () => {
    expect(enSettings.appearance.appIcon.groups).toEqual({
      classic: 'Classic',
      origami: 'Origami',
    })
    expect(zhSettings.appearance.appIcon.groups).toEqual({
      classic: '经典',
      origami: '折纸',
    })
    expect(enSettings.appearance.appIcon.options).toEqual({
      kettu: 'Kettu',
      ink: 'Ink',
      paper: 'Paper',
      'orange-flat': 'Orange Flat',
      'ink-sheets': 'Ink Sheets',
      'paper-sheets': 'Paper Sheets',
      'origami-kettu': 'Origami Kettu',
      'origami-warm': 'Origami Warm',
      'origami-orange': 'Origami Orange',
      'origami-ink': 'Origami Ink',
      'origami-paper': 'Origami Paper',
      'origami-night': 'Origami Night',
      'origami-sage': 'Origami Sage',
      'origami-indigo': 'Origami Indigo',
      'origami-rose': 'Origami Rose',
    })
    expect(zhSettings.appearance.appIcon.options).toEqual({
      kettu: 'Kettu',
      ink: '墨黑',
      paper: '素纸',
      'orange-flat': '扁平橙',
      'ink-sheets': '叠纸黑',
      'paper-sheets': '叠纸白',
      'origami-kettu': '折纸橙',
      'origami-warm': '折纸暖杏',
      'origami-orange': '折纸白狐',
      'origami-ink': '折纸墨黑',
      'origami-paper': '折纸素纸',
      'origami-night': '折纸雪夜',
      'origami-sage': '折纸松青',
      'origami-indigo': '折纸靛蓝',
      'origami-rose': '折纸玫红',
    })
  })
})
