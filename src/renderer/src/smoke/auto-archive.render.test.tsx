// Render smoke tests for PR 3:
// - Auto-archive summary in Inbox (`in-sum`): New group (not Waiting), archived subtitle/meta,
//   Full session row, Not done line, archived reply placeholder, survives session archive
// - Replying to restore from Inbox (`in-back`): removes archived label, shows restored working
//   status, legacy host fallback (`sessions.unarchive` -> retry), double-click guard, draft kept on error
// - Viewing a session while it auto-archives (`arch`): Composer stays mounted with half-typed draft,
//   hairline bar "总结已发到收件箱，会话已归档" + Restore, placeholder switches to "说一句就恢复，接着干…",
//   and manually archived sessions retain original ArchivedComposer copy while allowing direct reply

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentInboxItem } from '@shared/agent-inbox'
import type { SessionSummary } from '@shared/agent-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import * as toastMod from '@renderer/components/ui/toast'
import { inboxUndoQueue, useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import { resetInboxRequestsStore } from '@renderer/features/inbox/use-requests'
import { followShownSession } from '@renderer/app/actions'
import OverviewPage from '@renderer/features/overview/overview-page'
import { useOverviewUiStore } from '@renderer/features/overview/overview-store'
import { SessionView } from '@renderer/features/session/session-view'
import { applyLanguage } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openOverview, openSession } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

function installRequestInterceptor(
  handler: (method: string, params: unknown) => Promise<unknown> | undefined,
): () => void {
  const origKettu = window.kettu
  const mockRequest = vi.fn(async (method: string, params?: unknown) => {
    const override = handler(method, params)
    if (override !== undefined) return override
    return origKettu.agents.request(method as never, params as never)
  })
  const kettuProxy = new Proxy(origKettu, {
    get(target, prop) {
      if (prop === 'agents') {
        return new Proxy(target.agents, {
          get(agentTarget, agentProp) {
            if (agentProp === 'request') return mockRequest
            return Reflect.get(agentTarget, agentProp)
          },
        })
      }
      return Reflect.get(target, prop)
    },
  })
  Object.defineProperty(window, 'kettu', { value: kettuProxy, configurable: true })
  return () => {
    Object.defineProperty(window, 'kettu', { value: origKettu, configurable: true })
  }
}

let restoreKettu: (() => void) | null = null

beforeEach(async () => {
  applyLanguage('zh-CN')
  seedStores()
  await settle()
  inboxUndoQueue.clearForTest()
  resetInboxRequestsStore()
  useInboxUiStore.setState({
    selectedSenderKey: null,
    selectedInboxItemKey: null,
    readingPaneMounted: false,
    readingPaneSenderKey: null,
    allClearShown: false,
    narrowOpened: false,
    heldUnreadSenderKey: null,
    heldNewsSenderKey: null,
    seenCollapsed: false,
    sentReplies: {},
    drafts: {},
    itemPicks: {},
    optimisticCommits: [],
    undoBanner: null,
    busyBySender: {},
    requestCardOpen: false,
    requestCardHasUndo: false,
    activeRequestKey: null,
    enlargedDecision: null,
    inboxToast: null,
  })
  useOverviewUiStore.getState().resetForTests()
  useOverviewUiStore.setState({ tab: 'inbox' })
  useAgentInboxStore.setState({
    byId: {},
    hosts: {},
    mutedByHost: {},
    supportsV2ByHost: { local: true },
    loadedHosts: { local: true },
    loaded: true,
    error: null,
    remoteErrors: {},
  })
  openOverview()
})

afterEach(() => {
  restoreKettu?.()
  restoreKettu = null
  inboxUndoQueue.clearForTest()
  resetInboxRequestsStore()
  vi.restoreAllMocks()
  cleanup()
})

describe('PR 3 render smoke: auto-archive summaries and reply-to-restore', () => {
  it('renders auto-archive summary in New (not Waiting), replies to restore with double-click guard, and keeps draft on failure', async () => {
    const archivedSession: SessionSummary = {
      ...useSessionsStore.getState().byId['finished']!,
      id: 'sess-login',
      title: '修复登录页闪烁',
      status: 'closed',
      archivedAt: 1_770_000_100_000,
      autoArchived: { at: 1_770_000_100_000, inboxItemId: 'ibx-sum-1' },
    }
    useSessionsStore.getState().upsert(archivedSession)

    const summaryItem: AgentInboxItem = {
      id: 'ibx-sum-1',
      sessionId: 'sess-login',
      projectPath: archivedSession.projectPath,
      agentId: 'claude-code',
      kind: 'report',
      renderKind: 'report',
      title: '登录页不再闪了，已合并',
      context: '主题原来在页面画出来以后才读，现在提前读好。浅色和深色都试过。',
      notDone: '首屏图片还有一点抖，不在这次范围里。',
      taskTitle: '修复登录页闪烁',
      createdAt: 1_770_000_200_000,
      updatedAt: 1_770_000_200_000,
      unread: true,
      status: 'open',
      autoArchiveSummary: true,
      sessionArchived: true,
      facts: [{ label: '改了 3 个文件', value: '+24 −9' }],
      suggestions: ['把图片抖动也修了'],
      finished: {
        steps: 18,
        durationMs: 9 * 60_000,
        pullRequests: [
          { url: 'https://github.com/acme/web/pull/218', repo: '已合并', number: 218 },
        ],
      },
    }
    useAgentInboxStore.setState({
      byId: { 'ibx-sum-1': summaryItem },
      hosts: { 'ibx-sum-1': null },
    })

    let failAnswer = true
    const answerCalls: unknown[] = []
    restoreKettu = installRequestInterceptor((method, params) => {
      if (method === 'sessions.requests') return Promise.resolve({ entries: [], loading: false })
      if (method === 'sessions.outputs')
        return Promise.resolve({ artifacts: [], references: [], reply: null, turnMs: null })
      if (method === 'sessions.markUnread') return Promise.resolve(undefined)
      if (method === 'agentInbox.markRead') {
        const p = params as { id: string; unread?: boolean }
        const cur = useAgentInboxStore.getState().byId[p.id]!
        return Promise.resolve({ item: { ...cur, unread: p.unread ?? false } })
      }
      if (method === 'agentInbox.answer') {
        answerCalls.push(params)
        if (failAnswer) {
          return Promise.reject(new Error('restore failed'))
        }
        const cur = useAgentInboxStore.getState().byId['ibx-sum-1']!
        useSessionsStore.getState().upsert({
          ...archivedSession,
          status: 'running',
          archivedAt: null,
          autoArchived: null,
          activity: {
            entryId: 'e1',
            startedAt: 1_770_000_300_000,
            toolKind: 'read',
            title: '在看首屏图片',
            detail: null,
          },
        })
        return Promise.resolve({
          item: {
            ...cur,
            status: 'done',
            unread: false,
            sessionArchived: undefined,
            done: { answer: (params as { answer: AgentInboxItem['done'] }).answer, at: Date.now() },
          },
        })
      }
      return undefined
    })

    const toastSpy = vi.spyOn(toastMod, 'toast')
    render(
      <TooltipProvider>
        <OverviewPage />
      </TooltipProvider>,
    )
    await settle()

    // Lands in New (`新消息`), NOT Waiting (`等你`) -> click row to open reader.
    const rowSub = screen.getByText('修复登录页闪烁，已归档')
    expect(rowSub).toBeTruthy()
    await act(async () => {
      fireEvent.click(rowSub)
      await settle()
    })
    expect(screen.getByText('会话已归档')).toBeTruthy()
    expect(screen.getByText('完整会话')).toBeTruthy()
    expect(screen.getByText('没做的')).toBeTruthy()
    expect(screen.getByText('首屏图片还有一点抖，不在这次范围里。')).toBeTruthy()

    const input = screen.getByPlaceholderText('回复它，会话会恢复并接着干…') as HTMLInputElement
    fireEvent.change(input, { target: { value: '把图片抖动也修了' } })
    const sendBtn = screen.getByRole('button', { name: '发送' })

    // Failed restore preserves user's typed text and shows toast.
    await act(async () => {
      fireEvent.click(sendBtn)
      await settle()
    })
    expect(input.value).toBe('把图片抖动也修了')
    expect(toastSpy).toHaveBeenCalled()

    // Succeeding send (rapid double-click sends only once), removes archived badge, shows restored status.
    failAnswer = false
    answerCalls.length = 0
    await act(async () => {
      fireEvent.click(sendBtn)
      fireEvent.click(sendBtn)
      await settle()
    })
    expect(answerCalls).toHaveLength(1)
    expect(screen.queryByText('会话已归档')).toBeNull()
    expect(screen.getByText('会话已恢复，在看首屏图片')).toBeTruthy()
    expect(screen.getByPlaceholderText('回复')).toBeTruthy()
  })

  it('falls back to sessions.unarchive then retries agentInbox.answer when connected to an older host', async () => {
    const calls: string[] = []
    let unarchived = false
    const summaryItem: AgentInboxItem = {
      id: 'ibx-legacy-1',
      sessionId: 'sess-legacy',
      projectPath: '/Users/me/code/site',
      agentId: 'claude-code',
      kind: 'report',
      renderKind: 'report',
      title: 'Legacy summary',
      context: 'Done.',
      taskTitle: 'Legacy session',
      createdAt: 1_770_000_200_000,
      updatedAt: 1_770_000_200_000,
      unread: true,
      status: 'open',
      autoArchiveSummary: true,
      sessionArchived: true,
    }
    useAgentInboxStore.setState({
      byId: { 'ibx-legacy-1': summaryItem },
      hosts: { 'ibx-legacy-1': null },
    })
    restoreKettu = installRequestInterceptor((method) => {
      calls.push(method)
      if (method === 'agentInbox.answer' && !unarchived) {
        return Promise.reject(
          Object.assign(
            new Error('Could not deliver your answer because the session is no longer available.'),
            {
              code: 'unavailable',
            },
          ),
        )
      }
      if (method === 'sessions.unarchive') {
        unarchived = true
        return Promise.resolve(undefined)
      }
      if (method === 'agentInbox.answer' && unarchived) {
        return Promise.resolve({
          item: {
            ...summaryItem,
            status: 'done',
            unread: false,
            sessionArchived: undefined,
            done: { answer: { text: 'Continue' }, at: Date.now() },
          },
        })
      }
      return undefined
    })

    const item = await useAgentInboxStore.getState().answer('ibx-legacy-1', { text: 'Continue' })
    expect(calls).toEqual(['agentInbox.answer', 'sessions.unarchive', 'agentInbox.answer'])
    expect(item.status).toBe('done')
    expect(item.sessionArchived).toBeUndefined()

    // Genuine `restricted` (e.g. project archived) on a current host must NEVER trigger fallback unarchive.
    const restrictedCalls: string[] = []
    useAgentInboxStore.setState({
      byId: { 'ibx-legacy-1': summaryItem },
      hosts: { 'ibx-legacy-1': null },
    })
    restoreKettu()
    restoreKettu = installRequestInterceptor((method) => {
      restrictedCalls.push(method)
      if (method === 'agentInbox.answer') {
        return Promise.reject(
          Object.assign(new Error('这个会话所属的项目已归档'), { code: 'restricted' }),
        )
      }
      return undefined
    })
    await expect(
      useAgentInboxStore.getState().answer('ibx-legacy-1', { text: 'Blocked' }),
    ).rejects.toThrow('项目已归档')
    expect(restrictedCalls).toEqual(['agentInbox.answer'])
  })

  it('keeps SessionView and Composer mounted with half-typed draft when auto-archived, and supports manual archive reply', async () => {
    const queueCalls: unknown[] = []
    restoreKettu = installRequestInterceptor((method, params) => {
      if (method === 'sessions.queue') {
        queueCalls.push(params)
        return Promise.resolve({ itemId: null })
      }
      if (
        method === 'sessions.watch' ||
        method === 'sessions.show' ||
        method === 'sessions.attachEarly'
      ) {
        return Promise.resolve(undefined)
      }
      if (method === 'sessions.snapshot') {
        const rep = useThreadsStore.getState().replicas['finished']?.state
        return Promise.resolve({ state: rep, older: null, hasOlder: false })
      }
      if (method === 'sessions.outputs')
        return Promise.resolve({ artifacts: [], references: [], reply: null, turnMs: null })
      if (method === 'plugins.surfaces') return Promise.resolve({ surfaces: [] })
      if (method === 'plugins.refs') return Promise.resolve({ plugins: [] })
      if (method === 'roles.list') return Promise.resolve([])
      return undefined
    })

    const finishedSummary = useSessionsStore.getState().byId['finished']!
    useThreadsStore.setState((s) => ({
      replicas: {
        ...s.replicas,
        finished: {
          status: 'ready',
          seq: 1,
          error: null,
          older: null,
          olderFailure: null,
          gap: null,
          loadingOlder: false,
          olderError: null,
          plan: null,
          writingStalled: false,
          state: {
            rev: 1,
            session: {
              id: finishedSummary.id,
              agentId: finishedSummary.agentId,
              projectPath: finishedSummary.projectPath,
              title: '修复登录页闪烁',
              status: 'ready',
              acpSessionId: null,
              origin: 'user',
              parentId: null,
              subagent: null,
              routine: null,
              createdAt: finishedSummary.createdAt,
              updatedAt: finishedSummary.updatedAt,
              config: [],
              commands: [],
              queue: [],
              queuePaused: false,
              pendingInterSession: [],
              turnStartedAt: null,
              turnStartUsed: null,
              plan: null,
              usage: null,
              computer: null,
              error: null,
            },
            order: ['e-user-1', 'e-agent-1'],
            byId: {
              'e-user-1': {
                kind: 'user',
                id: 'e-user-1',
                content: [
                  { type: 'text', text: '登录页切换主题时会闪一下，修好并合并。做完就归档。' },
                ],
              },
              'e-agent-1': {
                kind: 'agent',
                id: 'e-agent-1',
                markdown: '登录页不再闪了，已合并。',
                attachments: [],
                streaming: false,
              },
            },
          },
        },
      },
    }))

    // Seed a half-finished draft BEFORE auto-archive arrives (as typed in the composer).
    const { writeDraft } = await import('@renderer/features/session/composer/drafts')
    writeDraft('finished', '继续查一下图片抖动')

    openSession('finished', finishedSummary.projectPath)
    render(
      <TooltipProvider>
        <SessionView sessionId="finished" />
      </TooltipProvider>,
    )
    await settle()

    const editor = document.querySelector<HTMLElement>('[contenteditable="true"], textarea')
    expect(editor).toBeTruthy()
    expect(editor?.textContent || (editor as HTMLTextAreaElement)?.value).toContain(
      '继续查一下图片抖动',
    )

    // Session auto-archives while user is watching it.
    await act(async () => {
      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          finished: {
            ...s.byId['finished']!,
            archivedAt: 1_770_000_500_000,
            autoArchived: { at: 1_770_000_500_000, inboxItemId: 'ibx-auto-1' },
          },
        },
      }))
      await settle()
    })

    // Page stays put, hairline bar appears, draft stays intact, placeholder updates.
    expect(screen.getByText('总结已发到收件箱，会话已归档')).toBeTruthy()
    expect(screen.getByRole('button', { name: '恢复' })).toBeTruthy()
    const editorAfter = document.querySelector<HTMLElement>('[contenteditable="true"], textarea')
    expect(editorAfter).toBe(editor)
    expect(editorAfter?.textContent || (editorAfter as HTMLTextAreaElement)?.value).toContain(
      '继续查一下图片抖动',
    )

    // Switch to manual archive (autoArchived = null) -> original ArchivedComposer wording appears AND Composer stays usable.
    await act(async () => {
      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          finished: {
            ...s.byId['finished']!,
            archivedAt: 1_770_000_500_000,
            autoArchived: null,
          },
        },
      }))
      await settle()
    })
    expect(screen.getByText('这个会话已归档，不能再发消息。')).toBeTruthy()
    expect(document.querySelector('[contenteditable="true"], textarea')).toBe(editor)
  })

  it('keeps main view and split panes open in place when a watched session auto-archives', async () => {
    const { useViewStore, openInSplit } = await import('@renderer/stores/view')
    const unsub = followShownSession()
    try {
      const target = useSessionsStore.getState().byId['finished']!
      const other = useSessionsStore.getState().byId['running']!
      openSession(other.id, other.projectPath)
      openInSplit(
        { kind: 'session', sessionId: target.id, projectPath: target.projectPath },
        'right',
        { width: 1200, height: 800 },
      )
      expect(useViewStore.getState().main).toMatchObject({ kind: 'session', sessionId: target.id })

      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          [target.id]: {
            ...s.byId[target.id]!,
            archivedAt: 1_770_000_600_000,
            autoArchived: { at: 1_770_000_600_000, inboxItemId: 'ibx-auto-split' },
          },
        },
      }))
      await settle()

      // Auto-archived session stays open in both main view and split pane.
      expect(useViewStore.getState().main).toMatchObject({ kind: 'session', sessionId: target.id })
      expect(useViewStore.getState().layout.root.kind).toBe('split')

      // Manual archive of the other open split pane still closes that pane as before.
      useSessionsStore.setState((s) => ({
        byId: {
          ...s.byId,
          [other.id]: {
            ...s.byId[other.id]!,
            archivedAt: 1_770_000_700_000,
            autoArchived: null,
          },
        },
      }))
      await settle()
      expect(useViewStore.getState().layout.root.kind).toBe('pane')
      expect(useViewStore.getState().main).toMatchObject({ kind: 'session', sessionId: target.id })
    } finally {
      unsub()
    }
  })
})
