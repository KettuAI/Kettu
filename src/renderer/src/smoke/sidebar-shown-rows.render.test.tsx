import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { SidebarList } from '@renderer/features/sidebar/app-sidebar'
import { applyLanguage } from '@renderer/lib/i18n'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { clearSelection, useSessionSelection } from '@renderer/stores/session-selection'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const SITE = '/Users/me/code/site'
MotionGlobalConfig.skipAnimations = true

let template: SessionSummary
const initialView = useViewStore.getState()

const setSessions = (...list: (Partial<SessionSummary> & { id: string })[]) =>
  useSessionsStore.setState({
    byId: Object.fromEntries(
      list.map((patch, at) => [
        patch.id,
        { ...template, title: patch.id, updatedAt: 1_000 - at, ...patch },
      ]),
    ),
  })

const patchSession = (id: string, patch: Partial<SessionSummary>) =>
  act(() =>
    useSessionsStore.setState((s) => ({ byId: { ...s.byId, [id]: { ...s.byId[id]!, ...patch } } })),
  )

const running = { status: 'running', phase: 'working' } as const

async function mount() {
  const guard = mountGuard()
  const { container } = render(
    <TooltipProvider>
      <SidebarList />
    </TooltipProvider>,
    guard.rootOptions,
  )
  await settle()
  guard.expectNoCrash('Sidebar list')
  guard.restore()
  const row = (id: string) =>
    container.querySelector<HTMLElement>(`[data-sidebar-row][data-session-id="${id}"]`)
  const stops = () =>
    [...container.querySelectorAll<HTMLElement>('[data-sidebar-row][tabindex="0"]')].map(
      (at) => at.dataset['sessionId'] ?? at.dataset['sidebarGroup'],
    )
  const more = () => container.querySelector<HTMLElement>('.kettu-side-more')!
  return { container, row, stops, more }
}

const picked = () => useSessionSelection.getState().ids

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  await settle()
  useHostsStore.setState((s) => ({ status: s.status && { ...s.status, hosts: [] } }))
  useProjectsStore.setState((s) => ({
    projects: s.projects.filter((project) => project.path === SITE),
  }))
  const finished = useSessionsStore.getState().byId['finished']!
  template = { ...finished, attention: 'none', status: 'ready', projectPath: SITE }
})

afterEach(() => {
  cleanup()
  clearSelection()
  useViewStore.setState(initialView, true)
})

const eight = (last: Partial<SessionSummary>) =>
  Array.from({ length: 8 }, (_, at) => ({ id: `S${at + 1}`, ...(at === 7 ? last : {}) }))

describe('the rows a Shift-click picks', () => {
  it('are only those in view, and leave the selection with it (#10137)', async () => {
    setSessions(...eight(running))
    act(() => useViewStore.setState({ activeSessionsFirst: false }))
    const { row, more } = await mount()
    expect(row('S6')).toBeNull()
    fireEvent.click(row('S5')!, { ctrlKey: true, metaKey: true })
    fireEvent.click(row('S8')!, { shiftKey: true })
    expect(picked()).toEqual(['S5', 'S8'])

    // Done, its row goes behind "Show 3 more".
    patchSession('S8', { status: 'ready', phase: undefined })
    await settle()
    expect(row('S8')).toBeNull()
    expect(picked()).toEqual(['S5'])

    fireEvent.click(more())
    await settle()
    fireEvent.click(row('S8')!, { shiftKey: true })
    expect(picked()).toEqual(['S5', 'S6', 'S7', 'S8'])
    act(() => useViewStore.setState({ collapsedProjects: { [SITE]: true } }))
    await settle()
    expect(picked()).toEqual([])
  })
})

describe("the list's Tab stop", () => {
  it('is a globally pinned row when a filter leaves only that (#10143)', async () => {
    setSessions({ id: 'A' }, { id: 'B', ...running, pinnedAt: 5, pinScope: 'global' })
    act(() => useViewStore.setState({ main: { kind: 'session', sessionId: 'A' } as never }))
    const { row, stops } = await mount()
    expect(stops()).toEqual(['A'])
    act(() => useViewStore.setState({ sessionStatusFilters: ['running'] }))
    await settle()
    expect(row('A')).toBeNull()
    expect(stops()).toEqual(['B'])
    act(() => useViewStore.setState({ sessionStatusFilters: [] }))
    await settle()
    expect(stops()).toEqual(['A'])
  })

  it('leaves the session in front once "Show less" hides it (#10143)', async () => {
    setSessions(...eight({}))
    act(() =>
      useViewStore.setState({
        main: { kind: 'session', sessionId: 'S8' } as never,
        allRowsShown: { [SITE]: true },
      }),
    )
    const { row, stops, more } = await mount()
    expect(stops()).toEqual(['S8'])
    fireEvent.click(more())
    await settle()
    expect(row('S8')).toBeNull()
    expect(stops()).toEqual([SITE])
  })
})

describe('a parent that waits for its quota', () => {
  it('shows it with its sub-sessions folded', async () => {
    const lastTurn = { reason: 'limit', endedAt: 1, continuesAt: Date.now() + 60_000 } as const
    setSessions({ id: 'P', lastTurn }, { id: 'C', parentId: 'P' })
    const { row } = await mount()
    expect(row('C')).toBeNull()
    expect(row('P')!.querySelector('[data-status="limit-wait"]')).not.toBeNull()
  })
})

describe('opening a read parent in Activity', () => {
  const unread = { attention: 'unread', parentId: 'P' } as const
  const attention = () => ['A', 'B'].map((id) => useSessionsStore.getState().byId[id]!.attention)

  it.each([
    { open: true, left: ['unread', 'unread'] },
    { open: false, left: ['none', 'none'] },
  ])(
    'clears its sub-sessions only while they are folded: $open (#10294)',
    async ({ open, left }) => {
      setSessions({ id: 'P' }, { id: 'A', ...unread }, { id: 'B', ...unread })
      act(() => useViewStore.setState({ sidebarView: 'activity', expandedParents: { P: open } }))
      const { row } = await mount()
      expect(row('A') !== null).toBe(open)
      fireEvent.click(row('P')!)
      expect(attention()).toEqual(left)
    },
  )
})
