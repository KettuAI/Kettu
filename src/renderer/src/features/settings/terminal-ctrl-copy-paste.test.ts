import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import i18next from 'i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { CATALOG, present, type CatalogContext } from '@shared/settings-catalog'
import { WebSettings } from '@renderer/web/settings'

const i18nState = vi.hoisted(
  (): { instance: ReturnType<typeof i18next.createInstance> | null } => ({
    instance: null,
  }),
)

vi.mock('@renderer/lib/platform', () => ({
  platform: 'win32',
  isMac: false,
  isWindows: true,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  formatShortcut: (shortcut: string) => shortcut.replace('Mod', 'Ctrl'),
  shortcutKeys: (shortcut: string) => shortcut.split(/\+(?=.)/),
}))

vi.mock('@renderer/lib/i18n', () => ({
  get i18n() {
    return i18nState.instance
  },
}))

import { matches, type RowDef } from './model'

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

function catalogCtx(platform: CatalogContext['platform'], desktop = true): CatalogContext {
  return {
    platform,
    desktop,
    cloud: true,
    agents: [],
    harnesses: [],
    modes: {},
    plugins: [],
  }
}

function ctrlCopyPasteRow(): RowDef {
  return {
    id: 'ctrl-copy-paste',
    setting: 'terminal.ctrl-copy-paste',
    render: () => null,
  }
}

describe('Settings > Terminal > Ctrl+C / Ctrl+V copy and paste (#3015)', () => {
  it('registers terminal.ctrl-copy-paste in the catalog for Windows and Linux only', () => {
    const entry = CATALOG['terminal.ctrl-copy-paste']
    expect(entry.section).toBe('terminal')
    expect(entry.row).toBe('ctrl-copy-paste')
    expect(entry.kind).toBe('switch')
    expect(entry.get?.(DEFAULT_SETTINGS, null)).toBe(false)
    expect(entry.patch?.(true, DEFAULT_SETTINGS, null)).toEqual({
      terminal: { ctrlCopyPaste: true },
    })

    expect(present(entry, catalogCtx('win32', true), null)).toBe(true)
    expect(present(entry, catalogCtx('linux', true), null)).toBe(true)
    expect(present(entry, catalogCtx('darwin', true), null)).toBe(false)
    expect(present(entry, catalogCtx('win32', false), null)).toBe(false)
  })

  it('matches settings search in both en and zh-CN with the approved description', async () => {
    expect(enSettings.terminal.ctrlCopyPaste.name).toBe('Use Ctrl+C / Ctrl+V to copy and paste')
    expect(enSettings.terminal.ctrlCopyPaste.description).toContain(
      'Copy selection with Ctrl+C (still sends interrupt when nothing is selected) and paste with Ctrl+V',
    )

    await testI18n.changeLanguage('en')
    expect(matches(ctrlCopyPasteRow(), 'ctrl+c')).toBe(true)
    expect(matches(ctrlCopyPasteRow(), 'copy paste')).toBe(true)
    expect(matches(ctrlCopyPasteRow(), 'interrupt')).toBe(true)

    await testI18n.changeLanguage('zh-CN')
    const zhWords = zhSettings.terminal.ctrlCopyPaste.keywords.split(' ')
    expect(matches(ctrlCopyPasteRow(), 'ctrl+c')).toBe(true)
    expect(matches(ctrlCopyPasteRow(), zhWords[4]!)).toBe(true)
    expect(matches(ctrlCopyPasteRow(), zhWords[5]!)).toBe(true)
  })

  it('wires the row in section-defs behind !isMac and persists locally in WebSettings', async () => {
    const sectionDefs = readFileSync(
      fileURLToPath(new URL('./section-defs.tsx', import.meta.url)),
      'utf8',
    )
    expect(sectionDefs).toContain("setting: 'terminal.ctrl-copy-paste'")
    expect(sectionDefs).toContain('if (!isMac)')

    const backing = new Map<string, string>()
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value)
      },
    }
    const first = new WebSettings(storage)
    expect(first.current().terminal.ctrlCopyPaste).toBe(false)
    await first.update({ terminal: { ctrlCopyPaste: true } })
    expect(first.current().terminal.ctrlCopyPaste).toBe(true)

    const reloaded = new WebSettings(storage)
    expect(reloaded.current().terminal.ctrlCopyPaste).toBe(true)
  })
})
