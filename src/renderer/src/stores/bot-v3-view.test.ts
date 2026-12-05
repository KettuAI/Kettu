import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeBotMemoryDoc,
  openBotMemoryDoc,
  openBotTask,
  useBotPanelStore,
} from './bot-panel'
import {
  BOT_SINGLE_TABS,
  botPanel,
  closeBotManage,
  isBotSingleTab,
  normalizeBotManagePage,
  openBotManage,
  seedBotSidePanel,
  toggleBotSideTab,
  useViewStore,
} from './view'

describe('Bot v3 view & panel store invariants', () => {
  beforeEach(() => {
    // Node 单测环境无 localStorage，静默 storage.ts 写入失败的预期警告日志。
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useViewStore.setState({
      botManage: null,
      sidePane: {},
      sideLast: {},
      sideTabs: {},
      sideOrder: {},
      seededBotPanels: {},
      seededBots: {},
      floatingBoardOpen: {},
    })
    useBotPanelStore.setState({
      focus: null,
      record: null,
      memoryDoc: null,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('将旧 5 栏配置页 key 规范化映射到新 4 栏配置中心', () => {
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

  it('seedBotSidePanel 预置任务/记忆/工作区三标签且空闲时保持收起，并支持首话迁移', () => {
    const draft = botPanel('bot-1')
    seedBotSidePanel('bot-1', draft)

    const s1 = useViewStore.getState()
    expect(s1.sideTabs[draft]).toEqual([...BOT_SINGLE_TABS])
    expect(s1.sidePane[draft]).toBeUndefined()
    expect(isBotSingleTab('botTasks')).toBe(true)
    expect(isBotSingleTab('botMemory')).toBe(true)
    expect(isBotSingleTab('botWorkspace')).toBe(true)
    expect(isBotSingleTab('files')).toBe(false)

    // 展开记忆标签后迁移到真实主对话 sessionId，已展开态应无缝保留。
    toggleBotSideTab(draft, 'botMemory')
    expect(useViewStore.getState().sidePane[draft]).toBe('botMemory')

    seedBotSidePanel('bot-1', 'sess-main-1')
    const s2 = useViewStore.getState()
    expect(s2.sidePane['sess-main-1']).toBe('botMemory')
    expect(s2.sideTabs['sess-main-1']).toEqual([...BOT_SINGLE_TABS])
  })

  it('toggleBotSideTab 再次点击当前标签收起侧栏，点击另一标签原地切换', () => {
    const panel = 'sess-bot-2'
    seedBotSidePanel('bot-2', panel)

    toggleBotSideTab(panel, 'botTasks')
    expect(useViewStore.getState().sidePane[panel]).toBe('botTasks')

    toggleBotSideTab(panel, 'botWorkspace')
    expect(useViewStore.getState().sidePane[panel]).toBe('botWorkspace')

    toggleBotSideTab(panel, 'botWorkspace')
    expect(useViewStore.getState().sidePane[panel]).toBeUndefined()
  })

  it('宽屏文档记忆编辑器与任务聚焦能正确联动并收起互斥子页', () => {
    openBotMemoryDoc({ botId: 'bot-3', mode: 'edit', entryId: 'mem-1', from: 'settings' })
    expect(useBotPanelStore.getState().memoryDoc).toEqual({
      botId: 'bot-3',
      mode: 'edit',
      entryId: 'mem-1',
      from: 'settings',
    })

    // 从对话卡片拉起某任务时，自动关闭配置中心与记忆编辑器，并在原生侧栏切换到 botTasks。
    openBotManage('bot-3', 'brain')
    openBotTask('bot-3', 'request', 'req-42')
    expect(useViewStore.getState().botManage).toBeNull()
    expect(useBotPanelStore.getState().memoryDoc).toBeNull()
    expect(useBotPanelStore.getState().focus).toEqual({
      botId: 'bot-3',
      kind: 'request',
      id: 'req-42',
    })
    expect(useViewStore.getState().sidePane[botPanel('bot-3')]).toBe('botTasks')

    closeBotMemoryDoc()
    expect(useBotPanelStore.getState().memoryDoc).toBeNull()
  })
})
