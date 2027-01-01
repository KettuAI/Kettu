// A side panel's tab in a window of its own (#6819, #14993): what each such window mounts, and what the
// panel the tab came from shows of it.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactSummary } from '@shared/artifacts'
import type { SessionSummary } from '@shared/agent-host'
import type { BrowserState, BrowserTab } from '@shared/browser'
import { IDLE_CONTROL } from '@shared/control'
import type { DeviceInfo } from '@shared/device-host'
import { SINGLE_TAB_WINDOWS, type TabWindowState, type TabWindowTarget } from '@shared/tab-window'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { SurfaceTabs } from '@renderer/features/shell/surface-tabs'
import { TabWorkbench } from '@renderer/features/tab-window/tab-workbench'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useBrowserStore } from '@renderer/stores/browser'
import { useDevicesStore } from '@renderer/stores/devices'
import { useSessionsStore } from '@renderer/stores/sessions'
import { setTabWindows, useTabWindows } from '@renderer/stores/tab-windows'
import { useTerminalsStore, type TerminalState } from '@renderer/stores/terminals'
import { openSession, toggleSidePane } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const APP = '/Users/me/code/app'
const SESSION = 'running'
const originalWindows = window.kettu.tabWindows
const show = vi.fn()
const putBack = vi.fn()

function target(kind: TabWindowTarget['kind'], id: string): TabWindowTarget {
  return { kind, id, sessionId: SESSION, projectPath: APP }
}

/** What the page of a window is told: the tab it is for, null for the main window. */
function inWindowOf(own: TabWindowTarget | null): void {
  const tabWindows = { ...originalWindows, own, show, putBack }
  Object.assign(window.kettu, { tabWindows })
  useTabWindows.setState({ own, windows: own ? [{ ...own, pinned: false }] : [] })
}

function seedTabs(): void {
  seedStores()
  const tab = (id: string, title: string, url: string): BrowserTab => ({
    id,
    title,
    url,
    loading: false,
    released: false,
    opener: null,
    by: 'user',
    allowed: false,
  })
  const browser: BrowserState = {
    sessionId: SESSION,
    tabs: [
      tab('tab-1', 'Example Domain', 'https://example.com/'),
      tab('tab-2', 'Second page', 'https://example.org/'),
    ],
    selected: 'tab-1',
    agentTab: null,
    url: 'https://example.com/',
    page: true,
    pageReady: true,
    viewport: null,
    agentUsed: false,
    title: 'Example Domain',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    notice: null,
    certException: null,
    control: IDLE_CONTROL,
    originRequest: null,
    dialog: null,
    annotating: false,
    devtoolsMode: 'closed',
    consoleErrorCount: 0,
  }
  useBrowserStore.getState().receive(browser)
  const terminal: TerminalState = {
    id: 'term-1',
    projectPath: APP,
    sessionId: SESSION,
    shell: 'zsh',
    title: 'npm run dev',
    name: null,
    namedBy: null,
    busy: true,
    exitCode: null,
    createdAt: 1_700_000_000_000,
    owner: null,
    agentAllowed: false,
    control: IDLE_CONTROL,
    waiting: null,
    activity: false,
    stale: false,
    localUrl: null,
  }
  useTerminalsStore.setState({
    byId: { [terminal.id]: terminal },
    active: { [SESSION]: terminal.id },
  })
  const artifact: ArtifactSummary = {
    id: 'art-1',
    title: 'Release plan',
    project: APP,
    scratch: false,
    sessionId: SESSION,
    version: 1,
    pages: 1,
    canvas: false,
    files: 1,
    size: 900,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deletedAt: null,
    editing: [],
    type: null,
  }
  useArtifactsStore.setState({ list: [artifact] })
  const device: DeviceInfo = {
    id: 'phone-1',
    platform: 'ios',
    kind: 'simulator',
    name: 'iPhone',
    osVersion: '27.0',
    model: null,
    state: 'shutdown',
    connection: null,
    sessionId: SESSION,
    operator: null,
    problems: [],
    input: false,
    bootedByHost: false,
  }
  useDevicesStore.setState({ devices: [device], loaded: true, error: null })
  useSessionsStore.setState((s) => {
    const main = s.byId[SESSION]
    if (!main) return s
    const side = {
      ...main,
      id: 'side-1',
      parentId: SESSION,
      title: 'Timezone check',
      side: { of: SESSION, access: 'read', readAt: 1_700_000_000_000, passages: [] },
    } as SessionSummary
    return { byId: { ...s.byId, [side.id]: side } }
  })
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  Object.assign(window.kettu, { tabWindows: originalWindows })
  useTabWindows.setState({ own: null, windows: [] })
})

describe('the window of one tab', () => {
  it.each([
    ['a page', target('browser', 'tab-1')],
    ['a terminal', target('terminal', 'term-1')],
    ['an artifact', target('artifact', 'art-1')],
    [
      'a change',
      {
        ...target('diff', `${SESSION}\nsrc/app.ts`),
        diff: { path: 'src/app.ts', oldPath: null, ref: null, projectFile: 'src/app.ts' },
      },
    ],
    ['a side chat', target('side', 'side-1')],
    ['a device', target('devices', 'phone-1')],
    ...[...SINGLE_TAB_WINDOWS].map((kind): [string, TabWindowTarget] => [
      `a session's ${kind}`,
      target(kind, SESSION),
    ]),
  ])('mounts for %s, with the way back in its title row', async (_what, own) => {
    seedTabs()
    inWindowOf(own)
    const guard = mountGuard()
    try {
      const view = render(
        <TooltipProvider>
          <TabWorkbench />
        </TooltipProvider>,
        guard.rootOptions,
      )
      await settle()
      guard.expectNoCrash(`the window of ${own.kind}`)
      expect(view.container.querySelector(`[data-tab-window="${own.kind}"]`)).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Put back' }))
      await settle()
      expect(putBack).toHaveBeenCalledWith(`${own.kind}:${own.id}`)
    } finally {
      guard.restore()
    }
  })
})

describe('the panel a tab came from', () => {
  it('keeps the tab in its row, where it leads to the window', async () => {
    seedTabs()
    inWindowOf(null)
    openSession(SESSION, APP)
    toggleSidePane(SESSION, 'browser', true)
    const guard = mountGuard()
    try {
      const view = render(
        <TooltipProvider>
          <SurfaceTabs panel={SESSION} projectPath={APP} maximized={false} />
        </TooltipProvider>,
        guard.rootOptions,
      )
      await settle()
      expect(view.container.querySelector('[data-tab-away]')).toBeNull()

      const away: TabWindowState = { ...target('browser', 'tab-2'), pinned: false }
      act(() => setTabWindows([away]))
      await settle()
      guard.expectNoCrash('a row with a tab in its own window')
      const mark = view.container.querySelector('[data-tab-away]')
      expect(mark).not.toBeNull()
      const tab = screen.getByRole('tab', { name: /Second page/ })
      expect(tab.contains(mark) || tab.parentElement?.contains(mark)).toBe(true)
      fireEvent.click(tab)
      expect(show.mock.calls.map(([key]) => key as string)).toEqual(['browser:tab-2'])
      const docked = screen.getByRole('tab', { name: /Example Domain/ })
      expect(docked.getAttribute('aria-selected')).toBe('true')

      act(() => setTabWindows([]))
      await settle()
      expect(view.container.querySelector('[data-tab-away]')).toBeNull()
    } finally {
      guard.restore()
    }
  })
})
