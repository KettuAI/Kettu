import { describe, expect, it } from 'vitest'
import type { BotView } from './bots'
import { scopedBotIdForHost } from './bot-sidebar-dedupe'
import type { SyncedRemoteBotBackup } from './config-sync'
import enBotsLocale from './locales/en/bots.json'
import enSettingsLocale from './locales/en/settings.json'
import zhBotsLocale from './locales/zh-CN/bots.json'
import zhSettingsLocale from './locales/zh-CN/settings.json'
import {
  collectGlobalSidebarBots,
  GLOBAL_BOTS_GROUP,
  isSidebarBotsMode,
  readSidebarBotsMode,
  reorderGlobalBotOrder,
  resolveActivityExplorerViewOrder,
  resolveGlobalNewBotTarget,
  resolveSidebarBotsPlacement,
  shouldAutoExpandGlobalBotsGroup,
} from './sidebar-bots'

function makeBot(id: string, overrides: Partial<BotView> = {}): BotView {
  return {
    id,
    name: id,
    handle: id.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bot',
    description: '',
    avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
    agentId: 'codex',
    model: null,
    effort: null,
    grants: [],
    limits: {
      maxConcurrent: null,
      maxDaily: null,
      timeLimitMinutes: null,
      maxUnattendedRounds: null,
    },
    paused: false,
    createdAt: 100,
    updatedAt: 200,
    mainSessionId: null,
    chats: [],
    roleMarkdown: '',
    authorizedHosts: [],
    unassignedTargetPolicy: 'ask',
    targetMode: 'local',
    targets: [],
    scope: { level: 'read', web: false },
    status: 'idle',
    unread: false,
    activeCount: 0,
    needsYouCount: 0,
    pendingHostCount: 0,
    todayCount: 0,
    memoryCount: 0,
    lastActivityAt: 200,
    ...overrides,
  }
}

describe('sidebarBots mode validation, placement, and auto-expand', () => {
  it('validates and normalizes persisted sidebarBots values', () => {
    expect(isSidebarBotsMode('byHost')).toBe(true)
    expect(isSidebarBotsMode('global')).toBe(true)
    expect(isSidebarBotsMode('top')).toBe(false)
    expect(isSidebarBotsMode(null)).toBe(false)
    expect(isSidebarBotsMode(undefined)).toBe(false)

    expect(readSidebarBotsMode('global')).toBe('global')
    expect(readSidebarBotsMode('byHost')).toBe('byHost')
    expect(readSidebarBotsMode('invalid')).toBe('byHost')
    expect(readSidebarBotsMode(undefined)).toBe('byHost')
  })

  it('keeps single-host views unchanged and switches multi-host views cleanly', () => {
    expect(resolveSidebarBotsPlacement({ hosts: null, sidebarBots: 'byHost' })).toBe('single')
    expect(resolveSidebarBotsPlacement({ hosts: null, sidebarBots: 'global' })).toBe('single')
    expect(resolveSidebarBotsPlacement({ hosts: [], sidebarBots: 'global' })).toBe('single')
    expect(resolveSidebarBotsPlacement({ hosts: [null], sidebarBots: 'global' })).toBe('single')
    expect(resolveSidebarBotsPlacement({ hosts: ['remote-1'], sidebarBots: 'global' })).toBe(
      'single',
    )

    expect(resolveSidebarBotsPlacement({ hosts: [null, 'remote-1'], sidebarBots: 'byHost' })).toBe(
      'byHost',
    )
    expect(resolveSidebarBotsPlacement({ hosts: [null, 'remote-1'], sidebarBots: 'global' })).toBe(
      'global',
    )
    expect(
      resolveSidebarBotsPlacement({
        hosts: [null, 'remote-1', 'remote-2'],
        sidebarBots: 'global',
      }),
    ).toBe('global')
  })

  it('auto-expands the global Bots group only when switching from byHost to global', () => {
    expect(GLOBAL_BOTS_GROUP).toBe('bots:global')
    expect(shouldAutoExpandGlobalBotsGroup('byHost', 'global')).toBe(true)
    expect(shouldAutoExpandGlobalBotsGroup('global', 'global')).toBe(false)
    expect(shouldAutoExpandGlobalBotsGroup('global', 'byHost')).toBe(false)
    expect(shouldAutoExpandGlobalBotsGroup('byHost', 'byHost')).toBe(false)
  })
})

describe('collectGlobalSidebarBots and cross-host ordering', () => {
  const localA = makeBot('bot-local-a', { createdAt: 300 })
  const localB = makeBot('bot-local-b', { createdAt: 100 })
  const r1Bot = makeBot(scopedBotIdForHost('r1', 'bot-r1'), { createdAt: 50 })
  const r2Bot = makeBot(scopedBotIdForHost('r2', 'bot-r2'), { createdAt: 10 })

  const byId: Record<string, BotView> = {
    [localA.id]: localA,
    [localB.id]: localB,
    [r1Bot.id]: r1Bot,
    [r2Bot.id]: r2Bot,
  }
  const homes: Record<string, string | null> = {
    [localA.id]: null,
    [localB.id]: null,
    [r1Bot.id]: 'r1',
    [r2Bot.id]: 'r2',
  }

  it('defaults to this computer first, then other hosts in host order, even when a remote host is dragged first', () => {
    const entries = collectGlobalSidebarBots({
      hosts: ['r2', null, 'r1'],
      away: [],
      byId,
      homes,
    })

    expect(entries.map((e) => ({ id: e.bot.id, hostId: e.hostId, away: e.away }))).toEqual([
      { id: localB.id, hostId: null, away: false },
      { id: localA.id, hostId: null, away: false },
      { id: r2Bot.id, hostId: 'r2', away: false },
      { id: r1Bot.id, hostId: 'r1', away: false },
    ])
  })

  it('honors per-host botOrder within each host before a global drag order exists', () => {
    const entries = collectGlobalSidebarBots({
      hosts: [null, 'r1', 'r2'],
      away: [],
      byId,
      homes,
      hostBotOrders: {
        'this-computer': [localA.id, localB.id],
      },
    })

    expect(entries.map((e) => e.bot.id)).toEqual([localA.id, localB.id, r1Bot.id, r2Bot.id])
  })

  it('applies separate cross-host globalOrder and appends newly created Bots in default order', () => {
    const entries = collectGlobalSidebarBots({
      hosts: [null, 'r1', 'r2'],
      away: [],
      byId,
      homes,
      globalOrder: [r2Bot.id, localA.id],
    })

    expect(entries.map((e) => e.bot.id)).toEqual([r2Bot.id, localA.id, localB.id, r1Bot.id])
  })

  it('marks Bots on offline hosts as away and synthesizes offline remoteBotBackups across 3 hosts', () => {
    const offlineBackup: SyncedRemoteBotBackup = {
      id: 'bot-offline-backup',
      name: 'Backup Bot',
      handle: 'backup',
      description: 'Runs on sleeping host',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'codex',
      model: null,
      effort: null,
      syncMode: 'single_host',
      homeHostId: 'r2',
      homeHostName: 'Mac Studio',
      homeDeviceId: 'dev-r2',
      updatedAt: 500,
    }
    const entries = collectGlobalSidebarBots({
      hosts: [null, 'r1', 'r2'],
      away: ['r2'],
      byId: {
        [localB.id]: localB,
        [r1Bot.id]: r1Bot,
      },
      homes: {
        [localB.id]: null,
        [r1Bot.id]: 'r1',
      },
      remoteBotBackups: [offlineBackup],
    })

    expect(entries.map((e) => ({ id: e.bot.id, hostId: e.hostId, away: e.away }))).toEqual([
      { id: localB.id, hostId: null, away: false },
      { id: r1Bot.id, hostId: 'r1', away: false },
      { id: scopedBotIdForHost('r2', 'bot-offline-backup'), hostId: 'r2', away: true },
    ])
  })

  it('only merges Bots from currently shown hosts (e.g. online-only filter)', () => {
    const entries = collectGlobalSidebarBots({
      hosts: [null, 'r1'],
      away: ['r2'],
      byId,
      homes,
    })

    expect(entries.map((e) => e.bot.id)).toEqual([localB.id, localA.id, r1Bot.id])
  })
})

describe('reorderGlobalBotOrder', () => {
  it('moves items cleanly in full list and preserves hidden slots when filtered', () => {
    expect(reorderGlobalBotOrder([], ['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b'])

    // While 'b' is hidden (e.g. filtered to online hosts), dragging 'c' before 'a' keeps 'b' in slot 1.
    expect(reorderGlobalBotOrder(['a', 'b', 'c'], ['a', 'c'], 1, 0)).toEqual(['c', 'b', 'a'])

    // Same-index or out-of-range moves are safe no-ops.
    expect(reorderGlobalBotOrder(['a', 'b'], ['a', 'b'], 1, 1)).toEqual(['a', 'b'])
    expect(reorderGlobalBotOrder(['a', 'b'], ['a', 'b'], -1, 0)).toEqual(['a', 'b'])
  })
})

describe('resolveGlobalNewBotTarget', () => {
  it('opens a host picker when 2+ shown hosts are online, else uses the only online host', () => {
    // 2 hosts, both online -> picker
    expect(resolveGlobalNewBotTarget([null, 'r1'], () => true)).toEqual({
      kind: 'pick',
      hostIds: [null, 'r1'],
    })

    // 2 hosts, 1 offline -> direct to only online host
    expect(resolveGlobalNewBotTarget([null, 'r1'], (h) => h === null)).toEqual({
      kind: 'direct',
      hostId: null,
    })

    // 3 hosts, 1 offline, 2 online -> picker with only the 2 online hosts in host order
    expect(resolveGlobalNewBotTarget(['r1', null, 'r2'], (h) => h !== 'r2')).toEqual({
      kind: 'pick',
      hostIds: ['r1', null],
    })

    // 3 hosts, 2 offline, 1 online remote -> direct to that remote host
    expect(resolveGlobalNewBotTarget(['r1', 'r2'], (h) => h === 'r2')).toEqual({
      kind: 'direct',
      hostId: 'r2',
    })

    // 0 online hosts -> none
    expect(resolveGlobalNewBotTarget(['r1', 'r2'], () => false)).toEqual({ kind: 'none' })
  })
})

describe('resolveActivityExplorerViewOrder', () => {
  it('places Bots above Needs you in global mode and below Needs you in byHost mode', () => {
    expect(
      resolveActivityExplorerViewOrder({
        showNeedsYou: true,
        showBots: true,
        showTopPinned: true,
        botsAboveNeedsYou: false,
      }),
    ).toEqual(['needsYou', 'bots', 'pinned', 'projects'])

    expect(
      resolveActivityExplorerViewOrder({
        showNeedsYou: true,
        showBots: true,
        showTopPinned: true,
        botsAboveNeedsYou: true,
      }),
    ).toEqual(['bots', 'needsYou', 'pinned', 'projects'])

    expect(
      resolveActivityExplorerViewOrder({
        showNeedsYou: false,
        showBots: true,
        showTopPinned: false,
        botsAboveNeedsYou: true,
      }),
    ).toEqual(['bots', 'projects'])
  })
})

describe('sidebarBots locale copy parity', () => {
  it('matches approved zh-CN and en labels across settings and bots catalogs', () => {
    expect(zhSettingsLocale.appearance.sidebarBots.name).toBe('Bot 位置')
    expect(zhSettingsLocale.appearance.sidebarBots.byHost).toBe('按电脑')
    expect(zhSettingsLocale.appearance.sidebarBots.global).toBe('全局顶部')

    expect(enSettingsLocale.appearance.sidebarBots.name).toBe('Bot placement')
    expect(enSettingsLocale.appearance.sidebarBots.byHost).toBe('Per computer')
    expect(enSettingsLocale.appearance.sidebarBots.global).toBe('Top of sidebar')

    expect(zhBotsLocale.sidebar.placementLabel).toBe('Bot 位置')
    expect(zhBotsLocale.sidebar.placement).toEqual({ byHost: '按电脑', global: '全局顶部' })

    expect(enBotsLocale.sidebar.placementLabel).toBe('Bot placement')
    expect(enBotsLocale.sidebar.placement).toEqual({
      byHost: 'Per computer',
      global: 'Top of sidebar',
    })
  })
})
