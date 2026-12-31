// Verifies side-chat arrival focus/send waits until the lazy SideComposerBridge mounts across
// floats, panel tabs, stacked back floats, and close/switch races.
import { act, cleanup, render } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId, ThreadState } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { clearDraft } from '@renderer/features/session/composer/drafts'
import { openInFloat, openNewSide } from '@renderer/features/side-window/side-actions'
import SideChatPane from '@renderer/features/side-window/side-chat-pane'
import SideFloats from '@renderer/features/side-window/side-floats'
import { setSideComposerBridgeLoaderForTest } from '@renderer/features/side-window/side-lazy'
import {
  bringFloatToFront,
  hideFloat,
  switchFloatSide,
} from '@renderer/features/side-window/side-window-actions'
import { applyLanguage } from '@renderer/lib/i18n'
import { setPendingSwitch, useAgentSwitchStore } from '@renderer/stores/agent-switch'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  clearSideWindow,
  setSideDefaultHome,
  setSideWindow,
  useSidesStore,
} from '@renderer/stores/sides'
import { useThreadsStore } from '@renderer/stores/threads'
import { closeSidePanel, useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

// happy-dom fires selectionchange synchronously inside Selection.collapse(), re-entering CodeMirror updates.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())

function delaySideComposerBridge(): { gate: Promise<void>; release: () => void } {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  setSideComposerBridgeLoaderForTest(() =>
    gate.then(() => import('@renderer/features/side-window/side-composer-bridge')),
  )
  return { gate, release }
}

function makeSideSummary(id: string, parentId: string, asked = false): SessionSummary {
  return {
    id,
    agentId: 'claude-code' as AgentId,
    projectPath: '/Users/me/code/app',
    scratch: false,
    title: asked ? 'Earlier question' : '',
    status: 'ready',
    attention: 'none',
    permissionCount: 0,
    createdAt: 1_770_000_000_000,
    updatedAt: 1_770_000_000_000,
    parentId,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: 'main',
    pr: null,
    cache: null,
    model: 'claude-sonnet',
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: asked ? `acp-${id}` : '',
    side: { of: parentId, access: 'read', readAt: asked ? 1_770_000_000_000 : null },
  }
}

function makeThreadState(summary: SessionSummary): ThreadState {
  return {
    session: {
      id: summary.id,
      agentId: summary.agentId,
      projectPath: summary.projectPath,
      acpSessionId: summary.acpSessionId,
      title: summary.title || null,
      status: 'ready',
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      parentId: summary.parentId,
      origin: 'user',
      subagent: null,
      routine: null,
      config: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'claude-sonnet',
          choices: [{ value: 'claude-sonnet', name: 'Sonnet' }],
        },
      ],
      commands: [],
      usage: null,
      queue: [],
      queuePaused: false,
      provider: null,
      pendingProvider: null,
      role: null,
      suggestion: null,
    },
    order: [],
    byId: {},
  }
}

function seedThread(summary: SessionSummary): void {
  const state = makeThreadState(summary)
  useThreadsStore.setState((prev) => ({
    replicas: {
      ...prev.replicas,
      [summary.id]: {
        state,
        seq: 1,
        epoch: 'test-epoch',
        status: 'ready',
        error: null,
        older: null,
        loadingOlder: false,
        olderFailure: null,
        gap: null,
        plan: null,
        writingStalled: false,
      },
    },
  }))
}

async function flushFrames(count = 3): Promise<void> {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    })
  }
}

function seedEmptySides(mainId: string): void {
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
}

describe('Side chat arrival with lazy SideComposerBridge', () => {
  const originalAgents = window.kettu.agents
  const mainId = 'running'
  let guard: ReturnType<typeof mountGuard>
  let sentRequests: Array<{ method: string; sessionId: string; text: string }>

  beforeEach(async () => {
    applyLanguage('en')
    seedStores()
    sentRequests = []
    setSideDefaultHome('float')
    useSidesStore.setState({ bySession: {}, active: null, arriving: null, leaving: [] })
    await settle()
    guard = mountGuard()
  })

  afterEach(() => {
    cleanup()
    setSideComposerBridgeLoaderForTest(null)
    clearDraft('side-a')
    clearDraft('side-b')
    clearSideWindow(mainId)
    closeSidePanel(mainId)
    setSideDefaultHome('float')
    useAgentSwitchStore.setState({ pending: {}, providers: {} })
    useSidesStore.setState({ bySession: {}, active: null, arriving: null, leaving: [] })
    Object.assign(window.kettu, { agents: originalAgents })
    guard.restore()
  })

  function installHostStub(sidesById: Record<string, SessionSummary>): void {
    Object.assign(window.kettu, {
      agents: {
        ...originalAgents,
        request: vi.fn((method: string, params: Record<string, unknown>) => {
          if (method === 'sessions.sides') {
            return Promise.resolve({
              way: 'cached',
              readOnly: true,
              rereads: null,
              sides: Object.values(sidesById),
            })
          }
          if (method === 'sessions.sideOpen') {
            const blank = Object.values(sidesById).find((s) => s.side?.readAt === null)
            return Promise.resolve(blank)
          }
          if (method === 'sessions.open' || method === 'sessions.snapshot') {
            const id = String(params?.sessionId ?? '')
            const summary = sidesById[id]
            if (summary) {
              const state = makeThreadState(summary)
              return Promise.resolve({
                session: state.session,
                entries: [],
                seq: 1,
                epoch: 'test-epoch',
                hostNow: 1_770_000_000_000,
                older: null,
                plan: null,
              })
            }
          }
          if (method === 'sessions.send' || method === 'sessions.queue') {
            const content = (params?.content as Array<{ type: string; text?: string }>) ?? []
            const text = content
              .filter((part) => part.type === 'text')
              .map((part) => part.text ?? '')
              .join('\n')
            sentRequests.push({
              method,
              sessionId: String(params?.sessionId ?? ''),
              text,
            })
            return Promise.resolve({ itemId: null })
          }
          return originalAgents.request(method as never, params as never)
        }),
      },
    })
  }

  it('waits until delayed SideComposerBridge mounts before sending once and focusing in a float', async () => {
    const bridge = delaySideComposerBridge()
    const sideA = makeSideSummary('side-a', mainId, false)
    useSessionsStore.getState().upsert(sideA)
    installHostStub({ [sideA.id]: sideA })
    seedEmptySides(mainId)

    const view = render(
      <StrictMode>
        <TooltipProvider>
          <SideFloats sessionId={mainId} />
        </TooltipProvider>
      </StrictMode>,
      guard.rootOptions,
    )

    // Open side chat with an immediate question (same path as /btw, /side, suggested prompts).
    await act(async () => {
      openNewSide(mainId, { home: 'float', question: 'Why did the build fail?' })
    })
    // Thread replica arrives BEFORE SideComposerBridge resolves.
    act(() => seedThread(sideA))
    await flushFrames(3)

    // Arrival must wait while the lazy bridge has not mounted yet.
    expect(sentRequests).toHaveLength(0)
    expect(useSidesStore.getState().arriving).toEqual({ id: sideA.id, send: true })

    // Resolve the lazy bridge: composer mounts, takes focus, and sends exactly once.
    await act(async () => {
      bridge.release()
      await bridge.gate
    })
    await vi.waitFor(() => expect(sentRequests).toHaveLength(1))
    await flushFrames(2)

    expect(sentRequests).toEqual([
      expect.objectContaining({ sessionId: sideA.id, text: 'Why did the build fail?' }),
    ])
    expect(useSidesStore.getState().arriving).toBeNull()
    const sideComposer = view.container.querySelector('[data-side-window] .ui-ccc')
    expect(sideComposer).not.toBeNull()
    expect(sideComposer?.contains(document.activeElement)).toBe(true)
    guard.expectNoCrash('delayed bridge load in float sends once and focuses side composer')
  })

  it('waits until delayed SideComposerBridge mounts before sending once and focusing in a panel tab', async () => {
    const bridge = delaySideComposerBridge()
    const sideA = makeSideSummary('side-a', mainId, false)
    useSessionsStore.getState().upsert(sideA)
    installHostStub({ [sideA.id]: sideA })
    seedEmptySides(mainId)

    await act(async () => {
      openNewSide(mainId, { home: 'panel', question: 'Explain this panel flow' })
    })
    act(() => seedThread(sideA))

    const view = render(
      <StrictMode>
        <TooltipProvider>
          <SideChatPane panel={mainId} sessionId={mainId} sideId={sideA.id} />
        </TooltipProvider>
      </StrictMode>,
      guard.rootOptions,
    )
    await flushFrames(3)

    expect(useViewStore.getState().sidePane[mainId]).toBe('side')
    expect(sentRequests).toHaveLength(0)
    expect(useSidesStore.getState().arriving).toEqual({ id: sideA.id, send: true })

    await act(async () => {
      bridge.release()
      await bridge.gate
    })
    await vi.waitFor(() => expect(sentRequests).toHaveLength(1))
    await flushFrames(2)

    expect(sentRequests).toEqual([
      expect.objectContaining({ sessionId: sideA.id, text: 'Explain this panel flow' }),
    ])
    expect(useSidesStore.getState().arriving).toBeNull()
    const sideComposer = view.container.querySelector('.ks-side-pane .ui-ccc')
    expect(sideComposer).not.toBeNull()
    expect(sideComposer?.contains(document.activeElement)).toBe(true)
    guard.expectNoCrash('delayed bridge load in panel tab sends once and focuses side composer')
  })

  it('does not let an inert back float consume arriving or steal focus until brought to front', async () => {
    const sideA = makeSideSummary('side-a', mainId, true)
    const sideB = makeSideSummary('side-b', mainId, true)
    useSessionsStore.getState().upsertMany([sideA, sideB])
    installHostStub({ [sideA.id]: sideA, [sideB.id]: sideB })
    seedEmptySides(mainId)
    seedThread(sideA)
    seedThread(sideB)

    // In default single-column layout (areaWidth = 0), opening sideA then sideB stacks sideA behind sideB.
    openInFloat(mainId, sideA.id)
    openInFloat(mainId, sideB.id)

    const view = render(
      <StrictMode>
        <TooltipProvider>
          <SideFloats sessionId={mainId} />
        </TooltipProvider>
      </StrictMode>,
      guard.rootOptions,
    )
    await settle()
    await flushFrames(3)

    const backWin = view.container.querySelector(`[data-side-id="${sideA.id}"]`)
    const frontWin = view.container.querySelector(`[data-side-id="${sideB.id}"]`)
    expect(backWin?.hasAttribute('data-back')).toBe(true)
    expect(frontWin?.hasAttribute('data-back')).toBe(false)
    expect(frontWin?.querySelector('.ui-ccc')?.contains(document.activeElement)).toBe(true)

    // Setting arriving for the inert back float must NOT consume it or steal focus from frontWin.
    act(() => {
      useSidesStore.setState({ arriving: { id: sideA.id, send: false } })
    })
    await flushFrames(2)
    expect(useSidesStore.getState().arriving).toEqual({ id: sideA.id, send: false })
    expect(frontWin?.querySelector('.ui-ccc')?.contains(document.activeElement)).toBe(true)

    // Bringing sideA to the front removes inert and focuses sideA's composer.
    act(() => {
      bringFloatToFront(mainId, sideA.id, 0)
    })
    await flushFrames(2)
    expect(useSidesStore.getState().arriving).toBeNull()
    expect(backWin?.hasAttribute('data-back')).toBe(false)
    expect(backWin?.querySelector('.ui-ccc')?.contains(document.activeElement)).toBe(true)
    guard.expectNoCrash('inert back float does not steal focus until brought to front')
  })

  it('does not send if the float closes while SideComposerBridge is still loading', async () => {
    const bridge = delaySideComposerBridge()
    const sideA = makeSideSummary('side-a', mainId, false)
    useSessionsStore.getState().upsert(sideA)
    installHostStub({ [sideA.id]: sideA })
    seedEmptySides(mainId)

    const view = render(
      <StrictMode>
        <TooltipProvider>
          <SideFloats sessionId={mainId} />
        </TooltipProvider>
      </StrictMode>,
      guard.rootOptions,
    )

    await act(async () => {
      openNewSide(mainId, { home: 'float', question: 'Must not fire after close' })
    })
    act(() => seedThread(sideA))
    await flushFrames(2)
    expect(sentRequests).toHaveLength(0)

    // Hide the float before the bridge finishes loading.
    act(() => {
      hideFloat(mainId, sideA.id)
    })
    await flushFrames(1)

    await act(async () => {
      bridge.release()
      await bridge.gate
    })
    await flushFrames(2)

    expect(useSidesStore.getState().arriving).toBeNull()
    expect(sentRequests).toHaveLength(0)

    // Re-opening the float without a question must not send the stale question.
    act(() => {
      openInFloat(mainId, sideA.id)
    })
    await flushFrames(3)
    expect(sentRequests).toHaveLength(0)
    expect(view.container.querySelector(`[data-side-id="${sideA.id}"]`)).not.toBeNull()
    guard.expectNoCrash('closing float while bridge loads cancels pending arrival')
  })

  it('does not send if the panel tab closes while SideComposerBridge is still loading', async () => {
    const bridge = delaySideComposerBridge()
    const sideA = makeSideSummary('side-a', mainId, false)
    useSessionsStore.getState().upsert(sideA)
    installHostStub({ [sideA.id]: sideA })
    seedEmptySides(mainId)

    await act(async () => {
      openNewSide(mainId, { home: 'panel', question: 'Must not fire after panel close' })
    })
    act(() => seedThread(sideA))

    render(
      <StrictMode>
        <TooltipProvider>
          <SideChatPane panel={mainId} sessionId={mainId} sideId={sideA.id} />
        </TooltipProvider>
      </StrictMode>,
      guard.rootOptions,
    )
    await flushFrames(2)
    expect(sentRequests).toHaveLength(0)

    // Close the side panel while the pane is still mounted (simulating close glide) and before bridge loads.
    act(() => {
      closeSidePanel(mainId)
    })
    await flushFrames(1)

    await act(async () => {
      bridge.release()
      await bridge.gate
    })
    await flushFrames(2)

    expect(useSidesStore.getState().arriving).toBeNull()
    expect(sentRequests).toHaveLength(0)
    guard.expectNoCrash('closing panel tab while bridge loads cancels pending arrival')
  })

  it('does not send to another side chat when switching a float while SideComposerBridge is loading', async () => {
    const bridge = delaySideComposerBridge()
    const sideA = makeSideSummary('side-a', mainId, false)
    const sideB = makeSideSummary('side-b', mainId, true)
    useSessionsStore.getState().upsertMany([sideA, sideB])
    installHostStub({ [sideA.id]: sideA, [sideB.id]: sideB })
    seedEmptySides(mainId)

    const view = render(
      <StrictMode>
        <TooltipProvider>
          <SideFloats sessionId={mainId} />
        </TooltipProvider>
      </StrictMode>,
      guard.rootOptions,
    )

    await act(async () => {
      openNewSide(mainId, { home: 'float', question: 'Belongs only to side A' })
    })
    act(() => {
      seedThread(sideA)
      seedThread(sideB)
    })
    await flushFrames(2)
    expect(sentRequests).toHaveLength(0)

    // Switch this float slot in place to side B before the bridge finishes loading.
    act(() => {
      switchFloatSide(mainId, sideA.id, sideB.id)
    })

    await act(async () => {
      bridge.release()
      await bridge.gate
    })
    await flushFrames(3)

    expect(sentRequests).toHaveLength(0)
    expect(useSidesStore.getState().arriving).toBeNull()
    const sideComposer = view.container.querySelector(`[data-side-id="${sideB.id}"] .ui-ccc`)
    expect(sideComposer).not.toBeNull()
    expect(sideComposer?.contains(document.activeElement)).toBe(true)
    guard.expectNoCrash('switching float while bridge loads does not send to the new side')
  })

  it('keeps staged model banners and SideBlank uncached cost independent across a float and a panel tab', async () => {
    const sideFloat = makeSideSummary('side-a', mainId, false)
    const sidePanel = makeSideSummary('side-b', mainId, false)
    useSessionsStore.getState().upsertMany([sideFloat, sidePanel])
    installHostStub({ [sideFloat.id]: sideFloat, [sidePanel.id]: sidePanel })
    setSideWindow(mainId, {
      floats: [sideFloat.id],
      pending: [],
      away: null,
      front: {},
      free: {},
      zOrder: [sideFloat.id],
      setup: { way: 'uncached', readOnly: true, rereads: 12_000 },
      cannotAskHome: null,
      digesting: [],
    })
    seedThread(sideFloat)
    seedThread(sidePanel)

    const { openDoc } = await import('@renderer/stores/view')
    act(() => {
      openDoc(mainId, { kind: 'side', id: sidePanel.id }, { preview: false })
    })

    const view = render(
      <StrictMode>
        <TooltipProvider>
          <SideFloats sessionId={mainId} />
          <SideChatPane panel={mainId} sessionId={mainId} sideId={sidePanel.id} />
        </TooltipProvider>
      </StrictMode>,
      guard.rootOptions,
    )
    await settle()
    await flushFrames(3)

    const floatEl = view.container.querySelector(`[data-side-id="${sideFloat.id}"]`)!
    const panelEl = view.container.querySelector('.ks-side-pane')!
    expect(floatEl).not.toBeNull()
    expect(panelEl).not.toBeNull()

    // Before switching either: both uncached blanks show side.cost and no model banner.
    expect(floatEl.querySelector('.ks-side__cost')).not.toBeNull()
    expect(panelEl.querySelector('.ks-side__cost')).not.toBeNull()
    expect(floatEl.querySelector('[data-side-model-banner]')).toBeNull()
    expect(panelEl.querySelector('[data-side-model-banner]')).toBeNull()

    // Stage a different agent on the panel tab only: panel shows takeover banner & hides SideBlank cost; float is untouched.
    act(() => {
      setPendingSwitch(sidePanel.id, {
        agentId: 'codex' as AgentId,
        values: {},
        summarize: false,
      })
    })
    await flushFrames(2)

    expect(panelEl.querySelector('[data-side-model-banner]')).not.toBeNull()
    expect(panelEl.querySelector('.ks-side__cost')).toBeNull()
    expect(floatEl.querySelector('[data-side-model-banner]')).toBeNull()
    expect(floatEl.querySelector('.ks-side__cost')).not.toBeNull()

    // Reverting panel restores its SideBlank cost while leaving float untouched.
    act(() => {
      setPendingSwitch(sidePanel.id, null)
    })
    await flushFrames(2)
    expect(panelEl.querySelector('[data-side-model-banner]')).toBeNull()
    expect(panelEl.querySelector('.ks-side__cost')).not.toBeNull()
    guard.expectNoCrash('float and panel side chats keep model banners and blank cost independent')
  })
})
