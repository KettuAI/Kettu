import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { onHost } from '@renderer/lib/host-paths'
import { allPanes, createLayout, openBeside, type Layout, type PaneView } from './layout'

const PROJ_A = '/workspace/project-a'
const PROJ_B = '/workspace/project-b'
const PROJ_C = '/workspace/project-c'
const REMOTE_PROJ = onHost('0123456789abcdef0123456789abcdef', '/srv/project-r')

const WIDE_SPLIT = { width: 1400, height: 900 }

function storageMock() {
  const data = new Map<string, string>()
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
    removeItem: (key: string) => {
      data.delete(key)
    },
  }
}

let matchNarrow = false
let matchPhone = false

let useSettingsStore: typeof import('@renderer/stores/settings-store').useSettingsStore
let useViewStore: typeof import('@renderer/stores/view').useViewStore
let closeLayoutSession: typeof import('@renderer/stores/view').closeLayoutSession
let closeSidePanel: typeof import('@renderer/stores/view').closeSidePanel
let closeSplitPane: typeof import('@renderer/stores/view').closeSplitPane
let focusPane: typeof import('@renderer/stores/view').focusPane
let leaveEmptySidePanel: typeof import('@renderer/stores/view').leaveEmptySidePanel
let newSessionPanel: typeof import('@renderer/stores/view').newSessionPanel
let openInSplit: typeof import('@renderer/stores/view').openInSplit
let openSession: typeof import('@renderer/stores/view').openSession
let resolveSplitSidePanel: typeof import('@renderer/stores/view').resolveSplitSidePanel
let restoreLayout: typeof import('@renderer/stores/view').restoreLayout
let setBoardPlacement: typeof import('@renderer/stores/view').setBoardPlacement
let setTerminalPlacement: typeof import('@renderer/stores/view').setTerminalPlacement
let showCreatedSession: typeof import('@renderer/stores/view').showCreatedSession
let shownPanel: typeof import('@renderer/stores/view').shownPanel
let shownSidePane: typeof import('@renderer/stores/view').shownSidePane
let toggleSidePane: typeof import('@renderer/stores/view').toggleSidePane
let visibleSidePane: typeof import('@renderer/stores/view').visibleSidePane
let openFile: typeof import('@renderer/stores/files').openFile
let notePanel: typeof import('@renderer/stores/files').notePanel
let activeFilesPanel: typeof import('@renderer/app/shortcuts').activeFilesPanel

function buildSplit(
  views: readonly PaneView[],
  focusIndex = 0,
): { layout: Layout; paneIds: string[] } {
  let layout = createLayout(views[0]!)
  for (let i = 1; i < views.length; i += 1) {
    const next = openBeside(layout, views[i]!, 'right', WIDE_SPLIT)
    if (!next) throw new Error(`Could not split view at index ${i}`)
    layout = next
  }
  const panes = allPanes(layout)
  const focus = panes[focusIndex]!.id
  return {
    layout: { ...layout, focus },
    paneIds: panes.map((pane) => pane.id),
  }
}

function resetState(layout: Layout): void {
  matchNarrow = false
  matchPhone = false
  useSettingsStore.setState({
    settings: structuredClone(DEFAULT_SETTINGS),
    loaded: true,
  })
  useViewStore.setState({
    main: { kind: 'launch' },
    projectPath: PROJ_A,
    layout: createLayout(),
    sidePane: {},
    sideLast: {},
    sideTabs: {},
    sideOrder: {},
    sideDocs: {},
    sideDoc: {},
    sideFile: {},
    sidePaneMaximized: false,
    retainedSidePanel: null,
    terminalPlacement: 'side',
    bottomTerminalOpen: {},
    boardPlacement: 'side',
    floatingBoardOpen: {},
    newSessionBoardMode: 'off',
  })
  restoreLayout(layout)
}

beforeAll(async () => {
  vi.stubGlobal('document', {
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    activeElement: null,
  })
  vi.stubGlobal('window', {
    kettu: {
      platform: 'darwin',
      client: 'desktop',
      systemLocale: 'en',
      host: vi.fn().mockResolvedValue({
        kind: 'text',
        path: 'README.md',
        size: 5,
        text: 'hello',
        version: 'v1',
        editable: true,
      }),
    },
    matchMedia: (query: string) => ({
      matches: query.includes('719px') ? matchPhone : query.includes('759px') ? matchNarrow : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  })
  vi.stubGlobal('localStorage', storageMock())
  ;({ useSettingsStore } = await import('@renderer/stores/settings-store'))
  ;({
    useViewStore,
    closeLayoutSession,
    closeSidePanel,
    closeSplitPane,
    focusPane,
    leaveEmptySidePanel,
    newSessionPanel,
    openInSplit,
    openSession,
    resolveSplitSidePanel,
    restoreLayout,
    setBoardPlacement,
    setTerminalPlacement,
    showCreatedSession,
    shownPanel,
    shownSidePane,
    toggleSidePane,
    visibleSidePane,
  } = await import('@renderer/stores/view'))
  ;({ openFile, notePanel } = await import('@renderer/stores/files'))
  ;({ activeFilesPanel } = await import('@renderer/app/shortcuts'))
}, 30_000)

beforeEach(() => {
  const { layout } = buildSplit([
    { kind: 'session', sessionId: 'sess-a', projectPath: PROJ_A },
    { kind: 'session', sessionId: 'sess-b', projectPath: PROJ_B },
  ])
  resetState(layout)
})

describe('split view side panel retention', () => {
  it('keeps an open side panel displayed when focusing a split pane without one', () => {
    const [paneA, paneB] = allPanes(useViewStore.getState().layout).map((p) => p.id) as [
      string,
      string,
    ]
    toggleSidePane('sess-a', 'files', true)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Clicking pane B (which has no open side panel) retains pane A's open side panel.
    focusPane(paneB)
    const afterB = useViewStore.getState()
    expect(afterB.layout.focus).toBe(paneB)
    expect(afterB.retainedSidePanel).toEqual({ paneId: paneA, panel: 'sess-a' })
    expect(shownPanel(afterB)).toBe('sess-a')
    expect(shownSidePane(afterB, 'sess-a')).toBe('files')
    expect(shownSidePane(afterB, 'sess-b')).toBeUndefined()
    expect(resolveSplitSidePanel(afterB)).toMatchObject({
      panel: 'sess-a',
      open: true,
      retained: true,
    })

    // Clicking back to pane A keeps the same panel and releases retention.
    focusPane(paneA)
    const afterA = useViewStore.getState()
    expect(afterA.layout.focus).toBe(paneA)
    expect(afterA.retainedSidePanel).toBeNull()
    expect(shownPanel(afterA)).toBe('sess-a')
    expect(resolveSplitSidePanel(afterA)).toMatchObject({
      panel: 'sess-a',
      open: true,
      retained: false,
    })
  })

  it('switches normally when focusing another split pane that has its own open side panel', () => {
    const { layout, paneIds } = buildSplit([
      { kind: 'session', sessionId: 'sess-a', projectPath: PROJ_A },
      { kind: 'session', sessionId: 'sess-b', projectPath: PROJ_B },
      { kind: 'session', sessionId: 'sess-c', projectPath: PROJ_C },
    ])
    resetState(layout)
    const [paneA, paneB, paneC] = paneIds as [string, string, string]

    toggleSidePane('sess-a', 'files', true)
    toggleSidePane('sess-c', 'git', true)

    // Focus B (no panel) -> keeps A.
    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Focus C (has git open) -> switches to C and clears retention.
    focusPane(paneC)
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-c')
    expect(shownSidePane(useViewStore.getState())).toBe('git')

    // Focus B again -> now retains C (the most recently shown panel), not A.
    focusPane(paneB)
    expect(useViewStore.getState().retainedSidePanel).toEqual({ paneId: paneC, panel: 'sess-c' })
    expect(shownPanel(useViewStore.getState())).toBe('sess-c')
    expect(paneA).toBeTruthy()
  })

  it('collapses cleanly on manual close and does not jump to another open split pane', () => {
    const { layout, paneIds } = buildSplit([
      { kind: 'session', sessionId: 'sess-a', projectPath: PROJ_A },
      { kind: 'session', sessionId: 'sess-b', projectPath: PROJ_B },
      { kind: 'session', sessionId: 'sess-c', projectPath: PROJ_C },
    ])
    resetState(layout)
    const [, paneB] = paneIds as [string, string, string]

    toggleSidePane('sess-a', 'files', true)
    toggleSidePane('sess-c', 'git', true)

    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    closeSidePanel('sess-a')
    const afterClose = useViewStore.getState()
    expect(afterClose.retainedSidePanel).toBeNull()
    expect(shownPanel(afterClose)).toBe('sess-b')
    expect(shownSidePane(afterClose)).toBeUndefined()
    expect(resolveSplitSidePanel(afterClose)).toMatchObject({
      panel: 'sess-b',
      open: false,
      retained: false,
    })
  })

  it('releases retention when opening a side panel on the focused pane so closing it collapses cleanly', () => {
    const [, paneB] = allPanes(useViewStore.getState().layout).map((p) => p.id) as [string, string]
    toggleSidePane('sess-a', 'files', true)

    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Opening a side panel on focused pane B switches to B and clears retention.
    toggleSidePane('sess-b', 'git', true)
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')

    // Manually closing B's side panel collapses cleanly instead of jumping back to A.
    closeSidePanel('sess-b')
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')
    expect(shownSidePane(useViewStore.getState())).toBeUndefined()
  })

  it('does not let background sidePane writes on an unfocused pane hijack a closed panel, and releases retention when opened on the focused pane', () => {
    const [, paneB] = allPanes(useViewStore.getState().layout).map((p) => p.id) as [string, string]
    focusPane(paneB)
    expect(useViewStore.getState().retainedSidePanel).toBeNull()

    // Background agent opens browser in unfocused pane A while side panel is closed -> stays closed.
    useViewStore.setState((s) => ({ sidePane: { ...s.sidePane, 'sess-a': 'browser' } }))
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')
    expect(shownSidePane(useViewStore.getState())).toBeUndefined()

    // Now open A while focused, move to B (retaining A), then background agent opens browser on focused B.
    const [paneA] = allPanes(useViewStore.getState().layout).map((p) => p.id) as [string, string]
    focusPane(paneA)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')
    focusPane(paneB)
    expect(useViewStore.getState().retainedSidePanel).toEqual({ paneId: paneA, panel: 'sess-a' })

    useViewStore.setState((s) => ({ sidePane: { ...s.sidePane, 'sess-b': 'browser' } }))
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')
    expect(shownSidePane(useViewStore.getState(), 'sess-b')).toBe('browser')
    expect(shownSidePane(useViewStore.getState(), 'sess-a')).toBeUndefined()
  })

  it('clears retention when the retained pane closes or leaves the split, and preserves open panel when closing the focused pane', () => {
    const { layout, paneIds } = buildSplit([
      { kind: 'session', sessionId: 'sess-a', projectPath: PROJ_A },
      { kind: 'session', sessionId: 'sess-b', projectPath: PROJ_B },
      { kind: 'session', sessionId: 'sess-c', projectPath: PROJ_C },
    ])
    resetState(layout)
    const [paneA, paneB] = paneIds as [string, string, string]

    toggleSidePane('sess-a', 'files', true)
    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Closing the retained pane removes it from the split and closes the retained side panel.
    closeSplitPane(paneA)
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')
    expect(shownSidePane(useViewStore.getState())).toBeUndefined()

    // In a 2-pane split, closing the focused pane falls back to the remaining open pane cleanly.
    const twoPane = buildSplit([
      { kind: 'session', sessionId: 'sess-a', projectPath: PROJ_A },
      { kind: 'session', sessionId: 'sess-b', projectPath: PROJ_B },
    ])
    resetState(twoPane.layout)
    toggleSidePane('sess-a', 'files', true)
    focusPane(twoPane.paneIds[1]!)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    closeLayoutSession('sess-b')
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')
    expect(shownSidePane(useViewStore.getState())).toBe('files')
  })

  it('never retains the previous session side panel in single-pane mode, but retains when splitting', () => {
    resetState(createLayout({ kind: 'session', sessionId: 'sess-a', projectPath: PROJ_A }))
    toggleSidePane('sess-a', 'files', true)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Single-pane session switch closes the side panel as before.
    openSession('sess-b', PROJ_B)
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')
    expect(shownSidePane(useViewStore.getState())).toBeUndefined()

    // Splitting from single pane A (with files open) beside B (no panel) keeps A's side panel open.
    openSession('sess-a', PROJ_A)
    expect(shownSidePane(useViewStore.getState())).toBe('files')
    openInSplit({ kind: 'session', sessionId: 'sess-b', projectPath: PROJ_B }, 'right', WIDE_SPLIT)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')
    expect(shownSidePane(useViewStore.getState(), 'sess-a')).toBe('files')
  })

  it('hands off a retained New session side panel to the created session in split view', () => {
    const { layout, paneIds } = buildSplit([
      { kind: 'new', agentId: null, projectPath: PROJ_A, noProject: false },
      { kind: 'session', sessionId: 'sess-b', projectPath: PROJ_B },
    ])
    resetState(layout)
    const [paneNew, paneB] = paneIds as [string, string]
    const draftPanel = newSessionPanel(PROJ_A)

    toggleSidePane(draftPanel, 'files', true)
    focusPane(paneB)
    expect(useViewStore.getState().retainedSidePanel).toEqual({
      paneId: paneNew,
      panel: draftPanel,
    })
    expect(shownPanel(useViewStore.getState())).toBe(draftPanel)

    expect(showCreatedSession(paneNew, 'sess-created', PROJ_A)).toBe(true)
    const afterCreate = useViewStore.getState()
    expect(afterCreate.layout.focus).toBe(paneB)
    expect(afterCreate.retainedSidePanel).toEqual({ paneId: paneNew, panel: 'sess-created' })
    expect(shownPanel(afterCreate)).toBe('sess-created')
    expect(shownSidePane(afterCreate, 'sess-created')).toBe('files')
  })

  it('un-maximizes when switching focus away from a maximized side panel, and allows maximizing while retained', () => {
    const [paneA, paneB] = allPanes(useViewStore.getState().layout).map((p) => p.id) as [
      string,
      string,
    ]
    toggleSidePane('sess-a', 'files', true)
    useViewStore.setState({ sidePaneMaximized: true })

    // Switching focus to pane B reveals the split alongside the retained side panel.
    focusPane(paneB)
    expect(useViewStore.getState().sidePaneMaximized).toBe(false)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Maximizing the retained side panel while pane B stays focused works without collapsing.
    useViewStore.setState({ sidePaneMaximized: true })
    expect(useViewStore.getState().sidePaneMaximized).toBe(true)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')
    expect(paneA).toBeTruthy()
  })

  it('clears retention when the retained panel undocks to bottom terminal, floats board, or collapses with last tab', () => {
    const [paneA, paneB] = allPanes(useViewStore.getState().layout).map((p) => p.id) as [
      string,
      string,
    ]

    // 1. Undock terminal to bottom.
    toggleSidePane('sess-a', 'terminal', true)
    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')
    setTerminalPlacement('bottom', { panel: 'sess-a' })
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')

    // 2. Float board out of side panel.
    setTerminalPlacement('side')
    focusPane(paneA)
    toggleSidePane('sess-a', 'board', true)
    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')
    setBoardPlacement('floating', { panel: 'sess-a' })
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')

    // 3. Last tab closes with closeSidePanelWithLastTab enabled.
    setBoardPlacement('side')
    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        appearance: { ...s.settings.appearance, closeSidePanelWithLastTab: true },
      },
    }))
    focusPane(paneA)
    toggleSidePane('sess-a', 'files', true)
    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')
    leaveEmptySidePanel('sess-a')
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')
  })

  it('does not retain another pane side panel on compact/narrow viewports and respects remote host capabilities', () => {
    const { layout, paneIds } = buildSplit([
      { kind: 'session', sessionId: 'sess-a', projectPath: PROJ_A },
      { kind: 'session', sessionId: 'sess-remote', projectPath: REMOTE_PROJ },
    ])
    resetState(layout)
    const [paneA, paneRemote] = paneIds as [string, string]

    toggleSidePane('sess-a', 'files', true)
    // Remote session has terminal remembered, which is hidden when the remote host disallows terminals.
    toggleSidePane('sess-remote', 'terminal', true)

    focusPane(paneRemote)
    // When terminalAllowed returns false for the remote host, pane A's files stay retained.
    expect(
      resolveSplitSidePanel(useViewStore.getState(), {
        terminalAllowed: (path) => path !== REMOTE_PROJ,
        compact: false,
      }),
    ).toMatchObject({ pane: { id: paneA }, panel: 'sess-a', open: true, retained: true })

    // When terminalAllowed returns true, the focused remote pane displays its own terminal.
    expect(
      resolveSplitSidePanel(useViewStore.getState(), {
        terminalAllowed: () => true,
        compact: false,
      }),
    ).toMatchObject({ pane: { id: paneRemote }, panel: 'sess-remote', open: true, retained: false })

    // On compact (narrow/phone) viewports, never retain an unfocused pane's side panel.
    closeSidePanel('sess-remote')
    focusPane(paneA)
    focusPane(paneRemote)
    expect(resolveSplitSidePanel(useViewStore.getState(), { compact: true })).toMatchObject({
      pane: { id: paneRemote },
      panel: 'sess-remote',
      open: false,
      retained: false,
    })

    // Remote devices/computer panes are never visible on remote hosts.
    useViewStore.setState((s) => ({ sidePane: { ...s.sidePane, 'sess-remote': 'devices' } }))
    expect(
      visibleSidePane(useViewStore.getState(), 'sess-remote', { remote: true }),
    ).toBeUndefined()
  })

  it('routes fromPanel file opens and Mod+P activeFilesPanel to the retained side panel while chat links open in the focused pane', () => {
    const [, paneB] = allPanes(useViewStore.getState().layout).map((p) => p.id) as [string, string]
    toggleSidePane('sess-a', 'files', true)
    notePanel('sess-a', PROJ_A)
    notePanel('sess-b', PROJ_B)

    focusPane(paneB)
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Mod+P resolves the retained Files workspace.
    expect(activeFilesPanel(useViewStore.getState(), [], {})).toBe('sess-a')

    // Clicking a file inside the retained Files panel (`fromPanel: true`) opens it in sess-a.
    openFile(PROJ_A, 'README.md', null, { preview: true, fromPanel: true })
    expect(useViewStore.getState().sideDocs['sess-a']?.some((tab) => tab.id === 'README.md')).toBe(
      true,
    )
    expect(useViewStore.getState().sidePane['sess-b']).toBeUndefined()
    expect(shownPanel(useViewStore.getState())).toBe('sess-a')

    // Clicking a file link inside focused session B's chat opens it in sess-b and switches the panel.
    openFile(PROJ_B, 'index.ts', null, { preview: true })
    expect(useViewStore.getState().sideDocs['sess-b']?.some((tab) => tab.id === 'index.ts')).toBe(
      true,
    )
    expect(useViewStore.getState().retainedSidePanel).toBeNull()
    expect(shownPanel(useViewStore.getState())).toBe('sess-b')
  })
})
