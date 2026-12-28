import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type SettingsPatch } from '@shared/settings'
import type { PluginSlotSource, PluginSurface } from '@renderer/stores/plugin-surfaces'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { onAppEvent } from '@renderer/app/events'
import { useKeyboardShortcuts } from '@renderer/app/shortcuts'
import {
  handleStopSessionKey,
  resetStopSessionArm,
  useRunningComposerPlaceholder,
} from '@renderer/features/session/stop-session-shortcut'
import {
  ShortcutsCheatSheet,
  StopSessionShortcutControl,
} from '@renderer/features/settings/shortcuts-rows'
import { ShortcutsDialog } from '@renderer/features/shell/shortcuts-dialog'
import { ActivityBar } from '@renderer/features/sidebar/activity-bar'
import { useSidebarNav } from '@renderer/features/sidebar/sidebar-nav'
import { applyLanguage } from '@renderer/lib/i18n'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

MotionGlobalConfig.skipAnimations = true

const initialSettings = useSettingsStore.getState()
const initialView = useViewStore.getState()
const initialSurfaces = usePluginSurfacesStore.getState()

function makeSidebarPlugin(
  pluginId: string,
  title: string,
  entryTitle: string,
): { plugin: PluginSurface; source: PluginSlotSource } {
  const plugin: PluginSurface = {
    pluginId,
    name: title,
    title,
    titles: { en: title },
    icon: null,
    revision: '1',
    missing: [],
    views: [{ id: 'main', kind: 'page', title: { en: entryTitle } }],
    panes: [],
    actions: [],
  }
  const source: PluginSlotSource = {
    decl: {
      id: 'page',
      slot: 'sidebar.page',
      title: { en: entryTitle },
      view: 'main',
    },
    plugin,
    offered: false,
  }
  return { plugin, source }
}

beforeEach(async () => {
  applyLanguage('en')
  seedStores()
  useSettingsStore.setState({
    ...initialSettings,
    loaded: true,
    settings: {
      ...DEFAULT_SETTINGS,
      shortcuts: { ...DEFAULT_SETTINGS.shortcuts },
    },
  })
  useViewStore.setState({ ...initialView, hostFilter: null, shortcutsOpen: false })
  usePluginSurfacesStore.setState(initialSurfaces, true)
  await settle()
})

afterEach(() => {
  cleanup()
  resetStopSessionArm()
  vi.restoreAllMocks()
  useSettingsStore.setState(initialSettings, true)
  useViewStore.setState(initialView, true)
  usePluginSurfacesStore.setState(initialSurfaces, true)
})

describe('built-in shortcuts and Mod+T browser scoping (#12334)', () => {
  it('shows Find file in workspace, New browser tab, and Toggle browser DevTools in Settings and ShortcutsDialog', () => {
    const sheet = render(
      <TooltipProvider>
        <ShortcutsCheatSheet
          filter=""
          recordingId={null}
          persistedConflicts={{}}
          onRecordingChange={() => {}}
        />
      </TooltipProvider>,
    )
    expect(sheet.container.textContent).toContain('Find file in workspace')
    expect(sheet.container.textContent).toContain('New browser tab')
    expect(sheet.container.textContent).toContain('Toggle browser DevTools')
    cleanup()

    useViewStore.setState({ shortcutsOpen: true })
    render(
      <TooltipProvider>
        <ShortcutsDialog />
      </TooltipProvider>,
    )
    expect(document.body.textContent).toContain('Find file in workspace')
    expect(document.body.textContent).toContain('New browser tab')
    expect(document.body.textContent).toContain('Toggle browser DevTools')
  })

  it('dispatches Mod+T to a custom main-session shortcut outside the browser pane and to new-browser-tab inside it', () => {
    function Harness() {
      useKeyboardShortcuts()
      return (
        <div>
          <div data-testid="main-area" tabIndex={0} />
          <div data-browser-panel="" tabIndex={0} />
        </div>
      )
    }

    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        shortcuts: {
          ...s.settings.shortcuts,
          overrides: { toggleSidebar: 'Mod+T' },
        },
      },
    }))
    useViewStore.setState({ sidebarCollapsed: false })

    const events: string[] = []
    const off = onAppEvent((event) => events.push(event.kind))
    const { container } = render(<Harness />)
    try {
      const mainArea = container.querySelector<HTMLElement>('[data-testid="main-area"]')!
      const browserPane = container.querySelector<HTMLElement>('[data-browser-panel]')!
      const modKey = window.kettu.platform === 'darwin' ? { metaKey: true } : { ctrlKey: true }

      // Outside browser pane: custom toggleSidebar bound to Mod+T runs.
      fireEvent.pointerDown(mainArea)
      fireEvent.focusIn(mainArea)
      fireEvent.keyDown(mainArea, { key: 't', code: 'KeyT', ...modKey })
      expect(useViewStore.getState().sidebarCollapsed).toBe(true)
      expect(events).not.toContain('new-browser-tab')

      // Inside browser pane: Mod+T stays scoped to new-browser-tab and does not toggle sidebar back.
      fireEvent.pointerDown(browserPane)
      fireEvent.focusIn(browserPane)
      fireEvent.keyDown(browserPane, { key: 't', code: 'KeyT', ...modKey })
      expect(events).toContain('new-browser-tab')
      expect(useViewStore.getState().sidebarCollapsed).toBe(true)
    } finally {
      off()
    }
  })
})

describe('Stop running session shortcut UI (#12224)', () => {
  it('renders StopSessionShortcutControl and reflects Esc, Double Esc, Custom, and Off in ShortcutsCheatSheet', async () => {
    const update = vi.fn(async (patch: SettingsPatch) => {
      useSettingsStore.setState((s) => ({
        settings: {
          ...s.settings,
          shortcuts: { ...s.settings.shortcuts, ...patch.shortcuts },
        },
      }))
    })
    useSettingsStore.setState({ update: update as never })

    const { rerender, container } = render(
      <TooltipProvider>
        <StopSessionShortcutControl
          recording={false}
          findConflict={() => null}
          onRecordingChange={() => {}}
        />
        <ShortcutsCheatSheet
          filter=""
          recordingId={null}
          persistedConflicts={{}}
          onRecordingChange={() => {}}
        />
      </TooltipProvider>,
    )

    expect(
      container.querySelector('[data-setting-row="shortcut-cancelTurn"]')?.textContent,
    ).toContain('Esc')

    act(() => {
      useSettingsStore.setState((s) => ({
        settings: {
          ...s.settings,
          shortcuts: { ...s.settings.shortcuts, stopSession: 'double-esc' },
        },
      }))
    })
    expect(
      container.querySelector('[data-setting-row="shortcut-cancelTurn"]')?.textContent,
    ).toContain('Esc Esc')

    act(() => {
      useSettingsStore.setState((s) => ({
        settings: {
          ...s.settings,
          shortcuts: { ...s.settings.shortcuts, stopSession: 'off' },
        },
      }))
    })
    expect(container.querySelector('[data-setting-row="shortcut-cancelTurn"]')).toBeNull()

    rerender(
      <TooltipProvider>
        <StopSessionShortcutControl
          recording
          findConflict={() => null}
          onRecordingChange={() => {}}
        />
      </TooltipProvider>,
    )
    const recorder = container.querySelector<HTMLButtonElement>(
      '[data-shortcut-action="stopSession"]',
    )!
    const modKey = window.kettu.platform === 'darwin' ? { metaKey: true } : { ctrlKey: true }
    fireEvent.keyDown(recorder, { key: '.', code: 'Period', ...modKey })
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith({ shortcuts: { stopSession: 'Mod+.' } }),
    )
  })

  it('arms on first Esc in double-esc mode, updates placeholder, and stops on second Esc', () => {
    function PlaceholderProbe() {
      const text = useRunningComposerPlaceholder('s1', 'queue', false, true)
      return <div data-testid="placeholder">{text}</div>
    }

    useSettingsStore.setState((s) => ({
      settings: {
        ...s.settings,
        shortcuts: { ...s.settings.shortcuts, stopSession: 'double-esc' },
      },
    }))
    const { container } = render(<PlaceholderProbe />)
    const probe = () => container.querySelector('[data-testid="placeholder"]')?.textContent

    expect(probe()).toContain('Esc ×2')

    act(() => {
      expect(handleStopSessionKey({ key: 'Escape', code: 'Escape' }, 's1')).toBe('arm')
    })
    expect(probe()).toBe('Press Esc again to stop')

    act(() => {
      expect(handleStopSessionKey({ key: 'Escape', code: 'Escape' }, 's1')).toBe('stop')
    })
    expect(probe()).toContain('Esc ×2')
  })
})

describe('cross-host sidebar plugin disambiguation (#12219)', () => {
  it('keeps source-qualified entries separate and appends host computer names for duplicate display names', async () => {
    const localBg = makeSidebarPlugin('kettu:custom-bg', 'Custom Background', 'Desktop Customizer')
    const remoteBg = makeSidebarPlugin(
      'local:/win/custom-bg',
      'Custom Background',
      'Desktop Customizer',
    )
    const sharedTool = makeSidebarPlugin('kettu:shared-tool', 'Shared Tool', 'Shared Tool')

    usePluginSurfacesStore.setState({
      byHost: {
        '': {
          plugins: [localBg.plugin, sharedTool.plugin],
          settings: [],
          installed: [localBg.plugin.pluginId, sharedTool.plugin.pluginId],
          names: {
            [localBg.plugin.pluginId]: {
              title: localBg.plugin.title,
              titles: localBg.plugin.titles,
            },
            [sharedTool.plugin.pluginId]: {
              title: sharedTool.plugin.title,
              titles: sharedTool.plugin.titles,
            },
          },
          slots: {
            'sidebar.page': [localBg.source, sharedTool.source],
          },
          loaded: true,
        },
        studio: {
          plugins: [remoteBg.plugin, sharedTool.plugin],
          settings: [],
          installed: [remoteBg.plugin.pluginId, sharedTool.plugin.pluginId],
          names: {
            [remoteBg.plugin.pluginId]: {
              title: remoteBg.plugin.title,
              titles: remoteBg.plugin.titles,
            },
            [sharedTool.plugin.pluginId]: {
              title: sharedTool.plugin.title,
              titles: sharedTool.plugin.titles,
            },
          },
          slots: {
            'sidebar.page': [remoteBg.source, sharedTool.source],
          },
          loaded: true,
        },
      },
    })

    function ClassicNavProbe() {
      const { nav } = useSidebarNav()
      return (
        <div>
          {(nav ?? []).map((item) => (
            <span key={item.id ?? item.label} data-classic-item={item.id}>
              {item.label}
            </span>
          ))}
        </div>
      )
    }

    const guard = mountGuard()
    const { container } = render(
      <TooltipProvider>
        <ActivityBar />
        <ClassicNavProbe />
      </TooltipProvider>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('ActivityBar and Classic sidebar cross-host plugins')
    guard.restore()

    const localBtn = container.querySelector<HTMLButtonElement>(
      '[data-ab-item="kettu:custom-bg/page"]',
    )
    const remoteBtn = container.querySelector<HTMLButtonElement>(
      '[data-ab-item="local:/win/custom-bg/page"]',
    )
    const sharedBtn = container.querySelector<HTMLButtonElement>(
      '[data-ab-item="kettu:shared-tool/page"]',
    )

    expect(localBtn).not.toBeNull()
    expect(remoteBtn).not.toBeNull()
    expect(localBtn?.getAttribute('aria-label')).toBe('Desktop Customizer (This Mac)')
    expect(remoteBtn?.getAttribute('aria-label')).toBe('Desktop Customizer (Studio)')
    // Same source-qualified plugin across hosts stays merged into one entry with no host suffix.
    expect(sharedBtn?.getAttribute('aria-label')).toBe('Shared Tool')

    expect(container.querySelector('[data-classic-item="kettu:custom-bg/page"]')?.textContent).toBe(
      'Desktop Customizer (This Mac)',
    )
    expect(
      container.querySelector('[data-classic-item="local:/win/custom-bg/page"]')?.textContent,
    ).toBe('Desktop Customizer (Studio)')
    expect(
      container.querySelector('[data-classic-item="kettu:shared-tool/page"]')?.textContent,
    ).toBe('Shared Tool')
  })
})
