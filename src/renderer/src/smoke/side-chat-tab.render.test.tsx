import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { draftQuotes } from '@renderer/features/session/composer/draft-quotes'
import { readDraft, writeDraft } from '@renderer/features/session/composer/drafts'
import { SurfaceTabs } from '@renderer/features/shell/surface-tabs'
import {
  appendPassageToSide,
  canPickSide,
  openInFloat,
  openNewSide,
  openSideInPanel,
  toggleAllFloats,
} from '@renderer/features/side-window/side-actions'
import SideChatPane from '@renderer/features/side-window/side-chat-pane'
import { computeFloatLayout } from '@renderer/features/side-window/side-layout'
import { bringFloatToFront, setFloatFree } from '@renderer/features/side-window/side-window-actions'
import { i18n } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  clearSideWindow,
  setSideDefaultHome,
  setSideWindow,
  sideWindowOf,
  useSidesStore,
} from '@renderer/stores/sides'
import {
  closeSidePanel,
  openDoc,
  openNewTab,
  toggleSidePane,
  useViewStore,
} from '@renderer/stores/view'
import { setNewTabOpen } from '@renderer/stores/view-side-tabs'
import { mountGuard, seedStores, settle } from './fixtures'

const APP = '/Users/me/code/app'
const originalAgents = window.kettu.agents

function makeSide(
  id: string,
  mainId: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    projectPath: APP,
    agentId: 'claude-code',
    scratch: false,
    origin: 'user',
    parentId: mainId,
    title: 'Timezone check',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    updatedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    routine: null,
    description: null,
    missing: false,
    branch: 'main',
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: `acp-${id}`,
    lastTurn: { stopReason: 'end_turn', durationMs: 900 },
    side: { of: mainId, access: 'read', readAt: 1_700_000_000_000, passages: [] },
    ...overrides,
  } as SessionSummary
}

afterEach(async () => {
  cleanup()
  clearSideWindow('running')
  setNewTabOpen('running', false)
  setSideDefaultHome('float')
  useSidesStore.setState({ bySession: {}, active: null, arriving: null, leaving: [] })
  Object.assign(window.kettu, { agents: originalAgents })
  await i18n.changeLanguage('en')
})

describe('side chat tabs and blank tab smoke', () => {
  it('renders side chat tab states, context bar, blank tab button, and pops last tab to float', async () => {
    seedStores()
    const mainId = 'running'
    const side1 = makeSide('side-tab-1', mainId, { title: 'Timezone check' })
    const side2 = makeSide('side-tab-2', mainId, {
      title: 'Migration question',
      status: 'awaiting_permission',
    })
    useSessionsStore.getState().upsertMany([side1, side2])
    setSideWindow(mainId, {
      floats: [],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [],
      setup: { way: 'cached', readOnly: true, rereads: null },
      cannotAskHome: null,
      digesting: [],
    })
    openDoc(mainId, { kind: 'side', id: side1.id }, { preview: false })
    openDoc(mainId, { kind: 'side', id: side2.id }, { preview: false })
    // Select side1 so side2 stays unselected with its waiting fox dot.
    openDoc(mainId, { kind: 'side', id: side1.id }, { preview: false })

    const guard = mountGuard()
    try {
      const view = render(
        <TooltipProvider>
          <SurfaceTabs panel={mainId} projectPath={APP} maximized={false} />
          <SideChatPane panel={mainId} sessionId={mainId} sideId={side1.id} />
        </TooltipProvider>,
        guard.rootOptions,
      )
      await settle()
      guard.expectNoCrash('side chat tabs and pane in EN')

      expect(view.container.textContent).toContain('Timezone check')
      expect(view.container.textContent).toContain('Migration question')
      // Waiting side chat tab carries a fox status dot.
      expect(view.container.querySelector('.kp-stab__dot[data-tone="fox"]')).not.toBeNull()
      // Context bar exposes Summarize and Pop out.
      expect(view.container.textContent).toContain('Summarize')
      expect(view.container.textContent).toContain('Pop out')

      // Clicking `+` opens the blank tab directly without a dropdown menu.
      const plusBtn = view.container.querySelector<HTMLButtonElement>(
        'button[aria-label="New tab"]',
      )
      expect(plusBtn).not.toBeNull()
      act(() => {
        fireEvent.click(plusBtn!)
      })
      await settle()
      expect(useViewStore.getState().sidePane[mainId]).toBe('surfaces')

      // Switch to zh-CN and verify Chinese labels render cleanly.
      await act(async () => {
        await i18n.changeLanguage('zh-CN')
      })
      await settle()
      expect(view.container.textContent).toContain('新标签页')
      expect(view.container.textContent).toContain('变成浮窗')

      // Popping side1 to a float moves it out of sideDocs and into floats.
      const popBtn = [...view.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('变成浮窗'),
      )
      expect(popBtn).not.toBeNull()
      act(() => {
        fireEvent.click(popBtn!)
      })
      await settle()
      expect(sideWindowOf(mainId).floats).toContain(side1.id)
      expect((useViewStore.getState().sideDocs[mainId] ?? []).some((d) => d.id === side1.id)).toBe(
        false,
      )
      guard.expectNoCrash('side chat tab pop to float in zh-CN')
    } finally {
      guard.restore()
    }
  })

  it('drops late panel sideOpen when user switches to Files or closes the panel while waiting', async () => {
    seedStores()
    const mainId = 'running'
    setSideWindow(mainId, {
      floats: [],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [],
      setup: { way: 'cached', readOnly: true, rereads: null },
      cannotAskHome: null,
      digesting: [],
    })

    const resolvers: Array<(summary: SessionSummary) => void> = []
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn((method: string) => {
          if (method === 'sessions.sideOpen') {
            return new Promise<SessionSummary>((resolve) => {
              resolvers.push(resolve)
            })
          }
          return Promise.resolve(undefined)
        }),
      },
    })

    // Case 1: Start opening a side chat from blank tab, then switch to Files before sideOpen returns.
    openNewTab(mainId)
    expect(useViewStore.getState().sidePane[mainId]).toBe('surfaces')
    openNewSide(mainId, { home: 'panel' })
    toggleSidePane(mainId, 'files', true)
    expect(useViewStore.getState().sidePane[mainId]).toBe('files')

    await act(async () => {
      resolvers.shift()!(
        makeSide('late-panel-1', mainId, { side: { of: mainId, access: 'read', readAt: null } }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(useViewStore.getState().sidePane[mainId]).toBe('files')
    expect(
      (useViewStore.getState().sideDocs[mainId] ?? []).some((d) => d.id === 'late-panel-1'),
    ).toBe(false)

    // Case 2: Start opening a side chat from blank tab, then close the panel before sideOpen returns.
    openNewTab(mainId)
    openNewSide(mainId, { home: 'panel' })
    closeSidePanel(mainId)
    expect(useViewStore.getState().sidePane[mainId]).toBeUndefined()

    await act(async () => {
      resolvers.shift()!(
        makeSide('late-panel-2', mainId, { side: { of: mainId, access: 'read', readAt: null } }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(useViewStore.getState().sidePane[mainId]).toBeUndefined()
    expect(
      (useViewStore.getState().sideDocs[mainId] ?? []).some((d) => d.id === 'late-panel-2'),
    ).toBe(false)
  })

  it('preserves question and passage in draft without sending when panel open is aborted or fails', async () => {
    seedStores()
    const mainId = 'running'
    writeDraft(mainId, '')
    setSideWindow(mainId, {
      floats: [],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [],
      setup: null,
      cannotAskHome: null,
      digesting: [],
    })

    let resolveSides!: (res: {
      sides: SessionSummary[]
      way: 'cached'
      readOnly: true
      rereads: null
    }) => void
    let resolveOpen!: (summary: SessionSummary) => void
    let failNextOpen = false
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn((method: string) => {
          if (method === 'sessions.sides') {
            return new Promise((resolve) => {
              resolveSides = resolve
            })
          }
          if (method === 'sessions.sideOpen') {
            if (failNextOpen) return Promise.reject(new Error('network down'))
            return new Promise<SessionSummary>((resolve) => {
              resolveOpen = resolve
            })
          }
          return Promise.resolve(undefined)
        }),
      },
    })

    // 1. Aborted during loadSides -> continues opening blank chat and stashes question + passage without hijacking UI or sending.
    openNewTab(mainId)
    openNewSide(mainId, {
      home: 'panel',
      question: 'Why did this fail?',
      passage: { text: 'Error trace', entryId: 'e-1', start: 0, end: 11 },
    })
    toggleSidePane(mainId, 'files', true)
    expect(useViewStore.getState().sidePane[mainId]).toBe('files')

    await act(async () => {
      resolveSides({ sides: [], way: 'cached', readOnly: true, rereads: null })
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      resolveOpen(
        makeSide('stashed-panel-1', mainId, { side: { of: mainId, access: 'read', readAt: null } }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(useViewStore.getState().sidePane[mainId]).toBe('files')
    expect(
      (useViewStore.getState().sideDocs[mainId] ?? []).some((d) => d.id === 'stashed-panel-1'),
    ).toBe(false)
    expect(readDraft('stashed-panel-1')).toContain('Why did this fail?')
    expect(draftQuotes('stashed-panel-1').some((q) => q.text === 'Error trace')).toBe(true)
    expect(useSidesStore.getState().arriving).toBeNull()

    // 2. Request failure restores question to main composer without overwriting what the user typed meanwhile.
    failNextOpen = true
    writeDraft(mainId, 'User kept typing')
    openNewSide(mainId, { home: 'panel', question: 'Keep this question too' })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(readDraft(mainId)).toContain('User kept typing')
    expect(readDraft(mainId)).toContain('Keep this question too')
    expect(useSidesStore.getState().arriving).toBeNull()
  })

  it('preserves question and passage in draft without sending when float open is hidden or fails', async () => {
    seedStores()
    const mainId = 'running'
    writeDraft(mainId, '')
    setSideWindow(mainId, {
      floats: [],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [],
      setup: { way: 'cached', readOnly: true, rereads: null },
      cannotAskHome: null,
      digesting: [],
    })

    let resolveOpen!: (summary: SessionSummary) => void
    let failNextOpen = false
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn((method: string) => {
          if (method === 'sessions.sideOpen') {
            if (failNextOpen) return Promise.reject(new Error('host offline'))
            return new Promise<SessionSummary>((resolve) => {
              resolveOpen = resolve
            })
          }
          return Promise.resolve(undefined)
        }),
      },
    })

    // 1. User starts opening a float with question + passage, then hides all floats via Mod+J before sideOpen returns.
    openNewSide(mainId, {
      home: 'float',
      question: 'Check timezone math',
      passage: { text: 'UTC midnight', entryId: 'e-2', start: 0, end: 12 },
    })
    expect(sideWindowOf(mainId).pending).toHaveLength(1)
    toggleAllFloats(mainId)
    expect(sideWindowOf(mainId).pending).toEqual([])
    expect(sideWindowOf(mainId).floats).toEqual([])

    await act(async () => {
      resolveOpen(
        makeSide('stashed-float-1', mainId, { side: { of: mainId, access: 'read', readAt: null } }),
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    // Floats stay closed, question + passage are stashed in the blank side chat draft, and nothing auto-sends.
    expect(sideWindowOf(mainId).floats).toEqual([])
    expect(readDraft('stashed-float-1')).toContain('Check timezone math')
    expect(draftQuotes('stashed-float-1').some((q) => q.text === 'UTC midnight')).toBe(true)
    expect(useSidesStore.getState().arriving).toBeNull()

    // 2. Request failure preserves question in main draft without overwriting newly typed text.
    failNextOpen = true
    writeDraft(mainId, 'New main text')
    openNewSide(mainId, { home: 'float', question: 'Survive error' })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(readDraft(mainId)).toContain('New main text')
    expect(readDraft(mainId)).toContain('Survive error')
    expect(useSidesStore.getState().arriving).toBeNull()
  })

  it('restores free positions, front stack choice, and zOrder on Mod+J, dropping moved/deleted chats and clamping to area', () => {
    seedStores()
    const mainId = 'running'
    const s1 = makeSide('s1', mainId, { title: 'One' })
    const s2 = makeSide('s2', mainId, { title: 'Two' })
    const s3 = makeSide('s3', mainId, { title: 'Three' })
    const s4 = makeSide('s4', mainId, { title: 'Four' })
    useSessionsStore.getState().upsertMany([s1, s2, s3, s4])

    openInFloat(mainId, s1.id)
    openInFloat(mainId, s2.id)
    openInFloat(mainId, s3.id)
    openInFloat(mainId, s4.id)
    // Drag s1 out of auto layout to a wide-area position and bring s2 to the front of column 0.
    setFloatFree(mainId, s1.id, { right: 640, bottom: 180, width: 460, height: 380 })
    bringFloatToFront(mainId, s2.id, 0)

    const before = sideWindowOf(mainId)
    expect(before.free[s1.id]).toEqual({ right: 640, bottom: 180, width: 460, height: 380 })
    expect(before.front[0]).toBe(s2.id)

    // First Mod+J puts all floats away with their layout preserved.
    toggleAllFloats(mainId)
    const hidden = sideWindowOf(mainId)
    expect(hidden.floats).toEqual([])
    expect(hidden.away?.floats).toEqual([s1.id, s2.id, s3.id, s4.id])
    expect(hidden.away?.free[s1.id]).toEqual({ right: 640, bottom: 180, width: 460, height: 380 })
    expect(hidden.away?.front[0]).toBe(s2.id)

    // While hidden, move s3 to the side panel and remove s4 from sessions.
    openSideInPanel(mainId, s3.id)
    useSessionsStore.setState((s) => {
      const byId = { ...s.byId }
      delete byId[s4.id]
      return { byId }
    })

    // Second Mod+J brings s1 and s2 back with their exact free, front, and zOrder.
    toggleAllFloats(mainId)
    const restored = sideWindowOf(mainId)
    expect(restored.floats).toEqual([s1.id, s2.id])
    expect(restored.free[s1.id]).toEqual({ right: 640, bottom: 180, width: 460, height: 380 })
    expect(restored.front[0]).toBe(s2.id)
    expect(restored.zOrder).toEqual([s1.id, s2.id])
    expect(useSidesStore.getState().active).toBe(s2.id)

    // Clamping to a smaller main area keeps the restored free float inside bounds.
    const placements = computeFloatLayout({
      keys: restored.floats,
      freeMap: restored.free,
      frontMap: restored.front,
      zOrder: restored.zOrder,
      measuredHeights: {},
      areaWidth: 760,
      areaHeight: 500,
    })
    const freePlacement = placements.get(s1.id)!
    expect(freePlacement.right + freePlacement.width).toBeLessThanOrEqual(760 - 8)
    expect(freePlacement.bottom + (freePlacement.height ?? 0)).toBeLessThanOrEqual(500 - 8)
  })

  it('preserves passage on appendPassageToSide fallback and blocks cleanly when four floats are full', () => {
    seedStores()
    const mainId = 'running'
    const target = makeSide('target-closed', mainId, { title: 'Closed chat' })
    const f1 = makeSide('f1', mainId)
    const f2 = makeSide('f2', mainId)
    const f3 = makeSide('f3', mainId)
    const f4 = makeSide('f4', mainId)
    useSessionsStore.getState().upsertMany([target, f1, f2, f3, f4])
    writeDraft(target.id, '')

    // Target is neither in floats nor in panel -> fallback opens it and preserves the quoted passage.
    expect(
      appendPassageToSide(mainId, target.id, {
        text: 'Important excerpt',
        entryId: 'e-9',
        start: 0,
        end: 17,
      }),
    ).toBe(true)
    expect(sideWindowOf(mainId).floats).toContain(target.id)
    expect(readDraft(target.id)).not.toBe('')

    // When 4 floats are already open, canPickSide refuses a 5th closed chat without losing selection.
    clearSideWindow(mainId)
    openInFloat(mainId, f1.id)
    openInFloat(mainId, f2.id)
    openInFloat(mainId, f3.id)
    openInFloat(mainId, f4.id)
    writeDraft(target.id, '')
    expect(canPickSide(mainId, target.id)).toBe(false)
    expect(
      appendPassageToSide(mainId, target.id, {
        text: 'Should not drop',
        entryId: 'e-10',
        start: 0,
        end: 15,
      }),
    ).toBe(false)
    expect(readDraft(target.id)).toBe('')
  })

  it('shows the cannot-ask explanation inside the side panel when opened from the panel', async () => {
    seedStores()
    const mainId = 'running'
    setSideWindow(mainId, {
      floats: [],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [],
      setup: { way: 'separate', readOnly: false, rereads: null },
      cannotAskHome: null,
      digesting: [],
    })
    openNewTab(mainId)
    useViewStore.setState({ sidePaneMaximized: true })

    await act(async () => {
      openSideInPanel(mainId)
      await Promise.resolve()
    })

    expect(sideWindowOf(mainId).cannotAskHome).toBe('panel')
    expect(useViewStore.getState().sidePane[mainId]).toBe('side')
    const guard = mountGuard()
    try {
      const view = render(
        <TooltipProvider>
          <SurfaceTabs panel={mainId} projectPath={APP} maximized />
          <SideChatPane panel={mainId} sessionId={mainId} sideId={null} />
        </TooltipProvider>,
        guard.rootOptions,
      )
      await settle()
      expect(view.container.querySelector('.ks-side__cannot')).not.toBeNull()
      guard.expectNoCrash('cannot-ask notice inside maximized side panel')
    } finally {
      guard.restore()
    }
  })
})
