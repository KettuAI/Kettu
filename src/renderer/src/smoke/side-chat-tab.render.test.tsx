import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { SurfaceTabs } from '@renderer/features/shell/surface-tabs'
import SideChatPane from '@renderer/features/side-window/side-chat-pane'
import { i18n } from '@renderer/lib/i18n'
import { useSessionsStore } from '@renderer/stores/sessions'
import { clearSideWindow, setSideWindow, sideWindowOf, useSidesStore } from '@renderer/stores/sides'
import { openDoc, useViewStore } from '@renderer/stores/view'
import { setNewTabOpen } from '@renderer/stores/view-side-tabs'
import { mountGuard, seedStores, settle } from './fixtures'

const APP = '/Users/me/code/app'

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
  useSidesStore.setState({ bySession: {}, active: null, arriving: null, leaving: [] })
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
      away: [],
      front: {},
      free: {},
      zOrder: [],
      setup: { way: 'cached', readOnly: true, rereads: null },
      cannotAskOpen: false,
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
})
