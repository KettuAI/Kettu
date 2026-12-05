import { createElement, type ReactElement } from 'react'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import enCommon from '@shared/locales/en/common.json'
import enSettings from '@shared/locales/en/settings.json'

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  formatShortcut: (shortcut: string) => shortcut,
  fileManagerName: () => 'Finder',
}))

vi.mock('@renderer/lib/host', () => ({
  errorMessage: (err: unknown) => String(err),
  host: vi.fn(() => new Promise(() => {})),
}))

vi.mock('@renderer/stores/devices', () => ({
  loadDevices: vi.fn(),
  useDevicesStore: () => undefined,
  useDevicePolling: vi.fn(),
}))

vi.mock('@renderer/stores/view', () => ({
  useViewStore: (selector: (s: { settings: { open: boolean; section: string } }) => unknown) =>
    selector({ settings: { open: true, section: 'devices' } }),
}))

import { ConsentsState } from './artifacts-section'
import { useDevicesSection } from './devices-section'
import { LoadingDots, Skel } from './loading'
import { PendingCard, PendingItemRow, SectionBody } from './rows'

const SETTINGS_DIR = resolve(__dirname)
const RENDERER_SRC = resolve(__dirname, '../..')

const testI18n = i18next.createInstance()

beforeAll(async () => {
  await testI18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    defaultNS: 'settings',
    ns: ['settings', 'common'],
    resources: {
      en: { settings: enSettings, common: enCommon },
    },
    interpolation: { escapeValue: false },
  })
})

function render(node: ReactElement): string {
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n: testI18n }, node))
}

function listTsxFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...listTsxFiles(full))
    else if (entry.endsWith('.tsx')) out.push(full)
  }
  return out.sort()
}

describe('Settings unified loading primitives (#3791)', () => {
  it('backs Skel with the shared Skeleton primitive and shape variants', () => {
    const lineHtml = render(createElement(Skel, { width: 160 }))
    expect(lineHtml).toContain('data-slot="skeleton"')
    expect(lineHtml).toContain('animate-pulse')
    expect(lineHtml).toContain('bg-muted')
    expect(lineHtml).toContain('rounded-md')
    expect(lineHtml).toContain('h-3')
    expect(lineHtml).toContain('width:160px')
    expect(lineHtml).toContain('aria-hidden="true"')

    const fieldHtml = render(createElement(Skel, { width: 210, shape: 'field' }))
    expect(fieldHtml).toContain('h-8')
    expect(fieldHtml).toContain('rounded-(--radius-segments)')
    expect(fieldHtml).toContain('width:210px')

    const markHtml = render(createElement(Skel, { shape: 'mark' }))
    expect(markHtml).toContain('size-6')
    expect(markHtml).toContain('rounded-lg')

    const checkHtml = render(createElement(Skel, { shape: 'check' }))
    expect(checkHtml).toContain('size-4')
    expect(checkHtml).toContain('rounded-sm')

    const switchHtml = render(createElement(Skel, { shape: 'switch' }))
    expect(switchHtml).toContain('h-5')
    expect(switchHtml).toContain('w-8')
    expect(switchHtml).toContain('rounded-lg')

    const surfaceOverrideHtml = render(
      createElement(Skel, { width: '100%', className: 'h-9 rounded-lg bg-hover' }),
    )
    expect(surfaceOverrideHtml).toContain('h-9')
    expect(surfaceOverrideHtml).toContain('bg-hover')
    expect(surfaceOverrideHtml).not.toContain('bg-muted')
  })

  it('renders Kettu 3x3 TurnDots in LoadingDots with standalone and decorative accessibility modes', () => {
    const standalone = render(createElement(LoadingDots, { label: 'Checking updates' }))
    expect(standalone).toContain('role="status"')
    expect(standalone).toContain('aria-label="Checking updates"')
    expect(standalone).toContain('data-turn-dots="true"')
    expect(standalone).not.toContain('ui-ss-spinner')

    const decorative = render(createElement(LoadingDots, { decorative: true, className: 'size-3' }))
    expect(decorative).not.toContain('role="status"')
    expect(decorative).toContain('data-turn-dots="true"')
    expect(decorative).toContain('aria-hidden="true"')
  })

  it('renders PendingItemRow and PendingCard with unified skeleton slots and aria-busy', () => {
    const rowHtml = render(
      createElement(PendingItemRow, {
        label: 'Loading items',
        control: createElement(Skel, { shape: 'switch' }),
      }),
    )
    expect(rowHtml).toContain('role="status"')
    expect(rowHtml).toContain('aria-busy="true"')
    expect(rowHtml).toContain('aria-label="Loading items"')
    expect(rowHtml.match(/data-slot="skeleton"/g)?.length).toBe(4)

    const cardHtml = render(createElement(PendingCard, { label: 'Loading permissions' }))
    expect(cardHtml).toContain('ui-sg-card k-pending')
    expect(cardHtml).toContain('aria-busy="true"')
    expect(cardHtml).toContain('aria-label="Loading permissions"')
  })

  it('renders skeleton placeholders for artifacts consents and allowed devices instead of spinners or static text', () => {
    const artifactsHtml = render(createElement(ConsentsState, { state: 'loading' }))
    expect(artifactsHtml).toContain('ui-sg-card k-pending')
    expect(artifactsHtml).toContain('data-slot="skeleton"')
    expect(artifactsHtml).toContain('aria-busy="true"')
    expect(artifactsHtml).not.toContain('ui-ss-spinner')

    function DevicesProbe() {
      const section = useDevicesSection()
      return createElement(SectionBody, { section })
    }
    const devicesHtml = render(createElement(DevicesProbe))
    expect(devicesHtml).toContain('data-slot="skeleton"')
    expect(devicesHtml).toContain('aria-busy="true"')
    expect(devicesHtml).toContain(`aria-label="${enSettings.devices.allowed.loading}"`)
    expect(devicesHtml).not.toContain('ui-ss-empty')
  })

  it('keeps Settings free of circular spinners and duplicate skeleton styles across all TSX files and CSS', () => {
    const files = [
      ...listTsxFiles(SETTINGS_DIR),
      resolve(RENDERER_SRC, 'features/agents/agent-state.tsx'),
    ]

    for (const file of files) {
      const rel = relative(RENDERER_SRC, file)
      const source = readFileSync(file, 'utf8')
      expect(source, `${rel} must not render circular Spin/Spinner/RingSpinner`).not.toMatch(
        /<Spin\b|<Spinner\b|<RingSpinner\b/,
      )
      expect(
        source,
        `${rel} must not use legacy circular ui-ss-spinner or animate-spin`,
      ).not.toMatch(/ui-ss-spinner|animate-spin/)
      if (!file.endsWith('/loading.tsx')) {
        expect(source, `${rel} should use unified Skel instead of direct Skeleton`).not.toMatch(
          /<Skeleton\b/,
        )
      }
    }

    const affectCss = readFileSync(resolve(RENDERER_SRC, 'styles/affect.css'), 'utf8')
    expect(affectCss).not.toContain('k-skel-pulse')
    expect(affectCss).not.toMatch(/\.k-skel\b/)
    expect(affectCss).not.toMatch(/\.k-loading\b/)

    const globalsCss = readFileSync(resolve(RENDERER_SRC, 'styles/globals.css'), 'utf8')
    expect(globalsCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.animate-pulse[\s\S]*?animation: none !important;/,
    )
    expect(globalsCss).toMatch(
      /:root\[data-reduce-motion='always'\][\s\S]*?& \.animate-pulse[\s\S]*?animation: none !important;/,
    )
    expect(globalsCss).toMatch(
      /:root\[data-page-hidden\][\s\S]*?& \.animate-pulse[\s\S]*?animation-play-state: paused !important;/,
    )
  })
})
