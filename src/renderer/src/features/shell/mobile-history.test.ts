import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MOBILE_HISTORY_STATE_KEY,
  createMobileHistoryController,
  resolveMobileLayerStack,
  type HistoryLike,
  type MobileLayer,
  type PopStateEventTarget,
} from './mobile-history'

class FakeBrowserHistory implements HistoryLike, PopStateEventTarget {
  entries: { state: unknown; url: string | null }[]
  index: number
  listeners = new Set<(event: PopStateEvent) => void>()
  asyncPopState: boolean
  pendingPopTimers: ReturnType<typeof setTimeout>[] = []

  constructor(
    initialEntries: { state: unknown; url?: string | null }[] = [{ state: null, url: '/' }],
    initialIndex = initialEntries.length - 1,
    options: { asyncPopState?: boolean } = {},
  ) {
    this.entries = initialEntries.map((entry) => ({
      state: entry.state,
      url: entry.url ?? '/',
    }))
    this.index = initialIndex
    this.asyncPopState = options.asyncPopState ?? true
  }

  get state(): unknown {
    return this.entries[this.index]?.state ?? null
  }

  pushState(data: unknown, _unused: string, url?: string | URL | null): void {
    this.entries = this.entries.slice(0, this.index + 1)
    this.entries.push({
      state: data,
      url: url ? String(url) : (this.entries[this.index]?.url ?? '/'),
    })
    this.index = this.entries.length - 1
  }

  replaceState(data: unknown, _unused: string, url?: string | URL | null): void {
    this.entries[this.index] = {
      state: data,
      url: url ? String(url) : (this.entries[this.index]?.url ?? '/'),
    }
  }

  goCalls = 0

  go(delta = 0): void {
    this.goCalls += 1
    if (delta === 0) return
    const emit = () => {
      const next = this.index + delta
      if (next < 0 || next >= this.entries.length) return
      this.index = next
      this.dispatchPopState(this.state)
    }
    if (this.asyncPopState) {
      this.pendingPopTimers.push(setTimeout(emit, 0))
    } else {
      emit()
    }
  }

  back(): void {
    this.go(-1)
  }

  /** Simulates a user-triggered system back/edge-swipe or forward navigation. */
  userNavigate(delta: number): void {
    const next = this.index + delta
    if (next < 0 || next >= this.entries.length) return
    this.index = next
    this.dispatchPopState(this.state)
  }

  dispatchPopState(state: unknown): void {
    const event = { state } as PopStateEvent
    for (const listener of [...this.listeners]) {
      listener(event)
    }
  }

  addEventListener(type: 'popstate', listener: (event: PopStateEvent) => void): void {
    if (type === 'popstate') this.listeners.add(listener)
  }

  removeEventListener(type: 'popstate', listener: (event: PopStateEvent) => void): void {
    if (type === 'popstate') this.listeners.delete(listener)
  }

  cleanup(): void {
    for (const timer of this.pendingPopTimers) clearTimeout(timer)
    this.pendingPopTimers = []
  }
}

async function flushAsync(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 10))
  await Promise.resolve()
}

describe('resolveMobileLayerStack', () => {
  const noop = () => {}

  it('returns an empty stack outside narrow mode', () => {
    expect(
      resolveMobileLayerStack({
        narrow: false,
        phone: false,
        sidePanelOpen: true,
        closeSidePanel: noop,
        sidebarDrawer: true,
        closeSidebarDrawer: noop,
        settings: { open: true, section: 'agents', item: 'claude' },
        dismissSettingsItem: noop,
        dismissSettingsSection: noop,
        closeSettings: noop,
        mediaViewerOpen: true,
        closeMediaViewer: noop,
        backLayers: {
          dlg: { id: 'dlg', seq: 1, dismiss: noop },
        },
      }),
    ).toEqual([])
  })

  it('orders layers bottom-to-top: side-panel -> sidebar-drawer -> settings -> media -> overlays', () => {
    const stack = resolveMobileLayerStack({
      narrow: true,
      phone: true,
      sidePanelOpen: true,
      closeSidePanel: noop,
      sidebarDrawer: true,
      closeSidebarDrawer: noop,
      settings: { open: true, section: 'agents', item: 'claude' },
      dismissSettingsItem: noop,
      dismissSettingsSection: noop,
      closeSettings: noop,
      mediaViewerOpen: true,
      closeMediaViewer: noop,
      backLayers: {
        second: { id: 'second', seq: 20, dismiss: noop },
        first: { id: 'first', seq: 10, dismiss: noop },
      },
    })

    expect(stack.map((layer) => layer.key)).toEqual([
      'side-panel',
      'sidebar-drawer',
      'settings',
      'settings-section',
      'settings-item',
      'media-viewer',
      'overlay:first',
      'overlay:second',
    ])
  })

  it('omits settings-section on tablet narrow viewports where sections sit beside the page', () => {
    const stack = resolveMobileLayerStack({
      narrow: true,
      phone: false,
      sidePanelOpen: false,
      closeSidePanel: noop,
      sidebarDrawer: false,
      closeSidebarDrawer: noop,
      settings: { open: true, section: 'agents', item: 'claude' },
      dismissSettingsItem: noop,
      dismissSettingsSection: noop,
      closeSettings: noop,
      mediaViewerOpen: false,
      closeMediaViewer: noop,
      backLayers: {},
    })

    expect(stack.map((layer) => layer.key)).toEqual(['settings', 'settings-item'])
  })
})

describe('createMobileHistoryController', () => {
  const createdHistories: FakeBrowserHistory[] = []

  afterEach(() => {
    for (const h of createdHistories) h.cleanup()
    createdHistories.length = 0
    vi.restoreAllMocks()
  })

  function setup(
    options: {
      initialEntries?: { state: unknown; url?: string | null }[]
      initialIndex?: number
      asyncPopState?: boolean
      runId?: string
    } = {},
  ) {
    const history = new FakeBrowserHistory(options.initialEntries, options.initialIndex, {
      asyncPopState: options.asyncPopState,
    })
    createdHistories.push(history)

    const ui = {
      narrow: true,
      phone: true,
      sidePanelOpen: false,
      sidebarDrawer: false,
      settings: { open: false, section: null as string | null, item: null as string | null },
      mediaViewerOpen: false,
      overlays: [] as { id: string; seq: number; dismiss?: () => void }[],
    }

    const getLayers = (): MobileLayer[] => {
      const backLayers: Record<string, { id: string; seq: number; dismiss: () => void }> = {}
      for (const item of ui.overlays) {
        backLayers[item.id] = {
          id: item.id,
          seq: item.seq,
          dismiss:
            item.dismiss ??
            (() => {
              ui.overlays = ui.overlays.filter((entry) => entry.id !== item.id)
            }),
        }
      }
      return resolveMobileLayerStack({
        narrow: ui.narrow,
        phone: ui.phone,
        sidePanelOpen: ui.sidePanelOpen,
        closeSidePanel: () => {
          ui.sidePanelOpen = false
        },
        sidebarDrawer: ui.sidebarDrawer,
        closeSidebarDrawer: () => {
          ui.sidebarDrawer = false
        },
        settings: ui.settings,
        dismissSettingsItem: () => {
          ui.settings = { ...ui.settings, item: null }
        },
        dismissSettingsSection: () => {
          ui.settings = { open: true, section: null, item: null }
        },
        closeSettings: () => {
          ui.settings = { ...ui.settings, open: false }
        },
        mediaViewerOpen: ui.mediaViewerOpen,
        closeMediaViewer: () => {
          ui.mediaViewerOpen = false
        },
        backLayers,
      })
    }

    const controller = createMobileHistoryController({
      history,
      events: history,
      getLayers,
      runId: options.runId ?? 'run-test',
      pendingTimeoutMs: 50,
    })

    return { history, ui, controller, getLayers }
  }

  it('closes Sidebar drawer -> Side panel -> releases to native history on repeated system backs (#3173)', async () => {
    const { history, ui, controller } = setup({
      initialEntries: [
        { state: { from: 'external' }, url: 'https://example.com/' },
        { state: { custom: 'keep-me' }, url: '/session?id=123#top' },
      ],
    })
    controller.start()

    // Base entry preserves existing state and URL without pushing anything yet.
    expect(history.entries).toHaveLength(2)
    expect(history.index).toBe(1)
    expect(history.state).toMatchObject({
      custom: 'keep-me',
      [MOBILE_HISTORY_STATE_KEY]: { runId: 'run-test', depth: 0, key: null },
    })

    // 1. Open right Side panel -> pushes depth 1.
    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    expect(history.entries).toHaveLength(3)
    expect(history.index).toBe(2)

    // 2. Open left Sidebar drawer over Side panel -> pushes depth 2.
    ui.sidebarDrawer = true
    controller.notify()
    await flushAsync()
    expect(history.entries).toHaveLength(4)
    expect(history.index).toBe(3)

    // 3. First system back closes Sidebar drawer while keeping Side panel open.
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.sidebarDrawer).toBe(false)
    expect(ui.sidePanelOpen).toBe(true)
    expect(history.index).toBe(2)

    // 4. Second system back closes Side panel back to main conversation.
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.sidebarDrawer).toBe(false)
    expect(ui.sidePanelOpen).toBe(false)
    expect(history.index).toBe(1)

    // 5. Third system back leaves Kettu cleanly to external history entry.
    history.userNavigate(-1)
    expect(history.index).toBe(0)
    expect(history.entries[1]?.url).toBe('/session?id=123#top')
    controller.stop()
  })

  it('rewinds history silently when layers are closed by UI buttons or in-app swipe', async () => {
    const { history, ui, controller } = setup()
    controller.start()

    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    ui.sidebarDrawer = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(2)

    // User closes sidebar drawer via UI tap/swipe -> history rewinds to depth 1 without closing sidePanel.
    ui.sidebarDrawer = false
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)
    expect(ui.sidePanelOpen).toBe(true)

    // Next system back closes sidePanel immediately (no phantom history entry).
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.sidePanelOpen).toBe(false)
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('steps back through phone Settings drill-down (item -> section -> close) and handles X close', async () => {
    const { history, ui, controller } = setup()
    controller.start()

    ui.settings = { open: true, section: 'agents', item: 'claude' }
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(3)

    // Back 1: item -> section
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.settings).toEqual({ open: true, section: 'agents', item: null })
    expect(history.index).toBe(2)

    // Back 2: section -> list
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.settings).toEqual({ open: true, section: null, item: null })
    expect(history.index).toBe(1)

    // Back 3: close Settings
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.settings.open).toBe(false)
    expect(history.index).toBe(0)

    // Re-open deep Settings and tap X close -> rewinds all 3 entries at once.
    ui.settings = { open: true, section: 'agents', item: 'claude' }
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(3)

    ui.settings = { ...ui.settings, open: false }
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('replaces top entry in place when one layer swaps for another at the same depth', async () => {
    const { history, ui, controller } = setup()
    controller.start()

    ui.sidePanelOpen = true
    ui.sidebarDrawer = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(2)
    expect(history.entries).toHaveLength(3)

    // Opening Search from Sidebar auto-closes Sidebar in the same batch.
    ui.sidebarDrawer = false
    ui.overlays = [{ id: 'search', seq: 1 }]
    controller.notify()
    await flushAsync()

    expect(history.index).toBe(2)
    expect(history.entries).toHaveLength(3)
    expect(history.state).toMatchObject({
      [MOBILE_HISTORY_STATE_KEY]: { depth: 2, key: 'overlay:search' },
    })

    // Back closes Search, returning to Side panel.
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.overlays).toEqual([])
    expect(ui.sidePanelOpen).toBe(true)
    expect(history.index).toBe(1)
    controller.stop()
  })

  it('handles rapid opening of a new layer while programmatic history.go(-1) is still in-flight', async () => {
    const { history, ui, controller } = setup({ asyncPopState: true })
    controller.start()

    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)

    // UI closes side panel -> starts async history.go(-1).
    ui.sidePanelOpen = false
    controller.notify()
    // Before async popstate fires, user immediately opens Search!
    await Promise.resolve()
    ui.overlays = [{ id: 'search', seq: 1 }]
    controller.notify()

    await flushAsync()
    expect(history.index).toBe(1)
    expect(ui.overlays).toHaveLength(1)

    // System back still closes Search cleanly.
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.overlays).toHaveLength(0)
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('handles user system back arriving while programmatic history.go(-1) is in-flight', async () => {
    const { history, ui, controller } = setup({ asyncPopState: true })
    controller.start()

    ui.sidePanelOpen = true
    ui.sidebarDrawer = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(2)

    // UI closes sidebarDrawer -> history.go(-1) queued (pendingBackTo = 1).
    ui.sidebarDrawer = false
    controller.notify()
    await Promise.resolve()

    // User triggers system back immediately -> browser jumps to depth 0 before pending pop arrives.
    history.userNavigate(-2)
    await flushAsync()

    expect(ui.sidebarDrawer).toBe(false)
    expect(ui.sidePanelOpen).toBe(false)
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('re-pushes an entry if the top layer cancels dismissal (e.g. multi-page popover stepping back)', async () => {
    const { history, ui, controller } = setup()
    controller.start()

    let page: 'home' | 'sub' = 'sub'
    ui.overlays = [
      {
        id: 'worktree-menu',
        seq: 1,
        dismiss: () => {
          if (page === 'sub') {
            page = 'home'
            return
          }
          ui.overlays = []
        },
      },
    ]
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)

    // First Back steps popover from subpage to home and keeps it open -> entry restored at depth 1.
    history.userNavigate(-1)
    await flushAsync()
    expect(page).toBe('home')
    expect(ui.overlays).toHaveLength(1)
    expect(history.index).toBe(1)

    // Second Back closes popover completely.
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.overlays).toHaveLength(0)
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('skips stale __kettuNav entries left behind by a previous page load', async () => {
    const { history, controller } = setup({
      initialEntries: [
        { state: { page: 'prev' }, url: 'https://example.com/' },
        { state: { [MOBILE_HISTORY_STATE_KEY]: { runId: 'old-run', depth: 0, key: null } } },
        {
          state: { [MOBILE_HISTORY_STATE_KEY]: { runId: 'old-run', depth: 1, key: 'side-panel' } },
        },
      ],
      initialIndex: 2,
      runId: 'new-run',
    })
    controller.start()
    await flushAsync()

    // User at base layer presses back -> lands on stale old-run entry and skips past it to external page.
    history.userNavigate(-1)
    await flushAsync()
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('preserves committed depth across StrictMode stop/start remounts', async () => {
    const { history, ui, controller } = setup({ runId: 'strict-run' })
    controller.start()
    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)

    controller.stop()
    controller.start()
    await flushAsync()
    expect(history.index).toBe(1)

    history.userNavigate(-1)
    await flushAsync()
    expect(ui.sidePanelOpen).toBe(false)
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('rewinds history if the user triggers browser Forward or resizes out of narrow mode', async () => {
    const { history, ui, controller } = setup()
    controller.start()

    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)

    history.userNavigate(-1)
    await flushAsync()
    expect(ui.sidePanelOpen).toBe(false)
    expect(history.index).toBe(0)

    // Browser Forward lands on orphaned depth 1 entry -> controller rewinds back to depth 0.
    history.userNavigate(1)
    await flushAsync()
    expect(history.index).toBe(0)

    // Resizing from narrow to wide while side panel is open rewinds pushed entry.
    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)

    ui.narrow = false
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('re-tags stale index-0 __kettuNav entries before pushing new layers so Back never loops', async () => {
    const { history, ui, controller } = setup({
      initialEntries: [
        { state: { [MOBILE_HISTORY_STATE_KEY]: { runId: 'old-run', depth: 0, key: null } } },
        {
          state: { [MOBILE_HISTORY_STATE_KEY]: { runId: 'old-run', depth: 1, key: 'side-panel' } },
        },
      ],
      initialIndex: 1,
      runId: 'new-run',
    })
    controller.start()
    await flushAsync()

    // User presses Back at depth 0 -> lands on old-run index 0, back() at index 0 is a no-op.
    history.userNavigate(-1)
    await flushAsync()
    expect(history.index).toBe(0)

    // User opens an overlay from index 0 -> index 0 must be re-tagged with new-run before pushing depth 1.
    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)
    expect(history.entries[0]?.state).toMatchObject({
      [MOBILE_HISTORY_STATE_KEY]: { runId: 'new-run', depth: 0, key: null },
    })

    // Pressing Back closes the overlay cleanly instead of hitting old-run and re-pushing in a loop.
    history.userNavigate(-1)
    await flushAsync()
    expect(ui.sidePanelOpen).toBe(false)
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('dismisses remaining layers if Back lands on a foreign entry while rewind is in-flight', async () => {
    const { history, ui, controller } = setup({
      initialEntries: [
        { state: null, url: 'https://example.com/' },
        { state: null, url: '/' },
      ],
      initialIndex: 1,
      asyncPopState: true,
    })
    controller.start()

    ui.sidePanelOpen = true
    ui.sidebarDrawer = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(3)

    // UI closes sidebarDrawer -> go(-1) queued with pendingBackTo = 1.
    ui.sidebarDrawer = false
    controller.notify()
    await Promise.resolve()

    // Rapid user Back jumps past depth 0 to the external entry (marker === null).
    history.userNavigate(-3)
    await flushAsync()

    expect(ui.sidePanelOpen).toBe(false)
    expect(ui.sidebarDrawer).toBe(false)
    expect(history.index).toBe(0)
    controller.stop()
  })

  it('does not re-issue history.go when safetyTimer fires before a slow browser popstate', async () => {
    const { history, ui, controller } = setup({ asyncPopState: true })
    // Replace go() with one that never fires popstate so safetyTimer exercises fallback alignment.
    history.go = () => {
      history.goCalls += 1
    }
    controller.start()

    ui.sidePanelOpen = true
    controller.notify()
    await flushAsync()
    expect(history.index).toBe(1)

    ui.sidePanelOpen = false
    controller.notify()
    await new Promise((resolve) => setTimeout(resolve, 75))

    expect(history.goCalls).toBe(1)
    expect(history.state).toMatchObject({
      [MOBILE_HISTORY_STATE_KEY]: { runId: 'run-test', depth: 0, key: null },
    })
    controller.stop()
  })
})
