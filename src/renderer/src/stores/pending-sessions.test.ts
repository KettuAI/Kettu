import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLayout, findPane, focusedPane } from '@renderer/features/split/layout'
import {
  addPendingSession,
  clearPendingSessions,
  failPendingSession,
  hasPendingSessions,
  paneOfPending,
  pendingForPane,
  removePendingSession,
  usePendingSession,
} from './pending-sessions'
import {
  closeSplitPane,
  focusPane,
  openInSplit,
  openNewSession,
  openNewSubSession,
  openOverview,
  openSession,
  placeNewSession,
  showCreatedSession,
  useViewStore,
} from './view'

function resetStores(): string {
  clearPendingSessions()
  const layout = createLayout({
    kind: 'new',
    agentId: 'codex',
    projectPath: '/repo/a',
    noProject: false,
  })
  useViewStore.setState({
    main: { kind: 'new', agentId: 'codex', noProject: false },
    layout,
    projectPath: '/repo/a',
    settings: { open: false, section: null, item: null },
    history: { back: [], forward: [] },
  })
  return layout.focus
}

describe('待创建会话（PendingSession）与会话/新建会话切换联动', () => {
  beforeEach(() => {
    // Node 单测环境无 localStorage，静默 storage.ts 的预期警告。
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    clearPendingSessions()
    vi.restoreAllMocks()
  })

  it('启动新会话期间切换到已有会话时，立即解绑当前 pane 且保留后台创建记录', () => {
    const paneId = resetStores()
    const pendingId = addPendingSession({
      paneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'hello' }],
      options: null,
      startedAt: 1000,
      error: null,
    })

    expect(pendingForPane(usePendingSession.getState(), paneId)?.id).toBe(pendingId)
    expect(paneOfPending(pendingId)).toBe(paneId)

    openSession('sess-existing', '/repo/a')

    expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'sess-existing' })
    expect(pendingForPane(usePendingSession.getState(), paneId)).toBeNull()
    expect(paneOfPending(pendingId)).toBeNull()
    // 正在创建中的记录保留在 byId 中继续后台完成。
    expect(usePendingSession.getState().byId[pendingId]).toMatchObject({
      id: pendingId,
      paneId: null,
      error: null,
    })
  })

  it('启动新会话期间再次打开 New session / 子会话时，立即解绑并支持并发启动多个新会话', () => {
    const paneId = resetStores()
    const firstId = addPendingSession({
      paneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'first' }],
      options: null,
      startedAt: 1000,
      error: null,
    })

    openNewSession('/repo/a', 'codex')
    expect(pendingForPane(usePendingSession.getState(), paneId)).toBeNull()
    expect(paneOfPending(firstId)).toBeNull()
    expect(hasPendingSessions()).toBe(true)

    const secondId = addPendingSession({
      paneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'second' }],
      options: null,
      startedAt: 2000,
      error: null,
    })

    expect(pendingForPane(usePendingSession.getState(), paneId)?.id).toBe(secondId)
    expect(paneOfPending(secondId)).toBe(paneId)
    expect(paneOfPending(firstId)).toBeNull()

    // 第一个后台请求先完成并移除时，不影响当前正在展示的第二个 pending。
    removePendingSession(firstId)
    expect(pendingForPane(usePendingSession.getState(), paneId)?.id).toBe(secondId)

    // 显式打开子会话或 placeNewSession 也会解绑当前 pane。
    openNewSubSession({ id: 'parent-1', projectPath: '/repo/a' }, 'codex')
    expect(pendingForPane(usePendingSession.getState(), paneId)).toBeNull()
    expect(paneOfPending(secondId)).toBeNull()

    const thirdId = addPendingSession({
      paneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: 'parent-1',
      prompt: [{ type: 'text', text: 'third' }],
      options: null,
      startedAt: 3000,
      error: null,
    })
    placeNewSession('/repo/b', 'codex')
    expect(pendingForPane(usePendingSession.getState(), paneId)).toBeNull()
    expect(paneOfPending(thirdId)).toBeNull()
  })

  it('报错停留态在切走后自动清理，已切走的后台创建失败时不抢占当前画面', () => {
    const paneId = resetStores()
    const shownId = addPendingSession({
      paneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'fail-in-pane' }],
      options: null,
      startedAt: 1000,
      error: null,
    })

    expect(failPendingSession(shownId, { message: 'boom', code: 'failed' })).toBe(true)
    expect(pendingForPane(usePendingSession.getState(), paneId)?.error?.message).toBe('boom')

    // 从报错页切去已有会话时，直接清理报错项。
    openSession('sess-other', '/repo/a')
    expect(usePendingSession.getState().byId[shownId]).toBeUndefined()
    expect(hasPendingSessions()).toBe(false)

    // 再测后台启动失败：先切回 New session 发起创建，再切走，随后失败。
    openNewSession('/repo/a', 'codex')
    const bgId = addPendingSession({
      paneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'fail-in-bg' }],
      options: null,
      startedAt: 2000,
      error: null,
    })
    openSession('sess-other', '/repo/a')

    expect(failPendingSession(bgId, { message: 'network error', code: 'failed' })).toBe(false)
    expect(usePendingSession.getState().byId[bgId]).toBeUndefined()
    expect(pendingForPane(usePendingSession.getState(), paneId)).toBeNull()
    expect(useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'sess-other' })
  })

  it('分屏切换焦点时不解绑原 pane 的启动态，关闭该 pane 时自动解绑', () => {
    const pane1 = resetStores()
    const pendingId = addPendingSession({
      paneId: pane1,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'split-pending' }],
      options: null,
      startedAt: 1000,
      error: null,
    })

    openInSplit({ kind: 'session', sessionId: 'sess-right', projectPath: '/repo/a' }, 'right', {
      width: 1200,
      height: 800,
    })
    const pane2 = focusedPane(useViewStore.getState().layout).id
    expect(pane2).not.toBe(pane1)

    // 焦点在右 pane 时，左 pane 仍绑定启动态。
    focusPane(pane2)
    expect(paneOfPending(pendingId)).toBe(pane1)

    // 左 pane 创建完成后原地升级为会话，且不抢走右 pane 焦点。
    expect(showCreatedSession(pane1, 'sess-created', '/repo/a')).toBe(true)
    expect(findPane(useViewStore.getState().layout, pane1)?.view).toEqual({
      kind: 'session',
      sessionId: 'sess-created',
      projectPath: '/repo/a',
    })
    expect(useViewStore.getState().layout.focus).toBe(pane2)
    expect(paneOfPending(pendingId)).toBeNull()

    // 验证关闭正在启动中的分屏 pane 时自动解绑。
    openNewSession('/repo/a', 'codex')
    const newPaneId = focusedPane(useViewStore.getState().layout).id
    const pending2 = addPendingSession({
      paneId: newPaneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'closing-pane' }],
      options: null,
      startedAt: 2000,
      error: null,
    })
    closeSplitPane(newPaneId)
    expect(paneOfPending(pending2)).toBeNull()
  })

  it('切去 Overview 期间后台创建完成时仅更新后台 pane，不强制把用户拉回会话页', () => {
    const paneId = resetStores()
    const pendingId = addPendingSession({
      paneId,
      agentId: 'codex',
      hostId: null,
      projectPath: '/repo/a',
      parentId: null,
      prompt: [{ type: 'text', text: 'overview-bg' }],
      options: null,
      startedAt: 1000,
      error: null,
    })

    openOverview()
    expect(useViewStore.getState().main).toEqual({ kind: 'overview' })
    expect(paneOfPending(pendingId)).toBe(paneId)

    expect(showCreatedSession(paneId, 'sess-from-bg', '/repo/a')).toBe(true)
    expect(useViewStore.getState().main).toEqual({ kind: 'overview' })
    expect(findPane(useViewStore.getState().layout, paneId)?.view).toEqual({
      kind: 'session',
      sessionId: 'sess-from-bg',
      projectPath: '/repo/a',
    })
    expect(paneOfPending(pendingId)).toBeNull()
  })
})
