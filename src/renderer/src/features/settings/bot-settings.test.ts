import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, type BotView } from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'
import enSettings from '@shared/locales/en/settings.json'
import zhBots from '@shared/locales/zh-CN/bots.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'

const scopeState = vi.hoisted((): { hostId: string | null } => ({ hostId: null }))
const botsState = vi.hoisted((): { byId: Record<string, BotView> } => ({ byId: {} }))

vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    Object.assign(globalThis, {
      window: {
        kettu: { platform: 'darwin' },
        addEventListener() {},
        removeEventListener() {},
      },
    })
  }
})

vi.mock('@renderer/stores/host-scope', async () => {
  const actual = await vi.importActual<typeof import('@renderer/stores/host-scope')>(
    '@renderer/stores/host-scope',
  )
  return {
    ...actual,
    useHostScope: () => ({
      ...actual.LOCAL_SCOPE,
      hostId: scopeState.hostId,
    }),
  }
})

vi.mock('@renderer/stores/bots', async () => {
  const actual =
    await vi.importActual<typeof import('@renderer/stores/bots')>('@renderer/stores/bots')
  return {
    ...actual,
    useBotsStore: <T>(selector: (state: { byId: Record<string, BotView> }) => T): T =>
      selector(botsState),
  }
})

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-testid': 'icon' }),
  Dropdown: () => null,
}))

vi.mock('@renderer/features/bots/bot-avatar', () => ({
  BotAvatar: ({ name, size }: { name: string; size?: number }) =>
    createElement('span', { 'data-bot-avatar': name, 'data-size': String(size ?? '') }),
}))

import { useBotSettingsRows } from './bot-settings'
import { Row } from './rows'

const i18n = i18next.createInstance()

function makeBot(id: string, name: string, overrides: Partial<BotView> = {}): BotView {
  return {
    id,
    name,
    handle: id,
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'edit', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    ...overrides,
  }
}

function BotManageRowHarness() {
  const rows = useBotSettingsRows()
  const manage = rows.find((row) => row.id === 'bots-manage')
  if (!manage) return null
  return createElement(Row, { row: manage })
}

function renderManageRow(lng: 'en' | 'zh-CN' = 'zh-CN'): string {
  void i18n.changeLanguage(lng)
  return renderToStaticMarkup(
    createElement(I18nextProvider, { i18n }, createElement(BotManageRowHarness)),
  )
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh-CN',
    fallbackLng: 'en',
    defaultNS: 'settings',
    ns: ['settings', 'bots'],
    resources: {
      en: { settings: enSettings, bots: enBots },
      'zh-CN': { settings: zhSettings, bots: zhBots },
    },
    interpolation: { escapeValue: false },
  })
})

beforeEach(() => {
  scopeState.hostId = null
  botsState.byId = {}
})

describe('Settings > Agents > Bots manage row layout (#3771)', () => {
  it('uses block layout and separates Bot shortcuts into a dedicated row below the description', () => {
    botsState.byId = {
      'bot-1': makeBot('bot-1', 'Dev Manager', { lastActivityAt: 400 }),
      'bot-2': makeBot('bot-2', 'Product Specialist', { lastActivityAt: 300 }),
      'bot-3': makeBot('bot-3', 'Research Bot', { lastActivityAt: 200 }),
      'bot-4': makeBot('bot-4', 'Fourth Bot', { lastActivityAt: 100 }),
    }

    const html = renderManageRow('zh-CN')

    expect(html).toContain('class="k-block"')
    expect(html).toContain('class="k-bots-manage"')
    expect(html).toContain('class="k-line"')
    expect(html).toContain('class="k-bots-manage__list"')

    // Action buttons sit on the top BlockLine; Bot shortcuts sit in the dedicated list below.
    const listStart = html.indexOf('class="k-bots-manage__list"')
    const headerPart = html.slice(0, listStart)
    const listPart = html.slice(listStart)

    expect(headerPart).toContain(zhBots.channels.managePlugins)
    expect(headerPart).toContain(zhBots.newBot)
    expect(headerPart).not.toContain('Dev Manager')

    // At most 3 Bot chips appear in the list, with avatar in the button icon slot and plain text label.
    expect(listPart).toContain('k-bots-manage__bot')
    expect(listPart).toContain('data-bot-avatar="Dev Manager" data-size="14"')
    expect(listPart).toContain('data-text="Dev Manager"')
    expect(listPart).toContain('data-bot-avatar="Product Specialist" data-size="14"')
    expect(listPart).toContain('data-bot-avatar="Research Bot" data-size="14"')
    expect(listPart).not.toContain('Fourth Bot')
  })

  it('omits the Bot shortcut list when no Bots exist', () => {
    const html = renderManageRow('en')

    expect(html).toContain('class="k-block"')
    expect(html).toContain(enBots.channels.managePlugins)
    expect(html).toContain(enBots.newBot)
    expect(html).not.toContain('k-bots-manage__list')
  })

  it('preserves the label and omits local controls on remote hosts', () => {
    scopeState.hostId = 'remote-host-1'
    botsState.byId = { 'bot-1': makeBot('bot-1', 'Dev Manager') }

    const html = renderManageRow('en')

    expect(html).toContain('class="k-line"')
    expect(html).toContain('class="ui-sg-label"')
    expect(html).not.toContain('ui-sg-control')
    expect(html).not.toContain('k-bots-manage__list')
  })

  it('keeps the description readable across desktop and narrow widths in affect.css', () => {
    const affectCss = readFileSync(
      fileURLToPath(new URL('../../styles/affect.css', import.meta.url)),
      'utf8',
    )

    expect(affectCss).toContain('.k-bots-manage > .k-line > .ui-sg-label')
    expect(affectCss).toMatch(
      /\.k-bots-manage\s*>\s*\.k-line\s*>\s*\.ui-sg-label\s*\{[^}]*flex:\s*1 1 240px/,
    )
    expect(affectCss).toMatch(
      /\.k-bots-manage__bot\.ui-buttonc\s*\{[^}]*max-width:\s*min\(220px,\s*100%\)/,
    )
    expect(affectCss).toMatch(
      /@container ui-as-main \(max-width: 600px\)[\s\S]*\.k-bots-manage\s*>\s*\.k-line\s*>\s*\.ui-sg-label\s*\{[^}]*flex:\s*none/,
    )
  })
})
