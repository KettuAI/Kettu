// Render tests for sidebar BotsGroup unread indicator, bold title, TurnDots, and priority order (#3473).

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_BOT_LIMITS,
  type BotChannelView,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'

function lookup(
  catalog: Record<string, unknown>,
  key: string,
  vars?: Record<string, unknown>,
): string {
  const cleanKey = key.includes(':') ? key.slice(key.indexOf(':') + 1) : key
  const value = cleanKey.split('.').reduce<unknown>((current, part) => {
    if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
      return (current as Record<string, unknown>)[part]
    }
    return undefined
  }, catalog)
  let text = typeof value === 'string' ? value : cleanKey
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{{${k}}}`, String(v))
    }
  }
  return text
}

const mockBotsState = {
  byId: {} as Record<string, BotView>,
  requestsById: {} as Record<string, BotRequest>,
  channels: [] as BotChannelView[],
  channelGrace: {},
  loaded: true,
}

const mockViewState = {
  main: { kind: 'session', sessionId: 'sess-other' } as
    | { kind: 'session'; sessionId: string }
    | { kind: 'bot'; botId: string }
    | { kind: 'bot-edit'; botId: string | null },
  settings: { open: false, section: null, item: null },
}

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      lookup(enBots as unknown as Record<string, unknown>, key, vars),
    i18n: { language: 'en' },
  }),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    createElement('span', null, render, children),
  TooltipContent: () => null,
}))

vi.mock('@renderer/features/bots/bot-avatar', () => ({
  BotAvatar: ({ botId, status }: { botId?: string; status?: string }) =>
    createElement('span', { 'data-bot-avatar': botId, 'data-bot-status': status }),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => createElement('span', { 'data-glyph': '' }),
}))

vi.mock('@renderer/features/settings/remote-parts', () => ({
  HostIcon: () => createElement('span', { 'data-host-icon': '' }),
}))

vi.mock('@renderer/stores/bots', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@renderer/stores/bots')>()
  return {
    ...actual,
    useBotsStore: (selector: (state: typeof mockBotsState) => unknown) => selector(mockBotsState),
  }
})

vi.mock('@renderer/stores/view', () => ({
  openBot: vi.fn(),
  openBotEditor: vi.fn(),
  openSession: vi.fn(),
  useViewStore: (selector: (state: typeof mockViewState) => unknown) => selector(mockViewState),
}))

import { BotsGroup } from './bot-group'

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-render-1',
    name: 'Release Bot',
    handle: 'release',
    description: 'Coordinates releases',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [{ hostId: null, projectMode: 'all_projects', projects: [] }],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'commands', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: 'sess-bot-main',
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

describe('BotsGroup sidebar unread rendering (#3473)', () => {
  beforeEach(() => {
    mockBotsState.byId = {}
    mockBotsState.requestsById = {}
    mockBotsState.channels = []
    mockBotsState.channelGrace = {}
    mockBotsState.loaded = true
    mockViewState.main = { kind: 'session', sessionId: 'sess-other' }
    mockViewState.settings = { open: false, section: null, item: null }
  })

  it('shows the native unread blue dot and bold title when unread in background, and clears when opened', () => {
    mockBotsState.byId = {
      'bot-render-1': makeBot({ unread: true }),
    }

    const unreadHtml = renderToStaticMarkup(createElement(BotsGroup))
    expect(unreadHtml).toContain('data-bot-unread=""')
    expect(unreadHtml).toContain('bg-(--accent)')
    expect(unreadHtml).toContain('aria-label="Unread"')
    expect(unreadHtml).toContain('font-semibold">Release Bot')

    // Opening the Bot hides the unread dot immediately.
    mockViewState.main = { kind: 'bot', botId: 'bot-render-1' }
    const openedHtml = renderToStaticMarkup(createElement(BotsGroup))
    expect(openedHtml).not.toContain('data-bot-unread=""')
    expect(openedHtml).not.toContain('bg-(--accent)')
    expect(openedHtml).not.toContain('aria-label="Unread"')

    // Switching away after unread is cleared renders the calm idle row (medium weight, no dot).
    mockViewState.main = { kind: 'session', sessionId: 'sess-other' }
    mockBotsState.byId = {
      'bot-render-1': makeBot({ unread: false }),
    }
    const idleHtml = renderToStaticMarkup(createElement(BotsGroup))
    expect(idleHtml).not.toContain('data-bot-unread=""')
    expect(idleHtml).not.toContain('bg-(--accent)')
    expect(idleHtml).toContain('font-medium">Release Bot')
  })

  it('gives needsYou and running (TurnDots) precedence over unread on the Bot row', () => {
    // Running main turn or active dispatched work shows native 9-dot TurnDots instead of unread dot.
    mockBotsState.byId = {
      'bot-render-1': makeBot({ status: 'running', activeCount: 1, unread: true }),
    }
    const runningHtml = renderToStaticMarkup(createElement(BotsGroup))
    expect(runningHtml).toContain('data-turn-dots="true"')
    expect(runningHtml).not.toContain('bg-(--accent)')
    expect(runningHtml).not.toContain('data-bot-unread=""')

    // needsYou wins over both running TurnDots and unread blue dot.
    mockBotsState.byId = {
      'bot-render-1': makeBot({
        status: 'needs_you',
        needsYouCount: 2,
        activeCount: 1,
        unread: true,
      }),
    }
    const needsYouHtml = renderToStaticMarkup(createElement(BotsGroup))
    expect(needsYouHtml).toContain('text-(--attention)')
    expect(needsYouHtml).not.toContain('data-turn-dots="true"')
    expect(needsYouHtml).not.toContain('bg-(--accent)')
    expect(needsYouHtml).not.toContain('data-bot-unread=""')
  })
})
