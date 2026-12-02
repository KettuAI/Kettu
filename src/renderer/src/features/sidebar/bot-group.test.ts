import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TFunction } from 'i18next'
import { describe, expect, it } from 'vitest'
import { DEFAULT_BOT_CHANNEL_CONFIG, type BotChannelView, type BotView } from '@shared/bots'
import {
  BOT_CHANNEL_RECONNECT_GRACE_MS,
  reconcileBotChannelGrace,
  type BotChannelGraceMap,
} from '@renderer/stores/bots'
import { SEARCH_ACTIONS } from '../search/search-model'
import { botSidebarIndicator, botSidebarSubtitle, connectedChannelLabels } from './bot-group-model'

function sampleBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot_1',
    name: 'Dev Manager',
    handle: 'dev-manager',
    description: '',
    avatar: { kind: 'preset', preset: 'architect', palette: 'fox' },
    agentId: 'claude-code',
    model: null,
    effort: null,
    grants: [],
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'commands', web: true },
    limits: { maxConcurrent: 3, maxDaily: 50, timeLimitMinutes: 60, maxUnattendedRounds: 10 },
    paused: false,
    mainSessionId: null,
    createdAt: 0,
    updatedAt: 0,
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

function sampleChannel(overrides: Partial<BotChannelView> = {}): BotChannelView {
  return {
    channelKey: 'plugin:tg:telegram',
    pluginId: 'tg',
    pluginName: 'telegram-bot',
    pluginTitle: 'Telegram Bot',
    pluginIcon: null,
    channelId: 'telegram',
    title: { en: 'Telegram' },
    shortLabel: 'TG',
    capabilities: { direct: true, group: true, pairing: true, replyModes: ['summary'] },
    howToAsk: '@{{handle}} ...',
    missingRequiredSettings: [],
    config: { ...DEFAULT_BOT_CHANNEL_CONFIG, enabled: true, defaultBotId: 'bot_1' },
    state: 'connected',
    detail: '@demo_bot',
    connectedAt: 1_000,
    pairingCode: null,
    ...overrides,
  }
}

const mockT = ((key: string, options?: Record<string, unknown>): string => {
  if (options && 'count' in options) return `${key}:${String(options.count)}`
  return key
}) as unknown as TFunction<'bots'>

describe('BotsGroup persistent sidebar presence', () => {
  const source = readFileSync(join(import.meta.dirname, 'bot-group.tsx'), 'utf8')

  it('keeps the Bots section visible when loaded with 0 Bots so users can create their first Bot', () => {
    expect(source).not.toContain('bots.length === 0) return null')
    expect(source).toContain('if (!loaded) return null')
    expect(source).toContain('bots.length === 0 ?')
    expect(source).toContain('openBotEditor(null)')
  })

  it('renders persistent Bot rows with a 32px avatar and dedicated two-line row class instead of the 30px session item', () => {
    expect(source).toContain('size={32}')
    expect(source).toContain('surface="sidebar"')
    expect(source).toContain('kettu-bot-row')
    expect(source).toContain('min-h-[46px]')
    expect(source).toContain('ml-[23px]')
  })

  it('exposes newBot in the global Cmd+K search action list', () => {
    expect(SEARCH_ACTIONS).toContain('newBot')
  })

  it('derives the sidebar subtitle by priority across paused, needs_you, offline, working, and idle states', () => {
    expect(
      botSidebarSubtitle(sampleBot({ paused: true, needsYouCount: 2 }), ['TG'], mockT),
    ).toEqual({
      text: 'status.paused',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot({ needsYouCount: 2 }), ['Feishu'], mockT)).toEqual({
      text: 'sidebar.subNeedsYou:2 · Feishu',
      tone: 'attention',
    })
    expect(botSidebarSubtitle(sampleBot({ pendingHostCount: 3 }), [], mockT)).toEqual({
      text: 'sidebar.pendingHost:3',
      tone: 'warning',
    })
    expect(
      botSidebarSubtitle(sampleBot({ activeCount: 2 }), ['Feishu', 'TG', 'GH'], mockT),
    ).toEqual({
      text: 'sidebar.subWorking:2 · Feishu / TG',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot({ status: 'running' }), [], mockT)).toEqual({
      text: 'status.running',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot(), ['Feishu'], mockT)).toEqual({
      text: 'sidebar.subReady · Feishu',
      tone: 'muted',
    })
    expect(
      botSidebarSubtitle(sampleBot({ description: 'Coordinates cross-project work' }), [], mockT),
    ).toEqual({
      text: 'Coordinates cross-project work',
      tone: 'muted',
    })
    expect(botSidebarSubtitle(sampleBot(), [], mockT)).toEqual({
      text: 'sidebar.subReady · @dev-manager',
      tone: 'muted',
    })
  })
})

describe('bot sidebar channel reconnect grace (#3475)', () => {
  const botWithDesc = sampleBot({
    description: 'Coordinates cross-project work',
    channels: {
      'plugin:tg:telegram': { enabled: true },
    },
  })

  it('keeps the channel subtitle stable across connected -> brief reconnect -> connected without flickering to description', () => {
    const connected = [sampleChannel({ state: 'connected' })]
    const reconnecting = [sampleChannel({ state: 'reconnecting', detail: 'timeout' })]

    let grace: BotChannelGraceMap = {}
    grace = reconcileBotChannelGrace(grace, connected, 10_000)
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, connected, grace, 10_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })

    // Brief poll timeout drops the channel to reconnecting for 22s (within 30s grace).
    grace = reconcileBotChannelGrace(grace, reconnecting, 12_000)
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, reconnecting, grace, 12_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })

    // Still within grace 22s after dropping.
    grace = reconcileBotChannelGrace(grace, reconnecting, 34_000)
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, reconnecting, grace, 34_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })

    // Recovers back to connected -> stays calm with zero flicker to description.
    grace = reconcileBotChannelGrace(grace, connected, 35_000)
    expect(grace['plugin:tg:telegram']).toEqual({ status: 'connected' })
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, connected, grace, 35_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · TG', tone: 'muted' })
  })

  it('preserves the original grace deadline across reconnecting -> connecting retries and falls back once expired', () => {
    const connected = [sampleChannel({ state: 'connected' })]
    const reconnecting = [sampleChannel({ state: 'reconnecting' })]
    const connecting = [sampleChannel({ state: 'connecting' })]

    let grace: BotChannelGraceMap = reconcileBotChannelGrace({}, connected, 1_000)
    // Enters grace at t = 10_000 -> expires at 10_000 + BOT_CHANNEL_RECONNECT_GRACE_MS.
    grace = reconcileBotChannelGrace(grace, reconnecting, 10_000)
    const deadline = 10_000 + BOT_CHANNEL_RECONNECT_GRACE_MS
    expect(grace['plugin:tg:telegram']).toEqual({ status: 'reconnecting', graceUntil: deadline })

    // WebSocket retry switches to `connecting` halfway through; deadline must NOT extend.
    const nextGrace = reconcileBotChannelGrace(grace, connecting, 25_000)
    expect(nextGrace).toBe(grace)
    expect(connectedChannelLabels(botWithDesc, connecting, nextGrace, 25_000)).toEqual(['TG'])

    // Once the grace deadline is reached without recovery, fall back to the Bot description.
    const expiredGrace = reconcileBotChannelGrace(nextGrace, reconnecting, deadline)
    expect(expiredGrace['plugin:tg:telegram']).toBeUndefined()
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, reconnecting, expiredGrace, deadline),
        mockT,
      ),
    ).toEqual({ text: 'Coordinates cross-project work', tone: 'muted' })

    // Further reconnect attempts after expiry do not re-enter grace.
    const laterGrace = reconcileBotChannelGrace(expiredGrace, reconnecting, deadline + 5_000)
    expect(laterGrace['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, reconnecting, laterGrace, deadline + 5_000)).toEqual(
      [],
    )
  })

  it('falls back immediately on error, off, disabled channel, missing settings, or Bot unbind', () => {
    const connected = [sampleChannel({ state: 'connected' })]
    const baseGrace = reconcileBotChannelGrace({}, connected, 10_000)

    const errored = [sampleChannel({ state: 'error', detail: 'Invalid bot token' })]
    const errorGrace = reconcileBotChannelGrace(baseGrace, errored, 11_000)
    expect(errorGrace['plugin:tg:telegram']).toBeUndefined()
    expect(
      botSidebarSubtitle(
        botWithDesc,
        connectedChannelLabels(botWithDesc, errored, errorGrace, 11_000),
        mockT,
      ),
    ).toEqual({ text: 'Coordinates cross-project work', tone: 'muted' })

    const turnedOff = [
      sampleChannel({ state: 'off', config: { ...DEFAULT_BOT_CHANNEL_CONFIG, enabled: false } }),
    ]
    const offGrace = reconcileBotChannelGrace(baseGrace, turnedOff, 11_000)
    expect(offGrace['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, turnedOff, offGrace, 11_000)).toEqual([])

    const missingSettings = [
      sampleChannel({ state: 'reconnecting', missingRequiredSettings: ['botToken'] }),
    ]
    const missingGrace = reconcileBotChannelGrace(baseGrace, missingSettings, 11_000)
    expect(missingGrace['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, missingSettings, missingGrace, 11_000)).toEqual([])

    // Unbinding the channel from this Bot removes its label immediately even while in grace.
    const reconnecting = [sampleChannel({ state: 'reconnecting' })]
    const inGrace = reconcileBotChannelGrace(baseGrace, reconnecting, 11_000)
    const unboundBot = sampleBot({
      description: 'Coordinates cross-project work',
      channels: { 'plugin:tg:telegram': { enabled: false } },
    })
    expect(
      botSidebarSubtitle(
        unboundBot,
        connectedChannelLabels(unboundBot, reconnecting, inGrace, 11_000),
        mockT,
      ),
    ).toEqual({ text: 'Coordinates cross-project work', tone: 'muted' })
  })

  it('does not treat a never-connected channel as active while connecting or reconnecting', () => {
    const initialConnecting = [sampleChannel({ state: 'connecting', connectedAt: null })]
    const grace1 = reconcileBotChannelGrace({}, initialConnecting, 1_000)
    expect(grace1['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, initialConnecting, grace1, 1_000)).toEqual([])

    const initialReconnecting = [sampleChannel({ state: 'reconnecting', connectedAt: null })]
    const grace2 = reconcileBotChannelGrace(grace1, initialReconnecting, 2_000)
    expect(grace2['plugin:tg:telegram']).toBeUndefined()
    expect(connectedChannelLabels(botWithDesc, initialReconnecting, grace2, 2_000)).toEqual([])
  })

  it('keeps other healthy channels visible when one bound channel drops out of grace', () => {
    const multiBot = sampleBot({
      description: 'Coordinates cross-project work',
      channels: {
        'plugin:fs:feishu': { enabled: true },
        'plugin:tg:telegram': { enabled: true },
      },
    })
    const feishu = sampleChannel({
      channelKey: 'plugin:fs:feishu',
      pluginId: 'fs',
      channelId: 'feishu',
      shortLabel: 'Feishu',
      state: 'connected',
    })
    const tgConnected = sampleChannel({ state: 'connected' })
    const tgReconnecting = sampleChannel({ state: 'reconnecting' })

    let grace = reconcileBotChannelGrace({}, [feishu, tgConnected], 10_000)
    grace = reconcileBotChannelGrace(grace, [feishu, tgReconnecting], 12_000)
    expect(
      botSidebarSubtitle(
        multiBot,
        connectedChannelLabels(multiBot, [feishu, tgReconnecting], grace, 12_000),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · Feishu / TG', tone: 'muted' })

    // After TG's grace expires, Feishu remains shown calmly.
    const expiredAt = 12_000 + BOT_CHANNEL_RECONNECT_GRACE_MS
    grace = reconcileBotChannelGrace(grace, [feishu, tgReconnecting], expiredAt)
    expect(
      botSidebarSubtitle(
        multiBot,
        connectedChannelLabels(multiBot, [feishu, tgReconnecting], grace, expiredAt),
        mockT,
      ),
    ).toEqual({ text: 'sidebar.subReady · Feishu', tone: 'muted' })
  })
})

describe('bot sidebar unread indicator and priority (#3473)', () => {
  const source = readFileSync(join(import.meta.dirname, 'bot-group.tsx'), 'utf8')

  it('orders indicator priority as needs_you > running/active work > unread > pending_host > idle', () => {
    // needsYou wins over running, activeCount, unread, and pendingHost.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'needs_you',
          needsYouCount: 2,
          activeCount: 1,
          pendingHostCount: 1,
          unread: true,
        }),
      ),
    ).toEqual({ kind: 'needs_you', count: 2 })

    // Running main turn wins over unread and pendingHost.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'running',
          activeCount: 0,
          pendingHostCount: 1,
          unread: true,
        }),
      ),
    ).toEqual({ kind: 'running', activeCount: 0 })

    // Active dispatched work wins over unread even if status lags behind.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          activeCount: 2,
          pendingHostCount: 1,
          unread: true,
        }),
      ),
    ).toEqual({ kind: 'running', activeCount: 2 })

    // Unseen completed work (main reply or dispatched task) shows unread when not actively viewing.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          pendingHostCount: 1,
          unread: true,
        }),
        { active: false },
      ),
    ).toEqual({ kind: 'unread' })

    // Actively viewing the Bot suppresses the unread dot and falls through cleanly.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          unread: true,
        }),
        { active: true },
      ),
    ).toEqual({ kind: 'idle' })

    // Pending offline host shows when not needs_you, running, or unread.
    expect(
      botSidebarIndicator(
        sampleBot({
          status: 'idle',
          pendingHostCount: 3,
          unread: false,
        }),
      ),
    ).toEqual({ kind: 'pending_host', count: 3 })

    // Calm idle state shows no indicator.
    expect(botSidebarIndicator(sampleBot())).toEqual({ kind: 'idle' })
  })

  it('reuses Kettu native TurnDots for running and native unread blue dot + bold title for unread', () => {
    expect(source).toContain("import { TurnDots } from '@renderer/features/session/turn-dots'")
    expect(source).toContain('<TurnDots phase="working" />')
    expect(source).toContain('size-1.5 rounded-full bg-(--accent)')
    expect(source).toContain("active || unreadEmphasized ? 'font-semibold' : 'font-medium'")
    expect(source).toContain("data-bot-unread={unreadEmphasized ? '' : undefined}")
  })
})
