import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactSummary } from '@shared/artifacts'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_SCHEDULE,
  DEFAULT_SCOPE,
  DEFAULT_TIME_LIMIT,
} from '@shared/routines'

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  platform: 'darwin',
  hasBand: false,
  formatShortcut: (shortcut: string) => shortcut,
}))

import { useOverviewUiStore } from '@renderer/features/overview/use-overview'
import { createLayout } from '@renderer/features/split/layout'
import {
  setArtifactsAgentFilter,
  setArtifactsBinOpen,
  setArtifactsFilter,
  setArtifactsKindFilter,
  setArtifactsOnlyChanged,
  setArtifactsProjectFilter,
  setArtifactsStatusFilter,
  toggleArtifactsGroupFolded,
  useArtifactsStore,
} from './artifacts'
import {
  clearNewRoutineDraft,
  clearRoutineEditingDraft,
  setNewRoutineDraft,
  setRoutineEditingDraft,
  useRoutinesStore,
} from './routines'
import { DEFAULT_USAGE_UI, setUsageUi, useUsageStore } from './usage'
import {
  closeArtifact,
  closeHiddenArtifacts,
  goBack,
  goForward,
  openArtifact,
  openArtifacts,
  openOverview,
  openRecentlyDeleted,
  openRoutine,
  openRoutines,
  openSession,
  openSettings,
  openUsage,
  returnedTo,
  useViewStore,
} from './view'

const alwaysShow = () => true

const artifactSummary = (id: string, title: string): ArtifactSummary => ({
  id,
  title,
  project: '/repo/a',
  scratch: false,
  sessionId: 'sess-1',
  version: 1,
  pages: 1,
  canvas: false,
  files: 1,
  size: 120,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  seen: 1,
  type: null,
  editing: [],
})

describe('侧边栏页面（产出品、例程、概览、用量）切换状态保留', () => {
  beforeEach(() => {
    // Node 单测环境无 localStorage，静默 storage.ts 的预期警告。
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useViewStore.setState({
      main: { kind: 'launch' },
      layout: createLayout(),
      lastArtifactsView: null,
      lastRoutinesView: null,
      sidebarResetSeq: { overview: 0, usage: 0, routines: 0, artifacts: 0 },
      settings: { open: false, section: null, item: null },
      history: { back: [], forward: [] },
    })
    useArtifactsStore.setState({
      list: [artifactSummary('art-1', '报告 A'), artifactSummary('art-2', '报告 B')],
      deleted: [],
      hidden: new Set(),
      filter: '',
      kindFilter: null,
      projectFilter: [],
      agentFilter: [],
      statusFilter: [],
      onlyChanged: false,
      opened: null,
      foldedGroups: [],
      binOpen: false,
    })
    useRoutinesStore.setState({
      newDraft: null,
      editingDrafts: {},
    })
    useOverviewUiStore.setState({
      filter: 'all',
      inboxPicked: null,
      inboxUnfolded: {},
      scrollTop: 0,
    })
    useUsageStore.setState({
      ui: DEFAULT_USAGE_UI,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('产出品列表筛选、分组折叠与回收站状态在切去会话再切回后完整保留，原地再点清空并回顶', () => {
    openArtifacts()
    setArtifactsFilter('架构')
    setArtifactsKindFilter('document')
    setArtifactsProjectFilter(['/repo/a'])
    setArtifactsAgentFilter(['claude-code'])
    setArtifactsStatusFilter(['updated'])
    setArtifactsOnlyChanged(true)
    toggleArtifactsGroupFolded('group-a')
    setArtifactsBinOpen(true)

    openSession('sess-1', '/repo/a')
    openArtifacts()

    expect(useViewStore.getState().main).toEqual({ kind: 'artifacts' })
    expect(returnedTo({ kind: 'artifacts' })).toBe(true)

    const arts = useArtifactsStore.getState()
    expect(arts.filter).toBe('架构')
    expect(arts.kindFilter).toBe('document')
    expect(arts.projectFilter).toEqual(['/repo/a'])
    expect(arts.agentFilter).toEqual(['claude-code'])
    expect(arts.statusFilter).toEqual(['updated'])
    expect(arts.onlyChanged).toBe(true)
    expect(arts.foldedGroups).toEqual(['group-a'])
    expect(arts.binOpen).toBe(true)

    // 设置浮层覆盖时点击产出品，仅关闭设置并保留筛选状态。
    openSettings('general')
    openArtifacts()
    expect(useViewStore.getState().settings.open).toBe(false)
    expect(useArtifactsStore.getState().filter).toBe('架构')
    expect(useArtifactsStore.getState().agentFilter).toEqual(['claude-code'])

    // 当前已在产出品页且无设置浮层时再次点击入口，清空全部筛选（含 agentFilter）并递增复位计数。
    const seqBefore = useViewStore.getState().sidebarResetSeq.artifacts
    openArtifacts()
    const afterReset = useArtifactsStore.getState()
    expect(afterReset.filter).toBe('')
    expect(afterReset.kindFilter).toBeNull()
    expect(afterReset.projectFilter).toEqual([])
    expect(afterReset.agentFilter).toEqual([])
    expect(afterReset.statusFilter).toEqual([])
    expect(afterReset.onlyChanged).toBe(false)
    expect(afterReset.foldedGroups).toEqual([])
    expect(afterReset.binOpen).toBe(false)
    expect(useViewStore.getState().sidebarResetSeq.artifacts).toBe(seqBefore + 1)
  })

  it('从产出品列表打开的查看器与最近删除视图切走再切回可恢复，且不与会话打开的查看器串扰', () => {
    openArtifacts()
    openRecentlyDeleted(true)
    openSession('sess-1', '/repo/a')
    openArtifacts()
    expect(useViewStore.getState().main).toEqual({ kind: 'artifacts', deleted: true })

    // 从产出品列表打开 art-1 查看器，切去会话再从会话打开 art-2（back 是 session），点产出品仍应恢复 art-1。
    openArtifacts({ reset: true })
    openArtifact('art-1')
    expect(useViewStore.getState().lastArtifactsView).toEqual({
      kind: 'artifact',
      id: 'art-1',
      back: { kind: 'artifacts' },
    })

    openSession('sess-2', '/repo/a')
    openArtifact('art-2')
    expect(useViewStore.getState().main).toEqual({
      kind: 'artifact',
      id: 'art-2',
      back: { kind: 'session', sessionId: 'sess-2' },
    })
    openSession('sess-3', '/repo/a')

    openArtifacts()
    const restored = useViewStore.getState().main
    expect(restored).toEqual({
      kind: 'artifact',
      id: 'art-1',
      back: { kind: 'artifacts' },
    })
    expect(returnedTo(restored)).toBe(true)

    // 关闭查看器回到产出品列表时同步更新记忆视图并触发列表滚动恢复。
    closeArtifact()
    expect(useViewStore.getState().main).toEqual({ kind: 'artifacts' })
    expect(returnedTo({ kind: 'artifacts' })).toBe(true)
  })

  it('记忆中的产出品被账号隐藏或永久删除后，切回产出品安全降级回列表页', () => {
    openArtifacts()
    openArtifact('art-1')
    openSession('sess-1', '/repo/a')

    // 切换账号隐藏 art-1。
    closeHiddenArtifacts(new Set(['art-1']))
    expect(useViewStore.getState().lastArtifactsView).toEqual({ kind: 'artifacts' })

    // 模拟记忆中的 art-2 已被永久删除。
    openArtifacts()
    openArtifact('art-2')
    openSession('sess-2', '/repo/a')
    useArtifactsStore.setState({ list: [artifactSummary('art-1', '报告 A')], deleted: [] })
    openArtifacts()
    expect(useViewStore.getState().main).toEqual({ kind: 'artifacts' })
  })

  it('例程详情页、新建页与历史跳转切走再切回原样恢复，原地再点回列表或回顶', () => {
    openRoutines()
    openRoutine('routine-1')
    openSession('sess-run', '/repo/a')

    openRoutines()
    const restored = useViewStore.getState().main
    expect(restored).toEqual({ kind: 'routine', routineId: 'routine-1' })
    expect(returnedTo(restored)).toBe(true)

    // 设置浮层遮挡时点例程仅关闭设置。
    openSettings('general')
    openRoutines()
    expect(useViewStore.getState().settings.open).toBe(false)
    expect(useViewStore.getState().main).toEqual({ kind: 'routine', routineId: 'routine-1' })

    // 原地已在例程详情页再点例程回到列表；已在列表页再点例程递增回顶计数。
    openRoutines()
    expect(useViewStore.getState().main).toEqual({ kind: 'routines' })
    const seqBefore = useViewStore.getState().sidebarResetSeq.routines
    openRoutines()
    expect(useViewStore.getState().sidebarResetSeq.routines).toBe(seqBefore + 1)

    // 进入新建例程页，经历史后退/前进同步并保留记忆；显式返回列表触发滚动恢复。
    openRoutine(null)
    goBack(alwaysShow)
    expect(useViewStore.getState().lastRoutinesView).toEqual({ kind: 'routines' })
    goForward(alwaysShow)
    expect(useViewStore.getState().lastRoutinesView).toEqual({ kind: 'routine', routineId: null })

    openRoutines({ toList: true, restoreScroll: true })
    expect(useViewStore.getState().main).toEqual({ kind: 'routines' })
    expect(returnedTo({ kind: 'routines' })).toBe(true)
  })

  it('例程新建草稿与详情未失焦编辑内容可在 store 中完整暂存与清理', () => {
    setNewRoutineDraft({
      key: 'new:::',
      name: '每日巡检',
      prompt: '检查构建状态并汇报',
      projectPath: '/repo/a',
      projectChosen: true,
      agentId: 'claude-code',
      userPickedAgent: true,
      values: {},
      timeLimit: DEFAULT_TIME_LIMIT,
      kept: DEFAULT_KEPT_RUN_SESSIONS,
      scope: DEFAULT_SCOPE,
      readRoots: ['/repo/docs'],
      permissionMode: null,
      allowSubsessions: false,
      botId: null,
      schedule: DEFAULT_SCHEDULE,
    })
    expect(useRoutinesStore.getState().newDraft?.name).toBe('每日巡检')
    expect(useRoutinesStore.getState().newDraft?.readRoots).toEqual(['/repo/docs'])
    clearNewRoutineDraft()
    expect(useRoutinesStore.getState().newDraft).toBeNull()

    setRoutineEditingDraft('routine-1', { name: '新标题', prompt: '新提示词' })
    expect(useRoutinesStore.getState().editingDrafts['routine-1']).toEqual({
      name: '新标题',
      prompt: '新提示词',
    })
    clearRoutineEditingDraft('routine-1')
    expect(useRoutinesStore.getState().editingDrafts['routine-1']).toBeUndefined()
  })

  it('概览与用量切走再切回保留局部 UI 状态与滚动恢复标记，原地再点触发复位计数', () => {
    openOverview()
    useOverviewUiStore.getState().setFilter('you')
    useOverviewUiStore.getState().setInboxPicked('task:t1')
    useOverviewUiStore.getState().toggleInboxUnfolded('running')
    useOverviewUiStore.getState().setScrollTop(360)

    openSession('sess-1', '/repo/a')
    openOverview()
    expect(useViewStore.getState().main).toEqual({ kind: 'overview' })
    expect(returnedTo({ kind: 'overview' })).toBe(true)
    expect(useOverviewUiStore.getState().filter).toBe('you')
    expect(useOverviewUiStore.getState().inboxPicked).toBe('task:t1')
    expect(useOverviewUiStore.getState().inboxUnfolded).toEqual({ running: true })
    expect(useOverviewUiStore.getState().scrollTop).toBe(360)

    const ovSeqBefore = useViewStore.getState().sidebarResetSeq.overview
    openOverview()
    expect(useViewStore.getState().sidebarResetSeq.overview).toBe(ovSeqBefore + 1)

    openUsage()
    setUsageUi({
      breakdownGrouping: 'project',
      breakdownExpanded: true,
      trendLegend: { drawn: 'claude-code codex', hidden: ['codex'] },
      scrollTop: 520,
    })

    openSession('sess-2', '/repo/a')
    openUsage()
    expect(useViewStore.getState().main).toEqual({ kind: 'usage' })
    expect(returnedTo({ kind: 'usage' })).toBe(true)
    expect(useUsageStore.getState().ui).toEqual({
      breakdownGrouping: 'project',
      breakdownExpanded: true,
      trendLegend: { drawn: 'claude-code codex', hidden: ['codex'] },
      scrollTop: 520,
    })

    // 设置浮层遮挡时点用量仅关闭设置，不触发回顶计数。
    const usageSeqBefore = useViewStore.getState().sidebarResetSeq.usage
    openSettings('general')
    openUsage()
    expect(useViewStore.getState().settings.open).toBe(false)
    expect(useViewStore.getState().sidebarResetSeq.usage).toBe(usageSeqBefore)

    // 原地再点用量递增回顶计数。
    openUsage()
    expect(useViewStore.getState().sidebarResetSeq.usage).toBe(usageSeqBefore + 1)
  })
})
