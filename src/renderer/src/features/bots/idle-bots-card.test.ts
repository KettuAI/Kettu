// Verifies 30-day idle Bot selection, provenance formatting, sidebar card, and review dialog (#3905).

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BOT_LIMITS, defaultBotAuthorizedHosts, type BotView } from '@shared/bots'
import enBots from '@shared/locales/en/bots.json'
import type { Routine } from '@shared/routines'

const state = vi.hoisted(() => ({
  botsById: {} as Record<string, BotView>,
  remove: vi.fn<(botId: string, keepSessions?: boolean) => Promise<void>>(),
  dismissIdle: vi.fn<(botIds: string[]) => Promise<void>>(),
}))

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

vi.mock('@renderer/components/ui/button', () => ({
  Button: (props: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
    'aria-label'?: string
  }) =>
    createElement(
      'button',
      { type: 'button', disabled: props.disabled, 'aria-label': props['aria-label'] },
      props.children,
    ),
}))

vi.mock('@renderer/components/ui/checkbox', () => ({
  Checkbox: (props: { checked?: boolean }) =>
    createElement('input', { type: 'checkbox', checked: props.checked, readOnly: true }),
}))

vi.mock('@renderer/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-testid': 'dialog' }, children) : null,
  DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('footer', null, children),
}))

vi.mock('@renderer/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipContent: () => null,
}))

vi.mock('@renderer/components/ui/toast', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/features/shell/glyph', () => ({
  Glyph: () => null,
}))

vi.mock('./bot-avatar', () => ({
  BotAvatar: ({ name }: { name: string }) =>
    createElement('span', { 'data-testid': `avatar-${name}` }),
}))

vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: (
    selector: (s: {
      loaded: boolean
      byId: Record<string, BotView>
      homes: Record<string, string | null>
      channels: unknown[]
      remove: typeof state.remove
      dismissIdle: typeof state.dismissIdle
    }) => unknown,
  ) =>
    selector({
      loaded: true,
      byId: state.botsById,
      homes: {},
      channels: [],
      remove: state.remove,
      dismissIdle: state.dismissIdle,
    }),
}))

vi.mock('@renderer/stores/hosts', () => ({
  isAway: () => false,
  useHostsStore: (selector: (s: { status: null }) => unknown) => selector({ status: null }),
}))

vi.mock('@renderer/stores/routines', () => ({
  routinesRead: () => ({ read: true }),
  useRoutinesStore: () => ({ byId: {} }),
}))

import { formatBotCreator, formatIdleBotSubline } from './bot-provenance'
import { IdleBotsCard, IdleBotsReviewDialog } from './idle-bots-card'
import { selectIdleBots } from './use-idle-bots'

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)

function makeBot(id: string, name: string, overrides: Partial<BotView> = {}): BotView {
  return {
    id,
    name,
    handle: name.toLowerCase().replace(/\s+/g, '-'),
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: defaultBotAuthorizedHosts(),
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'read', web: true },
    limits: { ...DEFAULT_BOT_LIMITS },
    paused: false,
    mainSessionId: null,
    createdAt: NOW - 45 * DAY_MS,
    updatedAt: NOW - 45 * DAY_MS,
    lastWorkAt: NOW - 35 * DAY_MS,
    idleDismissedAt: undefined,
    roleMarkdown: '',
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: null,
    webhooks: [],
    channels: {},
    ...overrides,
  }
}

const i18n = i18next.createInstance()

describe('IdleBotsCard, IdleBotsReviewDialog and provenance formatting (#3905)', () => {
  beforeAll(async () => {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      resources: { en: { bots: enBots } },
      interpolation: { escapeValue: false },
    })
  })

  beforeEach(() => {
    state.botsById = {}
    state.remove.mockReset()
    state.dismissIdle.mockReset()
  })

  it('filters out Bots with routines, active channels, offline hosts or recent work and sorts oldest first', () => {
    const oldest = makeBot('bot-old', 'Release notes', {
      lastWorkAt: undefined,
      createdAt: NOW - 50 * DAY_MS,
    })
    const idle = makeBot('bot-idle', 'Migration helper', {
      lastWorkAt: NOW - 35 * DAY_MS,
    })
    const withRoutine = makeBot('bot-routine', 'Nightly', {
      lastWorkAt: NOW - 40 * DAY_MS,
    })
    const fresh = makeBot('bot-fresh', 'Dev', {
      lastWorkAt: NOW - 5 * DAY_MS,
    })
    const remoteOffline = makeBot('bot-offline', 'Remote', {
      lastWorkAt: NOW - 40 * DAY_MS,
    })
    const routinesById: Record<string, Routine> = {
      'r-1': { id: 'r-1', botId: 'bot-routine' } as unknown as Routine,
    }
    const selected = selectIdleBots({
      bots: {
        [idle.id]: idle,
        [oldest.id]: oldest,
        [withRoutine.id]: withRoutine,
        [fresh.id]: fresh,
        [remoteOffline.id]: remoteOffline,
      },
      homes: {
        [idle.id]: null,
        [oldest.id]: null,
        [withRoutine.id]: null,
        [fresh.id]: null,
        [remoteOffline.id]: 'host-away',
      },
      channels: [],
      routinesById,
      isHostRoutinesReady: () => true,
      isHostOnline: (hostId) => hostId === null,
      now: NOW,
    })
    expect(selected.map((b) => b.id)).toEqual(['bot-old', 'bot-idle'])
  })

  it('formats Bot creator provenance and idle sublines cleanly', () => {
    const t = i18n.getFixedT('en', 'bots')
    const dev = makeBot('bot-dev', 'Dev')
    const madeByDev = makeBot('bot-mig', 'Migration helper', {
      lastWorkAt: Date.UTC(2026, 9, 29, 12, 0, 0),
      createdBy: {
        kind: 'bot',
        at: Date.UTC(2026, 9, 10, 12, 0, 0),
        botId: dev.id,
        botName: 'Dev',
      },
    })
    const neverWorked = makeBot('bot-rel', 'Release notes', {
      lastWorkAt: undefined,
      createdAt: Date.UTC(2026, 9, 20, 12, 0, 0),
    })

    expect(formatBotCreator(madeByDev, { [dev.id]: dev }, t, 'en', { now: NOW })).toBe(
      'Created by Dev on Oct 10',
    )
    expect(formatIdleBotSubline(madeByDev, { [dev.id]: dev }, t, 'en', NOW)).toBe(
      'Last work Oct 29 · Created by Dev',
    )
    expect(formatIdleBotSubline(neverWorked, { [dev.id]: dev }, t, 'en', NOW)).toBe(
      'Never worked · Created by you on Oct 20',
    )
  })

  it('renders the sidebar idle card and batch review dialog with expected copy and default checked rows', () => {
    const dev = makeBot('bot-dev', 'Dev')
    const mig = makeBot('bot-mig', 'Migration helper', {
      lastWorkAt: Date.UTC(2026, 9, 29, 12, 0, 0),
      createdBy: {
        kind: 'bot',
        at: Date.UTC(2026, 9, 10, 12, 0, 0),
        botId: dev.id,
        botName: 'Dev',
      },
    })
    const rel = makeBot('bot-rel', 'Release notes', {
      lastWorkAt: undefined,
      createdAt: Date.UTC(2026, 9, 20, 12, 0, 0),
    })
    state.botsById = { [dev.id]: dev, [mig.id]: mig, [rel.id]: rel }

    const cardHtml = renderToStaticMarkup(
      createElement(I18nextProvider, { i18n }, createElement(IdleBotsCard, { bots: [mig, rel] })),
    )
    expect(cardHtml).toContain('2 Bots idle')
    expect(cardHtml).toContain('No work for 30 days')
    expect(cardHtml).toContain('Review')

    const dialogHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(IdleBotsReviewDialog, {
          open: true,
          onOpenChange: () => {},
          bots: [mig, rel],
        }),
      ),
    )
    expect(dialogHtml).toContain('2 Bots have been idle for 30 days')
    expect(dialogHtml).toContain('No work and no entries on. Pick the ones to delete.')
    expect(dialogHtml).toContain('Migration helper')
    expect(dialogHtml).toContain('Release notes')
    expect(dialogHtml).toContain('Keep all')
    expect(dialogHtml).toContain('Delete 2 Bots')
    expect(dialogHtml).toContain('Their sessions stay in their projects.')
  })
})
