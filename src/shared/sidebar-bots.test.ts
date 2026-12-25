import { describe, expect, it } from 'vitest'
import type { SessionSummary } from './agent-host'
import type { BotRequest, BotView } from './bots'
import { scopedBotIdForHost } from './bot-sidebar-dedupe'
import type { SyncedRemoteBotBackup } from './config-sync'
import {
  collectGlobalSidebarBots,
  filterVisibleBots,
  pausedBotStaysVisible,
  reorderGlobalBotOrder,
  resolveGlobalNewBotTarget,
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

    // Even when no custom drag order existed yet, dragging visible Bots while a paused Bot is
    // hidden preserves the hidden Bot's slot from seedOrder.
    expect(reorderGlobalBotOrder([], ['a', 'c'], 1, 0, ['a', 'b', 'c'])).toEqual(['c', 'b', 'a'])

    // A previously stored partial order plus a newly created hidden Bot still keeps every hidden
    // Bot in place when visible Bots are reordered.
    expect(reorderGlobalBotOrder(['a', 'c'], ['a', 'c'], 0, 1, ['a', 'c', 'b'])).toEqual([
      'c',
      'a',
      'b',
    ])
  })
})

function makeRequest(id: string, botId: string, overrides: Partial<BotRequest> = {}): BotRequest {
  return {
    id,
    botId,
    title: id,
    prompt: 'do work',
    status: 'delivered',
    source: { kind: 'main', sessionId: 'main-s1' },
    sessionId: 'work-s1',
    targetHostId: null,
    targetHostName: 'This Mac',
    targetPlatform: 'darwin',
    projectPath: '/work/repo',
    projectName: 'repo',
    agentId: 'codex',
    model: null,
    effort: null,
    scope: { level: 'read', web: false },
    worktree: false,
    branch: null,
    summary: null,
    error: null,
    dedupKey: null,
    createdAt: 100,
    updatedAt: 200,
    startedAt: null,
    endedAt: null,
    archivedAt: null,
    ...overrides,
  }
}

describe('pausedBotStaysVisible and filterVisibleBots', () => {
  it('hides idle paused Bots only when hidePaused is on and counts hidden Bots accurately', () => {
    const active = makeBot('active', { createdAt: 100, paused: false, status: 'idle' })
    const pausedIdle = makeBot('paused-idle', { createdAt: 200, paused: true, status: 'paused' })
    const pausedNeeds = makeBot('paused-needs', {
      createdAt: 300,
      paused: true,
      status: 'needs_you',
      needsYouCount: 1,
    })
    const pausedFinishing = makeBot('paused-finishing', {
      createdAt: 400,
      paused: true,
      status: 'running',
      activeCount: 1,
    })
    const pausedSecond = makeBot('paused-second', {
      createdAt: 500,
      paused: true,
      status: 'paused',
    })

    const entries = [active, pausedIdle, pausedNeeds, pausedFinishing, pausedSecond].map((bot) => ({
      bot,
    }))

    // Off by default: everything stays visible, hiddenCount is 0.
    const off = filterVisibleBots(entries, { hidePaused: false })
    expect(off.visible.map((e) => e.bot.id)).toEqual([
      'active',
      'paused-idle',
      'paused-needs',
      'paused-finishing',
      'paused-second',
    ])
    expect(off.hidden).toEqual([])
    expect(off.hiddenCount).toBe(0)

    // On: idle paused Bots hide; waiting and finishing paused Bots stay visible.
    const on = filterVisibleBots(entries, { hidePaused: true })
    expect(on.visible.map((e) => e.bot.id)).toEqual(['active', 'paused-needs', 'paused-finishing'])
    expect(on.hidden.map((e) => e.bot.id)).toEqual(['paused-idle', 'paused-second'])
    expect(on.hiddenCount).toBe(2)

    // Resuming a hidden Bot returns it to its original slot because hiding never mutates order.
    const resumedEntries = entries.map((e) =>
      e.bot.id === 'paused-idle'
        ? { bot: { ...e.bot, paused: false, status: 'idle' as const } }
        : e,
    )
    const afterResume = filterVisibleBots(resumedEntries, { hidePaused: true })
    expect(afterResume.visible.map((e) => e.bot.id)).toEqual([
      'active',
      'paused-idle',
      'paused-needs',
      'paused-finishing',
    ])
    expect(afterResume.hiddenCount).toBe(1)
  })

  it('keeps a paused Bot visible for every existing waiting or unfinished signal', () => {
    const base = makeBot('p', { paused: true, status: 'paused' })
    expect(pausedBotStaysVisible(base)).toBe(false)

    // Host-level waiting / finishing signals
    expect(pausedBotStaysVisible({ ...base, needsYouCount: 1 })).toBe(true)
    expect(pausedBotStaysVisible({ ...base, status: 'needs_you' })).toBe(true)
    expect(pausedBotStaysVisible({ ...base, activeCount: 1 })).toBe(true)
    expect(pausedBotStaysVisible({ ...base, status: 'running' })).toBe(true)
    expect(pausedBotStaysVisible({ ...base, pendingHostCount: 1 })).toBe(true)
    expect(
      pausedBotStaysVisible({
        ...base,
        grantAsks: [
          {
            entryId: 'g1',
            sessionId: 's1',
            kind: 'target',
            title: 'Access repo',
            expiresAt: 999,
          } as never,
        ],
      }),
    ).toBe(true)
    expect(
      pausedBotStaysVisible({
        ...base,
        channelReplies: [
          { id: 'r1', channelKey: 'tg', chatId: 'c1', sessionId: 's1', createdAt: 1 } as never,
        ],
      }),
    ).toBe(true)

    // Client-side live waiting / finishing state from resolveBotLiveSidebarState
    expect(
      pausedBotStaysVisible(base, { live: { liveWaitingCount: 1, liveWorkingCount: 0 } }),
    ).toBe(true)
    expect(
      pausedBotStaysVisible(base, { live: { liveWaitingCount: 0, liveWorkingCount: 1 } }),
    ).toBe(true)

    // Live work summaries waiting directly on the user
    const waitingWork = {
      id: 'w1',
      archivedAt: null,
      directPermissionCount: 1,
    } as unknown as SessionSummary
    expect(pausedBotStaysVisible(base, { workSummaries: [waitingWork] })).toBe(true)

    // Live active requests (running, queued, waiting_host, waiting_user, or delivered awaiting review)
    expect(
      pausedBotStaysVisible(base, {
        requests: [makeRequest('r-run', 'p', { status: 'running' })],
      }),
    ).toBe(true)
    expect(
      pausedBotStaysVisible(base, {
        requests: [makeRequest('r-wait', 'p', { status: 'waiting_user' })],
      }),
    ).toBe(true)
    expect(
      pausedBotStaysVisible(base, {
        requests: [makeRequest('r-host', 'p', { status: 'waiting_host' })],
      }),
    ).toBe(true)
    expect(
      pausedBotStaysVisible(base, {
        requests: [
          makeRequest('r-deliv', 'p', {
            status: 'delivered',
            delivery: {
              summary: 'Done',
              checks: [],
              rule: null,
              steps: [],
              state: 'waiting_user',
            } as never,
          }),
        ],
      }),
    ).toBe(true)
    // Archived or superseded requests do not keep a paused Bot visible.
    expect(
      pausedBotStaysVisible(base, {
        requests: [
          makeRequest('r-arch', 'p', { status: 'running', archivedAt: 500 }),
          makeRequest('r-sup', 'p', { status: 'running', supersededBy: 'r2' }),
          makeRequest('r-done', 'p', { status: 'delivered' }),
        ],
      }),
    ).toBe(false)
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
