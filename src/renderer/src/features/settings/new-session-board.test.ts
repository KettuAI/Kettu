import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import i18next from 'i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import enSettings from '@shared/locales/en/settings.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import { CATALOG } from '@shared/settings-catalog'

const i18nState = vi.hoisted(
  (): { instance: ReturnType<typeof i18next.createInstance> | null } => ({
    instance: null,
  }),
)

vi.mock('@renderer/lib/platform', () => ({
  platform: 'darwin',
  isMac: true,
  isWindows: false,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  formatShortcut: (shortcut: string) => shortcut,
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

function newSessionBoardRow(): RowDef {
  return {
    id: 'new-session-board',
    setting: 'conversation.new-session-board',
    render: () => null,
  }
}

describe('Settings > Conversation > Board > New session board (#3499)', () => {
  it('registers the catalog entry beside board-placement in the Board group', () => {
    const entry = CATALOG['conversation.new-session-board']
    expect(entry).toEqual({
      section: 'conversation',
      row: 'new-session-board',
      group: 'conversation.groups.board',
      name: 'conversation.newSessionBoard.name',
      description: 'conversation.newSessionBoard.description',
      keywords: 'conversation.newSessionBoard.keywords',
      part: 'desktop',
      kind: 'info',
    })
  })

  it('provides bilingual copy covering options, wide-screen protection, and Settings search in en and zh-CN', async () => {
    expect(enSettings.conversation.newSessionBoard).toMatchObject({
      name: 'New session board',
      off: 'Off',
      wide: 'Wide screens',
      last: 'Last used',
    })
    expect(enSettings.conversation.newSessionBoard.description).toContain('1100 px')

    expect(zhSettings.conversation.newSessionBoard).toMatchObject({
      name: '新会话默认打开看板',
      off: '关闭',
      wide: '宽屏默认打开',
      last: '记忆上次状态',
    })
    expect(zhSettings.conversation.newSessionBoard.description).toContain('1100 px')

    const row = newSessionBoardRow()

    await testI18n.changeLanguage('en')
    for (const query of ['new session board', 'wide', 'last used', 'default open', 'board']) {
      expect(matches(row, query), `en query "${query}"`).toBe(true)
    }

    await testI18n.changeLanguage('zh-CN')
    for (const query of ['新会话', '默认打开', '宽屏', '记忆上次', '看板', 'new session']) {
      expect(matches(row, query), `zh-CN query "${query}"`).toBe(true)
    }
  })

  it('wires the row in section-defs directly after board-placement in the shared board group', () => {
    const sectionDefs = readFileSync(
      fileURLToPath(new URL('./section-defs.tsx', import.meta.url)),
      'utf8',
    )
    const placementIndex = sectionDefs.indexOf("setting: 'conversation.board-placement'")
    const newSessionIndex = sectionDefs.indexOf("setting: 'conversation.new-session-board'")
    expect(placementIndex).toBeGreaterThan(-1)
    expect(newSessionIndex).toBeGreaterThan(placementIndex)
    expect(sectionDefs).toContain("const board = group('board', t('conversation.groups.board'))")
    expect(sectionDefs).toContain('render: () => <NewSessionBoard />')

    const sections = readFileSync(fileURLToPath(new URL('./sections.tsx', import.meta.url)), 'utf8')
    expect(sections).toContain('export function NewSessionBoard()')
    expect(sections).toContain('s.newSessionBoardMode')
    expect(sections).toContain('setNewSessionBoardMode(v)')
  })
})
