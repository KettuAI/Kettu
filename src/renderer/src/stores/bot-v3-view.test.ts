import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotSpaceList, BotView } from '@shared/bots'
import type { MemoryEntry } from '@shared/memory'
import { refreshBotMemory, useBotMemoryStore } from '@renderer/features/bots/bot-memory-store'
import { refreshSpace, useSpaceStore } from '@renderer/features/bots/bot-space-store'
import { createLayout, resolveSplitShownPanes, splitAt } from '@renderer/features/split/layout'
import {
  activeBotPanel,
  botPanelWidth,
  botPanelWidthBounds,
  closeBotMemoryDoc,
  DEFAULT_BOT_PANEL_WIDTH,
  estimateBotSheetWidth,
  MAX_BOT_PANEL_WIDTH,
  MIN_BOT_PANEL_WIDTH,
  openBotColumn,
  openBotMemoryDoc,
  openBotTask,
  resetBotPanelWidth,
  resolveBotSheetLayout,
  sameBotSheetLayout,
  setBotPanelOpen,
  setBotPanelOverlay,
  setBotPanelView,
  setBotPanelWidth,
  useBotPanelStore,
} from './bot-panel'
import {
  botEmptyStartKey,
  isDefaultBotEmptyStart,
  resolveBotEmptyStart,
  useBotsStore,
} from './bots'
import {
  botPanel,
  closeBotManage,
  hasSessionSidePanel,
  normalizeBotManagePage,
  openBot,
  openBotManage,
  setBotPagePanel,
  toggleTerminal,
  useViewStore,
} from './view'

describe('Bot column & view store invariants', () => {
  beforeEach(() => {
    // Node test environment has no localStorage; silence expected storage write warnings.
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useViewStore.setState({
      main: { kind: 'launch' },
      botManage: null,
      botPagePanel: null,
      sidePane: {},
      sideLast: {},
      sideTabs: {},
      sideOrder: {},
      terminalPlacement: 'side',
      bottomTerminalOpen: {},
      floatingBoardOpen: {},
    })
    useBotsStore.setState({
      byId: {},
      chatShown: {},
      emptyStart: {},
    })
    useBotPanelStore.setState({
      closed: {},
      view: {},
      widths: {},
      width: DEFAULT_BOT_PANEL_WIDTH,
      overlay: null,
      focus: null,
      record: null,
      memoryDoc: null,
    })
    useBotMemoryStore.setState({ entries: {} })
    useSpaceStore.setState({ lists: {} })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes legacy 5-tab settings keys onto the 4-tab settings center', () => {
    expect(normalizeBotManagePage('role')).toBe('brain')
    expect(normalizeBotManagePage('resources')).toBe('access')
    expect(normalizeBotManagePage('collab')).toBe('triggers')
    expect(normalizeBotManagePage('entries')).toBe('triggers')
    expect(normalizeBotManagePage('advanced')).toBe('system')

    expect(normalizeBotManagePage('brain')).toBe('brain')
    expect(normalizeBotManagePage('access')).toBe('access')
    expect(normalizeBotManagePage('triggers')).toBe('triggers')
    expect(normalizeBotManagePage('system')).toBe('system')

    openBotManage('bot-1', 'collab')
    expect(useViewStore.getState().botManage).toEqual({ botId: 'bot-1', page: 'triggers' })
    closeBotManage()
    expect(useViewStore.getState().botManage).toBeNull()
  })

  it('remembers open state, active section, and clamped width independently per Bot', () => {
    expect(botPanelWidth(useBotPanelStore.getState(), 'bot-1')).toBe(DEFAULT_BOT_PANEL_WIDTH)
    expect(useBotPanelStore.getState().closed['bot-1']).toBeUndefined()

    setBotPanelOpen('bot-1', false)
    setBotPanelView('bot-1', 'memory')
    setBotPanelWidth('bot-1', 480)

    setBotPanelView('bot-2', 'space')
    setBotPanelWidth('bot-2', 200)

    const s1 = useBotPanelStore.getState()
    expect(s1.closed['bot-1']).toBe(true)
    expect(s1.closed['bot-2']).toBeUndefined()
    expect(s1.view['bot-1']).toBe('memory')
    expect(s1.view['bot-2']).toBe('space')
    expect(botPanelWidth(s1, 'bot-1')).toBe(480)
    expect(botPanelWidth(s1, 'bot-2')).toBe(MIN_BOT_PANEL_WIDTH)

    setBotPanelWidth('bot-2', 999)
    expect(botPanelWidth(useBotPanelStore.getState(), 'bot-2')).toBe(MAX_BOT_PANEL_WIDTH)

    resetBotPanelWidth('bot-1')
    expect(botPanelWidth(useBotPanelStore.getState(), 'bot-1')).toBe(DEFAULT_BOT_PANEL_WIDTH)
    expect(botPanelWidth(useBotPanelStore.getState(), 'bot-2')).toBe(MAX_BOT_PANEL_WIDTH)

    // Bounds reserve at least 560 px for chat while clamping the column to 320-560 px.
    expect(botPanelWidthBounds(1200)).toEqual({ min: 320, max: 560 })
    expect(botPanelWidthBounds(1000)).toEqual({ min: 320, max: 440 })
  })

  it('openBotColumn opens docked or floating column, switches section, and dismisses overlays', () => {
    setBotPanelOpen('bot-2', false)
    openBotManage('bot-2', 'access')

    openBotColumn('bot-2', 'space')

    const s = useBotPanelStore.getState()
    expect(useViewStore.getState().botManage).toBeNull()
    expect(s.closed['bot-2']).toBeUndefined()
    expect(s.overlay).toBe('bot-2')
    expect(s.view['bot-2']).toBe('space')

    setBotPanelOverlay('bot-2', false)
    expect(useBotPanelStore.getState().overlay).toBeNull()
  })

  it('openBotTask opens the Bot column on Tasks and dismisses competing views without SidePanelArea', () => {
    openBotMemoryDoc({ botId: 'bot-3', mode: 'edit', entryId: 'mem-1', from: 'chat' })
    expect(useBotPanelStore.getState().memoryDoc).toEqual({
      botId: 'bot-3',
      mode: 'edit',
      entryId: 'mem-1',
      from: 'chat',
    })

    setBotPanelOpen('bot-3', false)
    setBotPanelView('bot-3', 'space')
    openBotManage('bot-3', 'brain')
    openBotTask('bot-3', 'request', 'req-42')

    const s = useBotPanelStore.getState()
    expect(useViewStore.getState().botManage).toBeNull()
    expect(s.memoryDoc).toBeNull()
    expect(s.closed['bot-3']).toBeUndefined()
    expect(s.overlay).toBe('bot-3')
    expect(s.view['bot-3']).toBe('tasks')
    expect(s.focus).toEqual({
      botId: 'bot-3',
      kind: 'request',
      id: 'req-42',
    })
    expect(useViewStore.getState().sidePane[botPanel('bot-3')]).toBeUndefined()

    closeBotMemoryDoc()
    expect(useBotPanelStore.getState().memoryDoc).toBeNull()
  })

  it('resolves activeBotPanel to the shown topic and docks Bot terminals at the bottom', () => {
    useBotsStore.setState({
      byId: {
        'bot-4': {
          id: 'bot-4',
          mainSessionId: 'sess-main-4',
          chats: [
            { id: 'main', sessionId: 'sess-main-4', title: 'Main chat', archived: false },
            { id: 'topic-2', sessionId: 'sess-topic-4', title: 'Topic', archived: false },
          ],
        } as never,
      },
      chatShown: { 'bot-4': 'topic-2' },
    })

    expect(activeBotPanel('bot-4')).toBe('sess-topic-4')

    const panel = activeBotPanel('bot-4')
    openBot('bot-4')
    useViewStore.setState({ botPagePanel: { botId: 'bot-4', panel } })

    expect(hasSessionSidePanel(panel)).toBe(false)

    // Even when global terminalPlacement is 'side', Bot pages dock terminals at the bottom.
    toggleTerminal(panel, true)
    expect(useViewStore.getState().bottomTerminalOpen[panel]).toBe(true)
    expect(useViewStore.getState().sidePane[panel]).toBeUndefined()

    toggleTerminal(panel, false)
    expect(useViewStore.getState().bottomTerminalOpen[panel]).toBeUndefined()

    openBotTask('bot-4', 'request', 'req-99')
    expect(useBotPanelStore.getState().focus).toEqual({
      botId: 'bot-4',
      kind: 'request',
      id: 'req-99',
    })
    expect(useViewStore.getState().sidePane[panel]).toBeUndefined()
  })

  it('caches Bot memory entries per Bot and deduplicates concurrent refreshes', async () => {
    let resolveFirst!: (entries: MemoryEntry[]) => void
    const firstBatch = new Promise<MemoryEntry[]>((resolve) => {
      resolveFirst = resolve
    })
    const fetcher = vi.fn().mockReturnValueOnce(firstBatch)

    const p1 = refreshBotMemory('bot-mem', fetcher)
    const p2 = refreshBotMemory('bot-mem', fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledWith({ layer: 'bot', botId: 'bot-mem' })

    const entry: MemoryEntry = {
      id: 'rule-1',
      title: 'Keep dev green',
      description: 'Wait for CI before merging to dev.',
      body: 'Always watch checks first.',
      createdAt: 100,
      updatedAt: 200,
      source: { agentId: null, sessionId: null },
    }
    resolveFirst([entry])
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual([entry])
    expect(r2).toEqual([entry])
    expect(useBotMemoryStore.getState().entries['bot-mem']).toEqual([entry])

    // 失败请求结束后应释放去重槽位，不覆盖已有缓存，并允许后续重试刷新。
    const failing = vi.fn().mockRejectedValueOnce(new Error('network blip'))
    await expect(refreshBotMemory('bot-mem', failing)).rejects.toThrow('network blip')
    expect(useBotMemoryStore.getState().entries['bot-mem']).toEqual([entry])

    const updated: MemoryEntry = { ...entry, updatedAt: 300 }
    const retry = vi.fn().mockResolvedValueOnce([updated])
    await refreshBotMemory('bot-mem', retry)
    expect(retry).toHaveBeenCalledTimes(1)
    expect(useBotMemoryStore.getState().entries['bot-mem']).toEqual([updated])
  })

  it('持久化空对话起始模型与权限模式并在发送、归档、删除及 Bot 移除后精准清理 (#4668)', () => {
    const makeBot = (overrides: Partial<BotView> = {}): BotView =>
      ({
        id: 'bot-draft',
        name: 'Research Bot',
        handle: 'research',
        description: '',
        avatar: 'sparkles',
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
        paused: false,
        mainSessionId: null,
        chats: [
          {
            id: 'chat-main',
            kind: 'main',
            title: 'Main',
            sessionId: null,
            archived: false,
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: 'chat-side',
            kind: 'user',
            title: 'Side',
            sessionId: null,
            archived: false,
            createdAt: 200,
            updatedAt: 200,
          },
        ],
        grants: [],
        unread: false,
        createdAt: 100,
        updatedAt: 100,
        ...overrides,
      }) as unknown as BotView

    const bot = makeBot()
    const mainKey = botEmptyStartKey(bot.id, 'chat-main')
    const sideKey = botEmptyStartKey(bot.id, 'chat-side')

    // 未覆写时动态跟随 Bot 默认值。
    expect(resolveBotEmptyStart(bot, useBotsStore.getState().emptyStart[mainKey])).toEqual({
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'medium',
      mode: null,
    })

    // 分别覆写两个空对话的模型/权限模式，模拟切走卸载后重新读取，两者互不干扰。
    useBotsStore.getState().setEmptyStart(mainKey, {
      agentId: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      mode: 'auto',
    })
    useBotsStore.getState().setEmptyStart(sideKey, {
      agentId: 'claude-code',
      model: 'claude-opus-4-6',
      effort: 'high',
      mode: 'plan',
    })
    expect(resolveBotEmptyStart(bot, useBotsStore.getState().emptyStart[mainKey])).toEqual({
      agentId: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      mode: 'auto',
    })
    expect(isDefaultBotEmptyStart(bot, useBotsStore.getState().emptyStart[mainKey]!)).toBe(false)
    expect(
      isDefaultBotEmptyStart(bot, {
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
        mode: null,
      }),
    ).toBe(true)

    // 主对话发送首条消息并创建 mainSessionId 后，仅清理主对话缓存，保留另一空对话缓存。
    useBotsStore.getState().receiveBot(
      makeBot({
        mainSessionId: 'sess-main-1',
        chats: [
          {
            id: 'chat-main',
            kind: 'main',
            title: 'Main',
            sessionId: 'sess-main-1',
            archived: false,
            createdAt: 100,
            updatedAt: 300,
          },
          {
            id: 'chat-side',
            kind: 'user',
            title: 'Side',
            sessionId: null,
            archived: false,
            createdAt: 200,
            updatedAt: 200,
          },
        ],
      }),
    )
    expect(useBotsStore.getState().emptyStart[mainKey]).toBeUndefined()
    expect(useBotsStore.getState().emptyStart[sideKey]).toEqual({
      agentId: 'claude-code',
      model: 'claude-opus-4-6',
      effort: 'high',
      mode: 'plan',
    })

    // 侧对话被归档后，其缓存也同步清理。
    useBotsStore.getState().receiveBot(
      makeBot({
        mainSessionId: 'sess-main-1',
        chats: [
          {
            id: 'chat-main',
            kind: 'main',
            title: 'Main',
            sessionId: 'sess-main-1',
            archived: false,
            createdAt: 100,
            updatedAt: 300,
          },
          {
            id: 'chat-side',
            kind: 'user',
            title: 'Side',
            sessionId: null,
            archived: true,
            createdAt: 200,
            updatedAt: 400,
          },
        ],
      }),
    )
    expect(useBotsStore.getState().emptyStart[sideKey]).toBeUndefined()

    // Bot 被删除时清理其全部残留缓存，不影响其他 Bot。
    const otherKey = botEmptyStartKey('bot-other', 'chat-1')
    useBotsStore.getState().setEmptyStart(sideKey, {
      agentId: 'codex',
      model: 'gpt-5.4',
      effort: 'low',
      mode: 'auto',
    })
    useBotsStore.getState().setEmptyStart(otherKey, {
      agentId: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      mode: null,
    })
    useBotsStore.getState().receiveRemoved(bot.id)
    expect(useBotsStore.getState().emptyStart[sideKey]).toBeUndefined()
    expect(useBotsStore.getState().emptyStart[otherKey]).toBeDefined()
  })

  it('deduplicates concurrent refreshSpace calls and prevents stale responses from overwriting forced refreshes (#4720)', async () => {
    const makeSpace = (totalBytes: number): BotSpaceList => ({
      botId: 'bot-space',
      displayPath: '/tmp/bot-space/workspace',
      totalBytes,
      notes: [],
      inbox: [],
      temp: [],
    })

    let resolveFirst!: (list: BotSpaceList) => void
    const firstPromise = new Promise<BotSpaceList>((resolve) => {
      resolveFirst = resolve
    })
    const firstFetcher = vi.fn().mockReturnValueOnce(firstPromise)

    const p1 = refreshSpace('bot-space', { fetchList: firstFetcher })
    const p2 = refreshSpace('bot-space', { fetchList: firstFetcher })
    expect(firstFetcher).toHaveBeenCalledTimes(1)

    // 强制刷新发起新请求并更快返回，后续旧慢请求落地时不得覆写缓存。
    const forcedFetcher = vi.fn().mockResolvedValueOnce(makeSpace(2048))
    const forced = await refreshSpace('bot-space', { force: true, fetchList: forcedFetcher })
    expect(forcedFetcher).toHaveBeenCalledTimes(1)
    expect(forced.totalBytes).toBe(2048)
    expect(useSpaceStore.getState().lists['bot-space']?.totalBytes).toBe(2048)

    resolveFirst(makeSpace(512))
    await Promise.all([p1, p2])
    expect(useSpaceStore.getState().lists['bot-space']?.totalBytes).toBe(2048)

    // 失败请求结束后释放槽位且不清空已有缓存。
    const failing = vi.fn().mockRejectedValueOnce(new Error('offline'))
    await expect(refreshSpace('bot-space', { fetchList: failing })).rejects.toThrow('offline')
    expect(useSpaceStore.getState().lists['bot-space']?.totalBytes).toBe(2048)
  })

  it('resolves equivalent initial and wide-window Bot sheet layouts to avoid mount double-renders (#4720)', () => {
    const initial = resolveBotSheetLayout(0, DEFAULT_BOT_PANEL_WIDTH)
    const wide = resolveBotSheetLayout(1200, DEFAULT_BOT_PANEL_WIDTH)
    const wideAtThreshold = resolveBotSheetLayout(960, DEFAULT_BOT_PANEL_WIDTH)
    expect(sameBotSheetLayout(initial, wide)).toBe(true)
    expect(sameBotSheetLayout(wide, wideAtThreshold)).toBe(true)
    expect(wide).toEqual({
      floating: false,
      dockedWidth: DEFAULT_BOT_PANEL_WIDTH,
      floatWidth: DEFAULT_BOT_PANEL_WIDTH,
    })

    // 可用聊天区低于 560 px 时切为浮层模式并夹紧宽度。
    const narrow = resolveBotSheetLayout(900, DEFAULT_BOT_PANEL_WIDTH)
    expect(narrow.floating).toBe(true)
    expect(sameBotSheetLayout(wide, narrow)).toBe(false)
    expect(narrow.dockedWidth).toBe(340)
    expect(narrow.floatWidth).toBe(DEFAULT_BOT_PANEL_WIDTH)

    // 极窄窗口下浮层列宽不低于最小列宽，也不超过偏好列宽。
    expect(resolveBotSheetLayout(360, DEFAULT_BOT_PANEL_WIDTH)).toEqual({
      floating: true,
      dockedWidth: MIN_BOT_PANEL_WIDTH,
      floatWidth: 348,
    })

    // 历史测量按窗口宽度增量推算切页回挂初始宽度；无历史时窄窗直接预判浮层。
    expect(estimateBotSheetWidth(null, 1400, DEFAULT_BOT_PANEL_WIDTH)).toBe(0)
    expect(estimateBotSheetWidth(null, 800, DEFAULT_BOT_PANEL_WIDTH)).toBe(800)
    expect(
      estimateBotSheetWidth({ sheetWidth: 1140, windowWidth: 1400 }, 1400, DEFAULT_BOT_PANEL_WIDTH),
    ).toBe(1140)
    expect(
      estimateBotSheetWidth({ sheetWidth: 1140, windowWidth: 1400 }, 800, DEFAULT_BOT_PANEL_WIDTH),
    ).toBe(540)
  })

  it('skips redundant botPagePanel writes so unchanged remounts never notify view subscribers (#4720)', () => {
    const listener = vi.fn()
    const unsubscribe = useViewStore.subscribe(listener)
    try {
      setBotPagePanel('bot-1', 'sess-1')
      expect(listener).toHaveBeenCalledTimes(1)
      const ref1 = useViewStore.getState().botPagePanel
      expect(ref1).toEqual({ botId: 'bot-1', panel: 'sess-1' })

      // 相同 botId 与 panel 不应写入新对象或触发订阅通知。
      setBotPagePanel('bot-1', 'sess-1')
      expect(listener).toHaveBeenCalledTimes(1)
      expect(useViewStore.getState().botPagePanel).toBe(ref1)

      // 切换话题或 Bot 时正常更新。
      setBotPagePanel('bot-1', 'sess-2')
      expect(listener).toHaveBeenCalledTimes(2)
      expect(useViewStore.getState().botPagePanel).toEqual({ botId: 'bot-1', panel: 'sess-2' })
    } finally {
      unsubscribe()
    }
  })

  it('resolves non-empty SplitView panes on frame 1 even before ResizeObserver measures (#4720)', () => {
    const single = createLayout({
      kind: 'session',
      sessionId: 'sess-a',
      projectPath: '/tmp/proj',
    })
    const p1 = single.focus
    // 单窗格不依赖容器尺寸，size=null 时首帧即返回唯一窗格，消除白屏空帧。
    expect(resolveSplitShownPanes(single, null, [])).toEqual([p1])

    // 多窗格分屏在尚未测量时：若有含焦点窗格的先前可见列表则直接沿用，否则先渲染焦点窗格。
    const split = splitAt(
      single,
      p1,
      'right',
      { kind: 'session', sessionId: 'sess-b', projectPath: '/tmp/proj' },
      { width: 1200, height: 800 },
    )!
    const p2 = split.focus
    expect(resolveSplitShownPanes(split, null, [])).toEqual([p2])
    expect(resolveSplitShownPanes(split, null, [p1, p2])).toEqual([p1, p2])
    expect(resolveSplitShownPanes(split, null, [p1])).toEqual([p2])

    // 有实测尺寸时按空间折叠或同时展示全部窗格。
    expect(resolveSplitShownPanes(split, { width: 1200, height: 800 }, [])).toEqual([p1, p2])
    expect(resolveSplitShownPanes(split, { width: 500, height: 800 }, [p1, p2])).toEqual([p2])
  })
})
