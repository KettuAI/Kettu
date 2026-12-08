import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/app/used-pane', () => ({
  usedPane: () => null,
}))

vi.mock('@renderer/lib/platform', () => ({
  platform: 'win32',
  isMac: false,
  isWindows: true,
  isWeb: false,
  isHosted: false,
  isRelayPage: false,
  webMode: null,
  webVersion: null,
  windowFrame: 'band',
  hasBand: true,
  menuCollisionPadding: { top: 40, right: 5, bottom: 5, left: 5 },
  hostPlatform: () => 'win32',
  modLabel: 'Ctrl+',
  shortcutKeys: (shortcut: string) => shortcut.split(/\+(?=.)/),
  formatShortcut: (shortcut: string) => shortcut,
  isMod: (event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>) => event.ctrlKey && !event.metaKey,
  fileManagerName: () => 'Explorer',
}))

import { createLayout, focusedPane } from '@renderer/features/split/layout'
import { onHost } from '@renderer/lib/host-paths'
import { newSession, newSessionNoProject } from '@renderer/app/actions'
import { isNewSessionNoProjectKey, pageHandlesMenuKeys } from '@renderer/app/shortcuts'
import { shortcutList } from '@renderer/features/shell/shortcuts'
import { useAgentsStore } from './agents'
import { useSessionsStore } from './sessions'
import { useViewStore } from './view'

function resetView(over: Partial<ReturnType<typeof useViewStore.getState>> = {}): void {
  const layout = createLayout({ kind: 'session', sessionId: 's1', projectPath: '/repo/alpha' })
  useViewStore.setState({
    main: { kind: 'session', sessionId: 's1' },
    layout,
    projectPath: '/repo/alpha',
    newSessionDraft: null,
    settings: { open: false, section: null, item: null },
    history: { back: [], forward: [] },
    ...over,
  })
}

describe('new session without project shortcut and action (#4592)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    useAgentsStore.setState({ loaded: true, byId: {}, order: [], hosts: {} })
    useSessionsStore.setState({ byId: {} })
    resetView()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('matches Mod+Shift+N without matching plain Mod+N and delegates macOS desktop to the menu', () => {
    expect(isNewSessionNoProjectKey({ key: 'N', code: 'KeyN', shiftKey: true })).toBe(true)
    expect(isNewSessionNoProjectKey({ key: 'n', code: 'KeyN', shiftKey: true })).toBe(true)
    expect(isNewSessionNoProjectKey({ key: 'n', code: 'KeyN', shiftKey: false })).toBe(false)
    expect(isNewSessionNoProjectKey({ key: 'P', code: 'KeyP', shiftKey: true })).toBe(false)

    expect(pageHandlesMenuKeys('darwin', 'desktop')).toBe(false)
    expect(pageHandlesMenuKeys('win32', 'desktop')).toBe(true)
    expect(pageHandlesMenuKeys('linux', 'desktop')).toBe(true)
    expect(pageHandlesMenuKeys('darwin', 'web')).toBe(true)
  })

  it('lists Mod+Shift+N immediately after Mod+N in the shortcuts table', () => {
    const shortcuts = shortcutList('enter', 'queue', true)
    const index = shortcuts.findIndex((entry) => entry.action === 'newSession')
    expect(index).toBeGreaterThanOrEqual(0)
    expect(shortcuts[index + 1]).toEqual({
      group: 'general',
      action: 'newSessionNoProject',
      keys: 'Mod+Shift+N',
    })
  })

  it('opens a No project new session directly while keeping plain newSession project memory intact', () => {
    // Plain Cmd/Ctrl+N keeps the selected project (/repo/alpha).
    newSession()
    expect(useViewStore.getState().main).toMatchObject({ kind: 'new', noProject: false })
    expect(useViewStore.getState().projectPath).toBe('/repo/alpha')

    // Cmd/Ctrl+Shift+N switches directly to No project and closes Settings if open.
    useViewStore.setState((s) => ({ settings: { ...s.settings, open: true } }))
    newSessionNoProject()
    const state = useViewStore.getState()
    expect(state.main).toMatchObject({ kind: 'new', noProject: true, hostId: null })
    expect(focusedPane(state.layout).view).toMatchObject({
      kind: 'new',
      noProject: true,
      hostId: null,
    })
    expect(state.settings.open).toBe(false)
  })

  it('keeps the current remote host when triggered from a remote project session', () => {
    const studioId = 'a'.repeat(32)
    const remotePath = onHost(studioId, '/work/app')
    const layout = createLayout({ kind: 'session', sessionId: 'r1', projectPath: remotePath })
    resetView({
      main: { kind: 'session', sessionId: 'r1' },
      layout,
      projectPath: remotePath,
    })

    newSessionNoProject()
    const state = useViewStore.getState()
    expect(state.main).toMatchObject({ kind: 'new', noProject: true, hostId: studioId })
    expect(focusedPane(state.layout).view).toMatchObject({
      kind: 'new',
      noProject: true,
      hostId: studioId,
    })
  })

  it('leaves a sub-session draft when triggered so the new session is standalone and has no project', () => {
    const layout = createLayout({
      kind: 'new',
      agentId: 'codex',
      projectPath: '/repo/alpha',
      noProject: false,
      parentId: 'parent-1',
    })
    resetView({
      main: { kind: 'new', agentId: 'codex', noProject: false, parentId: 'parent-1' },
      layout,
      projectPath: '/repo/alpha',
    })

    newSessionNoProject()
    const state = useViewStore.getState()
    expect(state.main).toMatchObject({ kind: 'new', noProject: true, hostId: null })
    expect('parentId' in state.main ? state.main.parentId : undefined).toBeUndefined()
  })
})
