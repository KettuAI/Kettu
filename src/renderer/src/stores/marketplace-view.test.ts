import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLayout } from '@renderer/features/split/layout'
import { createMarketplaceStore } from './marketplace'
import {
  goBack,
  goForward,
  openMarketplace,
  openSession,
  openSettings,
  returnedTo,
  setMarketplaceHost,
  setMarketplaceSubtab,
  setMarketplaceTab,
  unpinMarketplaceHost,
  useViewStore,
} from './view'

const alwaysShow = () => true

describe('市场页面状态记忆与切换恢复', () => {
  beforeEach(() => {
    // Node 单测环境无 localStorage，静默 storage.ts 的预期警告。
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useViewStore.setState({
      main: { kind: 'launch' },
      layout: createLayout(),
      lastMarketplaceView: null,
      settings: { open: false, section: null, item: null },
      history: { back: [], forward: [] },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('从市场目录子页签切去会话后再切回市场，原样保留空间、子页签并触发滚动恢复标记', () => {
    openMarketplace()
    setMarketplaceTab('installed')
    setMarketplaceSubtab('mcp')
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      tab: 'installed',
      subtab: 'mcp',
    })

    openSession('sess-1', '/repo/a')
    expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'sess-1' })

    // 模拟点击侧边栏「市场」或命令面板无参切回市场。
    openMarketplace()
    const main = useViewStore.getState().main
    expect(main).toEqual({
      kind: 'marketplace',
      tab: 'installed',
      subtab: 'mcp',
    })
    expect(returnedTo(main)).toBe(true)
  })

  it('在 Installed 子页签点进详情页时继承 subtab，切去其他会话再切回后保留详情页并支持返回原分类', () => {
    openMarketplace()
    setMarketplaceTab('installed', 'skills')
    openMarketplace({ item: 'skill:demo', tab: 'installed' })
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      item: 'skill:demo',
      tab: 'installed',
      subtab: 'skills',
    })
    // 新进入详情页应从顶部开始，而非恢复历史滚动。
    expect(returnedTo(useViewStore.getState().main)).toBe(false)

    openSession('sess-2', '/repo/b')
    openMarketplace()
    const restored = useViewStore.getState().main
    expect(restored).toEqual({
      kind: 'marketplace',
      item: 'skill:demo',
      tab: 'installed',
      subtab: 'skills',
    })
    expect(returnedTo(restored)).toBe(true)

    // 详情页返回按钮走 fallback 时，应精准回到 Installed › Skills 并恢复目录滚动。
    openMarketplace({ tab: 'installed', subtab: 'skills', restoreScroll: true })
    const backDir = useViewStore.getState().main
    expect(backDir).toEqual({
      kind: 'marketplace',
      tab: 'installed',
      subtab: 'skills',
    })
    expect(returnedTo(backDir)).toBe(true)
  })

  it('已在市场非首页时再次点击市场入口回到首页，且覆盖设置浮层时点击市场仅关闭设置并保持原位', () => {
    openMarketplace()
    openMarketplace({ item: 'mcp:github', tab: 'mcp' })
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      item: 'mcp:github',
      tab: 'mcp',
    })

    // 打开设置浮层后再点击市场入口，仅关闭设置而不重置底层市场页。
    openSettings('general')
    expect(useViewStore.getState().settings.open).toBe(true)
    openMarketplace()
    expect(useViewStore.getState().settings.open).toBe(false)
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      item: 'mcp:github',
      tab: 'mcp',
    })

    // 已在市场详情页且无设置浮层时再次点击市场入口，返回首页并从顶部开始。
    openMarketplace()
    expect(useViewStore.getState().main).toEqual({ kind: 'marketplace' })
    expect(returnedTo(useViewStore.getState().main)).toBe(false)
  })

  it('保留市场顶栏显式选择的主机，并在全局切换窗口主机时同步解除后台记忆的主机钉住', () => {
    openMarketplace()
    setMarketplaceTab('plugins')
    setMarketplaceHost('remote-mac')
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      tab: 'plugins',
      hostId: 'remote-mac',
    })

    openSession('sess-3', '/repo/c')
    openMarketplace()
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      tab: 'plugins',
      hostId: 'remote-mac',
    })

    // 切离市场期间若全局窗口主机发生切换，unpinMarketplaceHost 会同步解绑后台记忆的 hostId。
    openSession('sess-4', '/repo/d')
    unpinMarketplaceHost()
    openMarketplace()
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      tab: 'plugins',
    })
  })

  it('显式指定目标页签打开市场时不沿用旧状态，且历史后退/前进同步更新最近市场位置', () => {
    openMarketplace()
    setMarketplaceTab('published')
    openSession('sess-5', '/repo/e')

    // 从外部显式打开 workflow 页签，应直达 workflow 且不触发旧位置滚动恢复。
    openMarketplace({ tab: 'workflow' })
    expect(useViewStore.getState().main).toEqual({ kind: 'marketplace', tab: 'workflow' })
    expect(returnedTo(useViewStore.getState().main)).toBe(false)

    // 切进详情页后后退回目录、再前进回详情页，随后切去会话再切回市场，应停在详情页。
    openMarketplace({ item: 'workflow:wf-1', tab: 'workflow' })
    goBack(alwaysShow)
    expect(useViewStore.getState().main).toEqual({ kind: 'marketplace', tab: 'workflow' })
    goForward(alwaysShow)
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      item: 'workflow:wf-1',
      tab: 'workflow',
    })

    openSession('sess-6', '/repo/f')
    openMarketplace()
    expect(useViewStore.getState().main).toEqual({
      kind: 'marketplace',
      item: 'workflow:wf-1',
      tab: 'workflow',
    })
  })

  it('createMarketplaceStore 保留目录筛选排序与已安装 MCP 详情页内部标签状态', () => {
    const store = createMarketplaceStore(
      vi.fn() as unknown as Parameters<typeof createMarketplaceStore>[0],
      vi.fn() as unknown as Parameters<typeof createMarketplaceStore>[1],
    )

    expect(store.getState().skillPublisher).toBe('all')
    expect(store.getState().pluginRuntime).toBe('all')
    expect(store.getState().pluginSort).toBe('official')
    expect(store.getState().mcpServerTab).toEqual({})

    store.setState({
      query: 'github',
      skillPublisher: 'Anthropic',
      pluginRuntime: 'native',
      pluginSort: 'popular',
      mcpServerTab: { 'srv-1': 'tools', 'srv-2': 'logs' },
    })

    const next = store.getState()
    expect(next.query).toBe('github')
    expect(next.skillPublisher).toBe('Anthropic')
    expect(next.pluginRuntime).toBe('native')
    expect(next.pluginSort).toBe('popular')
    expect(next.mcpServerTab).toEqual({ 'srv-1': 'tools', 'srv-2': 'logs' })
  })
})
