// Unit tests for BotsStore RPC forwarding, including structured attachment content on sendMain (#3221).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_BOT_CHANNEL_CONFIG,
  DEFAULT_BOT_LIMITS,
  type BotChannelView,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import type { UserContent } from '@shared/thread'

const { hostMock } = vi.hoisted(() => ({
  hostMock: vi.fn<(method: string, params: unknown) => Promise<unknown>>(),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params: unknown) => hostMock(method, params),
  hostAt: (_hostId: string | null, method: string, params: unknown) => hostMock(method, params),
  botHost: () => null,
  learnBotHost: () => true,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { BOT_CHANNEL_RECONNECT_GRACE_MS, normalizeBotView, useBotsStore } from './bots'
import { shownBotId } from './view'

function makeChannel(overrides: Partial<BotChannelView> = {}): BotChannelView {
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
    config: { ...DEFAULT_BOT_CHANNEL_CONFIG, enabled: true, defaultBotId: 'bot-store-1' },
    state: 'connected',
    detail: '@demo_bot',
    connectedAt: 1_000,
    pairingCode: null,
    ...overrides,
  }
}

function makeBot(overrides: Partial<BotView> = {}): BotView {
  return {
    id: 'bot-store-1',
    name: 'Release Bot',
    handle: 'release',
    description: 'Handles releases',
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

describe('useBotsStore.sendMain (#3221)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    useBotsStore.setState({ byId: {}, requestsById: {}, channels: [], targets: [], avatars: {} })
  })

  it('forwards structured UserContent attachments to bots.sendMain and stores the updated BotView', async () => {
    const updatedBot = makeBot({ mainSessionId: 'sess-main-1' })
    hostMock.mockResolvedValueOnce({ sessionId: 'sess-main-1', bot: updatedBot })

    const content: UserContent[] = [
      { type: 'text', text: 'Check this screenshot' },
      {
        type: 'ref',
        ref: {
          kind: 'attachment',
          attachment: {
            id: 'att-1',
            type: 'image',
            name: 'Image 1',
            uri: null,
            mimeType: 'image/png',
            size: 1024,
            sent: null,
            thumb: 'data:image/png;base64,AAAA',
            blob: null,
          },
        },
      },
    ]

    const result = await useBotsStore
      .getState()
      .sendMain('bot-store-1', 'Check this screenshot', { content })

    expect(hostMock).toHaveBeenCalledWith('bots.sendMain', {
      botId: 'bot-store-1',
      text: 'Check this screenshot',
      content,
    })
    expect(result).toEqual({ sessionId: 'sess-main-1', bot: updatedBot })
    expect(useBotsStore.getState().byId['bot-store-1']?.mainSessionId).toBe('sess-main-1')
  })

  it('omits content when not provided for plain-text sendMain callers', async () => {
    const updatedBot = makeBot({ mainSessionId: 'sess-main-2' })
    hostMock.mockResolvedValueOnce({ sessionId: 'sess-main-2', bot: updatedBot })

    await useBotsStore.getState().sendMain('bot-store-1', 'Hello')

    expect(hostMock).toHaveBeenCalledWith('bots.sendMain', {
      botId: 'bot-store-1',
      text: 'Hello',
    })
  })
})

describe('useBotsStore channel reconnect grace (#3475)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'))
    hostMock.mockReset()
    useBotsStore.getState().receiveChannels([])
  })

  afterEach(() => {
    useBotsStore.getState().receiveChannels([])
    vi.useRealTimers()
  })

  it('holds grace across brief reconnects and clears the timer when the channel recovers', () => {
    const store = useBotsStore.getState()
    store.receiveChannels([makeChannel({ state: 'connected' })])
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']).toEqual({
      status: 'connected',
    })

    // Channel briefly enters reconnecting.
    store.receiveChannels([makeChannel({ state: 'reconnecting', detail: 'timeout' })])
    const startGrace = useBotsStore.getState().channelGrace['plugin:tg:telegram']
    expect(startGrace?.status).toBe('reconnecting')

    // Still within grace after 20s.
    vi.advanceTimersByTime(20_000)
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']?.status).toBe('reconnecting')

    // Recovers before deadline -> back to connected and stays connected past the old deadline.
    store.receiveChannels([makeChannel({ state: 'connected' })])
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']).toEqual({
      status: 'connected',
    })

    vi.advanceTimersByTime(BOT_CHANNEL_RECONNECT_GRACE_MS)
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']).toEqual({
      status: 'connected',
    })
  })

  it('automatically expires grace after the window elapses without requiring another event', () => {
    const store = useBotsStore.getState()
    store.receiveChannels([makeChannel({ state: 'connected' })])
    store.receiveChannels([makeChannel({ state: 'reconnecting' })])

    // Transitioning to `connecting` mid-retry must not push out the expiry timer.
    vi.advanceTimersByTime(10_000)
    store.receiveChannels([makeChannel({ state: 'connecting' })])

    vi.advanceTimersByTime(BOT_CHANNEL_RECONNECT_GRACE_MS - 10_001)
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']?.status).toBe('reconnecting')

    vi.advanceTimersByTime(1)
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']).toBeUndefined()
  })

  it('schedules staggered grace expiries independently across multiple channels', () => {
    const store = useBotsStore.getState()
    const tg = makeChannel({
      channelKey: 'plugin:tg:telegram',
      shortLabel: 'TG',
      state: 'connected',
    })
    const fs = makeChannel({ channelKey: 'plugin:fs:feishu', shortLabel: 'FS', state: 'connected' })
    store.receiveChannels([tg, fs])

    // TG drops at t = 0.
    store.receiveChannels([{ ...tg, state: 'reconnecting' }, fs])

    // FS drops at t = 10s.
    vi.advanceTimersByTime(10_000)
    store.receiveChannels([
      { ...tg, state: 'reconnecting' },
      { ...fs, state: 'reconnecting' },
    ])

    // At t = 30s, TG expires while FS still has 10s left.
    vi.advanceTimersByTime(BOT_CHANNEL_RECONNECT_GRACE_MS - 10_000)
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']).toBeUndefined()
    expect(useBotsStore.getState().channelGrace['plugin:fs:feishu']?.status).toBe('reconnecting')

    // At t = 40s, FS expires as well.
    vi.advanceTimersByTime(10_000)
    expect(useBotsStore.getState().channelGrace['plugin:fs:feishu']).toBeUndefined()
  })

  it('clears grace immediately on error or off and preserves active grace across load()', async () => {
    const store = useBotsStore.getState()
    store.receiveChannels([makeChannel({ state: 'connected' })])
    store.receiveChannels([makeChannel({ state: 'reconnecting' })])

    // Re-loading the snapshot during a transient reconnect keeps the existing grace window.
    hostMock.mockResolvedValueOnce({
      bots: [],
      requests: [],
      channels: [makeChannel({ state: 'reconnecting' })],
    })
    await store.load()
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']?.status).toBe('reconnecting')

    // A genuine error clears grace right away.
    store.receiveChannels([makeChannel({ state: 'error', detail: '401 Unauthorized' })])
    expect(useBotsStore.getState().channelGrace['plugin:tg:telegram']).toBeUndefined()
  })
})

describe('useBotsStore unread state and shownBotId (#3473)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    useBotsStore.setState({ byId: {}, requestsById: {}, channels: [], targets: [], avatars: {} })
  })

  it('optimistically clears unread locally and avoids redundant updates when already read', () => {
    const bot = makeBot({ id: 'bot-unread-1', unread: true })
    useBotsStore.getState().receiveBot(bot)
    expect(useBotsStore.getState().byId['bot-unread-1']?.unread).toBe(true)

    useBotsStore.getState().clearUnreadLocal('bot-unread-1')
    expect(useBotsStore.getState().byId['bot-unread-1']?.unread).toBe(false)

    // Calling clearUnreadLocal again on an already-read Bot keeps the same byId reference.
    const byIdBefore = useBotsStore.getState().byId
    useBotsStore.getState().clearUnreadLocal('bot-unread-1')
    useBotsStore.getState().clearUnreadLocal('bot-missing')
    expect(useBotsStore.getState().byId).toBe(byIdBefore)
  })

  it('identifies the actively viewed Bot workbench via shownBotId while excluding settings and bot-edit views', () => {
    const closedSettings = { open: false, section: null, item: null }
    const openSettings = { open: true, section: null, item: null }

    expect(shownBotId({ main: { kind: 'bot', botId: 'bot-1' }, settings: closedSettings })).toBe(
      'bot-1',
    )
    expect(shownBotId({ main: { kind: 'bot', botId: 'bot-1' }, settings: openSettings })).toBeNull()
    expect(
      shownBotId({ main: { kind: 'bot-edit', botId: 'bot-1' }, settings: closedSettings }),
    ).toBeNull()
    expect(
      shownBotId({
        main: { kind: 'session', sessionId: 'sess-1' },
        settings: closedSettings,
      }),
    ).toBeNull()
  })
})

describe('useBotsStore pendingMain first-message feedback (#3736)', () => {
  beforeEach(() => {
    hostMock.mockReset()
    useBotsStore.setState({
      byId: {},
      homes: {},
      requestsById: {},
      channels: [],
      targets: [],
      avatars: {},
      pendingMain: {},
    })
  })

  it('tracks pendingMain while the first message opens a main session and clears it on success or failure', async () => {
    const bot = makeBot({ id: 'bot-first-1', mainSessionId: null })
    useBotsStore.getState().receiveBot(bot)

    let resolveSend!: (value: { sessionId: string; bot: ReturnType<typeof makeBot> }) => void
    hostMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve
        }),
    )

    const sendPromise = useBotsStore.getState().sendMain(bot.id, 'Start triage', {
      content: [{ type: 'text', text: 'Start triage' }],
    })

    // Immediately visible so navigating away and returning still shows starting feedback.
    const pending = useBotsStore.getState().pendingMain[bot.id]
    expect(pending?.content).toEqual([{ type: 'text', text: 'Start triage' }])
    expect(typeof pending?.startedAt).toBe('number')

    resolveSend({
      sessionId: 'main-1',
      bot: makeBot({ id: bot.id, mainSessionId: 'main-1' }),
    })
    await sendPromise

    expect(useBotsStore.getState().pendingMain[bot.id]).toBeUndefined()
    expect(useBotsStore.getState().byId[bot.id]?.mainSessionId).toBe('main-1')

    // Sending again after mainSessionId exists does not set pendingMain.
    hostMock.mockResolvedValueOnce({
      sessionId: 'main-1',
      bot: makeBot({ id: bot.id, mainSessionId: 'main-1' }),
    })
    const followUp = useBotsStore.getState().sendMain(bot.id, 'Second message')
    expect(useBotsStore.getState().pendingMain[bot.id]).toBeUndefined()
    await followUp

    // Failure on a fresh Bot also clears pendingMain cleanly.
    const failingBot = makeBot({ id: 'bot-first-2', mainSessionId: null })
    useBotsStore.getState().receiveBot(failingBot)
    hostMock.mockRejectedValueOnce(new Error('Agent unavailable'))
    await expect(useBotsStore.getState().sendMain(failingBot.id, 'Hello')).rejects.toThrow(
      'Agent unavailable',
    )
    expect(useBotsStore.getState().pendingMain[failingBot.id]).toBeUndefined()
  })
})

describe('normalizeBotView & legacy remote Bot payload resilience', () => {
  beforeEach(() => {
    hostMock.mockReset()
    useBotsStore.setState({
      byId: {},
      homes: {},
      requestsById: {},
      channels: [],
      targets: [],
      avatars: {},
      pendingMain: {},
    })
  })

  it('returns already-normalized BotView payloads by the same reference', () => {
    const bot = makeBot()
    expect(normalizeBotView(bot)).toBe(bot)
  })

  it('derives grants and fills defaults for pre-grants legacy remote BotView payloads', async () => {
    const legacyRaw = {
      id: 'bot-legacy-1',
      name: 'Legacy Remote',
      handle: 'legacy',
      // Simulate an older remote daemon missing grants, description, roleMarkdown, and limits,
      // and sending a pre-origami avatar preset id.
      description: undefined,
      roleMarkdown: undefined,
      avatar: { kind: 'preset', preset: 'architect', palette: 'indigo' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      grants: undefined,
      authorizedHosts: [
        {
          hostId: null,
          projectMode: 'selected_projects',
          projects: [{ path: '/work/app', name: 'app' }],
        },
      ],
      unassignedTargetPolicy: 'ask',
      targetMode: 'selected',
      targets: [{ hostId: null, projectPath: '/work/app', projectName: 'app' }],
      scope: { level: 'commands', web: true },
      limits: undefined,
      paused: false,
      mainSessionId: null,
      createdAt: 10,
      updatedAt: 20,
      status: 'idle',
      unread: false,
      activeCount: 0,
      needsYouCount: 0,
      pendingHostCount: 0,
      todayCount: 0,
      memoryCount: 0,
      lastActivityAt: null,
    } as unknown as BotView

    hostMock.mockResolvedValueOnce({ bots: [legacyRaw], requests: [], channels: [] })
    await useBotsStore.getState().load('remote-host-1')

    const stored = useBotsStore.getState().byId['bot-legacy-1']
    expect(stored).toBeDefined()
    expect(stored?.description).toBe('')
    expect(stored?.roleMarkdown).toBe('')
    expect(stored?.avatar).toEqual({ kind: 'preset', preset: 'fox', palette: 'indigo' })
    expect(stored?.limits).toEqual(DEFAULT_BOT_LIMITS)
    expect(stored?.grants).toEqual([
      { kind: 'project', hostId: null, path: '/work/app', name: 'app', level: 'commands' },
    ])
  })

  it('falls back safely when receiveBot receives corrupt avatar or full-access legacy BotView', () => {
    const broken = {
      ...makeBot({ id: 'bot-legacy-2', ownerPermissionMode: 'full-access' }),
      grants: undefined,
      avatar: { kind: 'preset', preset: 'unknown-future-animal', palette: 'invalid-palette' },
      limits: { maxConcurrent: -5 },
      mainSessionId: '',
    } as unknown as BotView

    useBotsStore.getState().receiveBot(broken, 'remote-host-2')
    const stored = useBotsStore.getState().byId['bot-legacy-2']
    expect(stored?.avatar).toEqual({ kind: 'preset', preset: 'fox', palette: 'fox' })
    expect(stored?.limits).toEqual({ ...DEFAULT_BOT_LIMITS, maxConcurrent: 1 })
    expect(stored?.mainSessionId).toBeNull()
    expect(stored?.grants).toEqual([{ kind: 'computer', hostId: null, level: 'full' }])
  })
})

describe('useBotsStore.archiveRequests & unarchiveRequests', () => {
  beforeEach(() => {
    hostMock.mockReset()
    useBotsStore.setState({ byId: {}, homes: {}, requestsById: {}, syncedAt: {} })
  })

  it('archives and restores requests in place without reloading the whole list', async () => {
    const req: BotRequest = {
      id: 'req-fail-1',
      botId: 'bot-store-1',
      title: 'Sync downloads',
      prompt: 'Sync downloads',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Studio Mac',
      targetPlatform: 'darwin',
      projectPath: '/work/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: false,
      branch: null,
      sessionId: 'work-1',
      status: 'failed',
      summary: null,
      error: "You've hit your usage limit.",
      dedupKey: null,
      createdAt: 100,
      updatedAt: 200,
      startedAt: 110,
      endedAt: 200,
      archivedAt: null,
    }
    useBotsStore.getState().receiveRequest(req, null)

    hostMock.mockResolvedValueOnce({ requests: [{ ...req, archivedAt: 500 }] })
    const archived = await useBotsStore.getState().archiveRequests('bot-store-1', ['req-fail-1'])
    expect(hostMock).toHaveBeenCalledWith('bots.archiveRequests', { requestIds: ['req-fail-1'] })
    expect(archived).toHaveLength(1)
    expect(useBotsStore.getState().requestsById['req-fail-1']?.archivedAt).toBe(500)

    hostMock.mockResolvedValueOnce({ requests: [{ ...req, archivedAt: null }] })
    const restored = await useBotsStore.getState().unarchiveRequests('bot-store-1', ['req-fail-1'])
    expect(hostMock).toHaveBeenCalledWith('bots.unarchiveRequests', { requestIds: ['req-fail-1'] })
    expect(restored).toHaveLength(1)
    expect(useBotsStore.getState().requestsById['req-fail-1']?.archivedAt).toBeNull()

    // Empty lists short-circuit without making an RPC call.
    hostMock.mockClear()
    expect(await useBotsStore.getState().archiveRequests('bot-store-1', [])).toEqual([])
    expect(await useBotsStore.getState().unarchiveRequests('bot-store-1', [])).toEqual([])
    expect(await useBotsStore.getState().cleanupRequests('bot-store-1', [])).toEqual([])
    expect(hostMock).not.toHaveBeenCalled()
  })

  it('通过 bots.cleanupRequests 一站式清理任务并同步本地状态', async () => {
    const req: BotRequest = {
      id: 'req-clean-1',
      botId: 'bot-store-1',
      title: 'Fix webhook 502',
      prompt: 'Fix webhook 502',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Studio Mac',
      targetPlatform: 'darwin',
      projectPath: '/work/app',
      projectName: 'app',
      agentId: 'claude-code',
      model: null,
      scope: { level: 'commands', web: true },
      worktree: true,
      branch: 'bot/fix-502',
      sessionId: 'work-clean-1',
      status: 'running',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: 100,
      updatedAt: 200,
      startedAt: 110,
      endedAt: null,
      archivedAt: null,
    }
    useBotsStore.getState().receiveRequest(req, null)

    const cleanedReq: BotRequest = {
      ...req,
      status: 'cancelled',
      endedAt: 600,
      archivedAt: 600,
    }
    hostMock.mockResolvedValueOnce({ requests: [cleanedReq] })
    const cleaned = await useBotsStore.getState().cleanupRequests('bot-store-1', ['req-clean-1'])
    expect(hostMock).toHaveBeenCalledWith('bots.cleanupRequests', {
      requestIds: ['req-clean-1'],
    })
    expect(cleaned).toEqual([cleanedReq])
    expect(useBotsStore.getState().requestsById['req-clean-1']).toEqual(cleanedReq)
  })
})
