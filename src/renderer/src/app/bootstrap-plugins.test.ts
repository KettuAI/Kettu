import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loadKettuCommands = vi.fn(() => Promise.resolve())
const loadKettuRoles = vi.fn(() => Promise.resolve())
const loadPluginSurfaces = vi.fn(() => Promise.resolve())
const pluginSurfacesChanged = vi.fn()
const loadPluginRefs = vi.fn(() => Promise.resolve())
const leaveUninstalledPluginTheme = vi.fn(() => Promise.resolve())
const marketPluginsChanged = vi.fn()
const hostScopeOpened = vi.fn()
const hostScopeEvent = vi.fn()

let capturedHostSessions:
  | {
      event(hostId: string, event: unknown): void
      opened(hostId: string): void
      closed(hostId: string): void
      resync(hostId: string): void
    }
  | undefined
let capturedConnectionListener: ((state: string) => void) | undefined

vi.mock('@renderer/stores/kettu-commands', () => ({ loadKettuCommands }))
vi.mock('@renderer/stores/kettu-roles', () => ({ loadKettuRoles }))
vi.mock('@renderer/stores/plugin-surfaces', () => ({
  loadPluginSurfaces,
  pluginSurfacesChanged,
}))
vi.mock('@renderer/stores/plugin-refs', () => ({ loadPluginRefs }))
vi.mock('@renderer/stores/themes', () => ({
  followUninstalledPluginThemes: vi.fn(),
  initThemes: vi.fn(() => Promise.resolve()),
  leaveUninstalledPluginTheme,
}))
vi.mock('@renderer/stores/marketplace', () => ({
  marketConnectionChanged: vi.fn(),
  marketKeysChanged: vi.fn(),
  marketPluginsChanged,
  useMarketplaceStore: { getState: () => ({ discovery: null, terminal: null }) },
}))
vi.mock('@renderer/stores/host-scope', () => ({
  hostScopeEvent,
  hostScopeOpened,
}))
vi.mock('@renderer/app/host-sessions', () => ({
  goneHosts: () => [],
  hostListed: () => true,
  initHostSessions: vi.fn((handlers) => {
    capturedHostSessions = handlers
  }),
}))
vi.mock('@renderer/app/actions', () => ({
  closeUnlistedPanes: vi.fn(),
  followShownSession: vi.fn(),
  removeEmptySessions: vi.fn(() => Promise.resolve()),
  sessionRemoved: vi.fn(),
  takeReturnedMessages: vi.fn(() => Promise.resolve()),
  usePendingSession: { getState: () => ({ pending: false }) },
}))
vi.mock('@renderer/app/events', () => ({ onAppEvent: vi.fn() }))
vi.mock('@renderer/app/restore', () => ({ launchTarget: vi.fn(() => null) }))
vi.mock('@renderer/app/window-title', () => ({ followWindowTitle: vi.fn() }))
vi.mock('@renderer/features/session/composer/attachments', () => ({
  restoreDraftAttachments: vi.fn(() => Promise.resolve()),
}))
vi.mock('@renderer/features/marketplace/plugin-landing', () => ({ openCatalogRow: vi.fn() }))
vi.mock('@renderer/lib/host', () => ({
  errorMessage: (e: unknown) => String(e),
  forgetSessionHost: vi.fn(),
  host: vi.fn(() => Promise.resolve()),
  hostAt: vi.fn(() => Promise.resolve()),
  learnSessionHosts: vi.fn(),
  sessionHost: () => null,
}))
vi.mock('@renderer/lib/host-features', () => ({ whenHostHas: vi.fn() }))
vi.mock('@renderer/lib/platform', () => ({ isHosted: false, isWeb: false, platform: 'darwin' }))
vi.mock('@renderer/lib/page-visibility', () => ({ followPageVisibility: vi.fn() }))
vi.mock('@renderer/stores/account', () => ({
  initAccount: vi.fn(() => Promise.resolve()),
  useAccountStore: { subscribe: vi.fn() },
}))
vi.mock('@renderer/stores/agent-options', () => ({
  loadAgentOptions: vi.fn(() => Promise.resolve()),
  receiveAgentOptions: vi.fn(),
  useAgentOptionsStore: { getState: () => ({ prepared: {} }) },
}))
vi.mock('@renderer/features/session/new-session/prepared', () => ({
  hostRestarted: vi.fn(),
  preparedRemoved: vi.fn(() => false),
  receivePrepared: vi.fn(),
}))
vi.mock('@renderer/stores/devices', () => ({ initDevices: vi.fn() }))
vi.mock('@renderer/stores/browser', () => ({ initBrowser: vi.fn() }))
vi.mock('@renderer/stores/agents', () => ({
  hostAgentChanged: vi.fn(),
  hostAgentRemoved: vi.fn(),
  receiveSignInLink: vi.fn(),
  useAgentsStore: {
    getState: () => ({ refresh: vi.fn(() => Promise.resolve()) }),
    setState: vi.fn(),
  },
}))
vi.mock('@renderer/stores/artifacts', () => ({
  artifactsAccountChanged: vi.fn(),
  artifactsChanged: vi.fn(),
  artifactsHostClosed: vi.fn(),
  artifactsHostOpened: vi.fn(),
  onHiddenArtifacts: vi.fn(),
  receiveArtifactEvent: vi.fn(),
  refreshLocalArtifacts: vi.fn(),
}))
vi.mock('@renderer/stores/connection', () => ({
  useConnectionStore: { getState: () => ({ agentHost: 'connected' }), setState: vi.fn() },
}))
vi.mock('@renderer/stores/files', () => ({
  filesChanged: vi.fn(),
  refreshWatchedFiles: vi.fn(),
  rewatchFiles: vi.fn(),
}))
vi.mock('@renderer/stores/git', () => ({
  gitHostClosed: vi.fn(),
  loadGitTools: vi.fn(() => Promise.resolve()),
  receiveCurrentPr: vi.fn(),
  receiveGitStatus: vi.fn(),
  receiveGitTools: vi.fn(),
  receiveReference: vi.fn(),
  refreshShownProject: vi.fn(),
  rewatchGit: vi.fn(),
  scheduleProjectRepositoriesRefresh: vi.fn(),
  syncReferences: vi.fn(),
}))
vi.mock('@renderer/stores/github-star', () => ({
  loadGitHubStar: vi.fn(() => Promise.resolve()),
  receiveGitHubStar: vi.fn(),
}))
vi.mock('@renderer/stores/market-published', () => ({ marketPublishedChanged: vi.fn() }))
vi.mock('@renderer/stores/memory', () => ({ memoryChanged: vi.fn() }))
vi.mock('@renderer/stores/projects', () => ({
  findProjectForSession: vi.fn(),
  projectFolders: (project: { path: string; folders?: string[] }) =>
    project.folders && project.folders.length > 0 ? project.folders : [project.path],
  useProjectsStore: {
    getState: () => ({ refresh: vi.fn(() => Promise.resolve()), projects: [] }),
    subscribe: vi.fn(),
  },
}))
vi.mock('@renderer/stores/bots', () => ({
  useBotsStore: {
    getState: () => ({
      byId: {},
      load: vi.fn(() => Promise.resolve()),
      clearUnreadLocal: vi.fn(),
    }),
    subscribe: vi.fn(() => () => {}),
  },
}))
vi.mock('@renderer/stores/routines', () => ({
  routinesHostClosed: vi.fn(),
  routinesHostOpened: vi.fn(),
  useRoutinesStore: { getState: () => ({ load: vi.fn(() => Promise.resolve()) }) },
}))
vi.mock('@renderer/stores/idle-release', () => ({
  useIdleReleaseStore: { getState: () => ({ reload: vi.fn(), receive: vi.fn() }) },
}))
vi.mock('@renderer/stores/host-load', () => ({
  hostLoadClosed: vi.fn(),
  hostLoadOpened: vi.fn(),
  receiveLoad: vi.fn(),
}))
vi.mock('@renderer/stores/workflows', () => ({
  useWorkflowsStore: { getState: () => ({ changed: vi.fn() }) },
}))
vi.mock('@renderer/stores/workflow-suggestions', () => ({
  suggestionsHostOpened: vi.fn(),
  useSuggestionsStore: { getState: () => ({ receive: vi.fn() }) },
}))
vi.mock('@renderer/stores/tasks', () => ({
  tasksHostClosed: vi.fn(),
  tasksHostOpened: vi.fn(),
  useTasksStore: { getState: () => ({ load: vi.fn(() => Promise.resolve()) }) },
}))
vi.mock('@renderer/stores/sessions', () => ({
  useSessionsStore: { getState: () => ({ refresh: vi.fn(() => Promise.resolve()), byId: {} }) },
}))
vi.mock('@renderer/stores/settings', () => ({
  initSettings: vi.fn(() => Promise.resolve()),
  useSettingsStore: {
    getState: () => ({
      settings: { general: { restoreLastSession: false }, remote: { autoUpdateSshDaemons: false } },
    }),
    subscribe: vi.fn(() => () => {}),
  },
}))
vi.mock('@renderer/stores/hosts', () => ({
  initHosts: vi.fn(),
  loadHosts: vi.fn(() => Promise.resolve()),
  useHostsStore: { getState: () => ({ status: null }), subscribe: vi.fn() },
}))
vi.mock('@renderer/stores/remote', () => ({ initRemote: vi.fn(() => Promise.resolve()) }))
vi.mock('@renderer/stores/sharing', () => ({ initSharing: vi.fn(() => Promise.resolve()) }))
vi.mock('@renderer/stores/terminals', () => ({ initTerminals: vi.fn() }))
vi.mock('@renderer/stores/threads', () => ({
  keepWatched: vi.fn(),
  receiveBatch: vi.fn(),
  rewatchAll: vi.fn(),
}))
vi.mock('@renderer/stores/session-browser-tabs', () => ({
  clearHostSessionBrowserTabs: vi.fn(),
  forgetSessionBrowserTabs: vi.fn(),
  hostBrowserTabsOpened: vi.fn(),
  receiveSessionBrowserTabs: vi.fn(),
}))
vi.mock('@renderer/stores/viewers', () => ({ forgetViewers: vi.fn(), receiveViewers: vi.fn() }))
vi.mock('@renderer/stores/updates', () => ({
  initUpdates: vi.fn(() => Promise.resolve()),
  useUpdatesStore: {
    getState: () => ({ status: null }),
    subscribe: vi.fn(() => () => {}),
  },
}))
vi.mock('@renderer/stores/debug', () => ({ initDebug: vi.fn(() => Promise.resolve()) }))
vi.mock('@renderer/stores/usage', () => ({
  followUsageHosts: vi.fn(),
  loadToday: vi.fn(() => Promise.resolve()),
  loadUsageStatus: vi.fn(() => Promise.resolve()),
  receiveUsageStatus: vi.fn(),
  usageChanged: vi.fn(),
}))
vi.mock('@renderer/stores/view', () => ({
  closeHiddenArtifacts: vi.fn(),
  lastSessionId: null,
  layoutSessions: () => [],
  openArtifact: vi.fn(),
  openBot: vi.fn(),
  openSession: vi.fn(),
  resetLayout: vi.fn(),
  restoreLayout: vi.fn(),
  savedLayout: null,
  shownBotId: () => null,
  shownLayoutSessions: () => [],
  useViewStore: {
    getState: () => ({ main: { kind: 'launch' }, layout: {}, projectPath: null }),
    subscribe: vi.fn(),
  },
}))
vi.mock('@renderer/features/settings/host-requests', () => ({
  hostRequestEvent: () => false,
  hostRequestsClosed: vi.fn(),
  hostRequestsOpened: vi.fn(),
}))
vi.mock('@renderer/features/session/cross-host-delegation-tracker', () => ({
  handleCrossHostGone: vi.fn(),
  handleCrossHostOpened: vi.fn(),
  handleCrossHostSessionRemoved: vi.fn(),
  initCrossHostDelegationTracker: vi.fn(),
}))

describe('bootstrap plugin hot-sync on events and host reconnects', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capturedHostSessions = undefined
    capturedConnectionListener = undefined
    vi.stubGlobal('document', {
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
    })
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      kettu: {
        client: 'desktop',
        agents: {
          onEvent: vi.fn(),
          onConnection: vi.fn((fn: (state: string) => void) => {
            capturedConnectionListener = fn
          }),
        },
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('refreshes remote host plugins (commands, roles, surfaces, refs) when a paired host opens/reconnects', async () => {
    const { bootstrap, onHostEvent } = await import('./bootstrap')
    await bootstrap()
    expect(capturedHostSessions).toBeDefined()

    // Paired remote host opens / reconnects.
    capturedHostSessions!.opened('remote-host-1')
    expect(loadKettuCommands).toHaveBeenCalledWith('remote-host-1')
    expect(loadKettuRoles).toHaveBeenCalledWith('remote-host-1')
    expect(loadPluginSurfaces).toHaveBeenCalledWith('remote-host-1')
    expect(loadPluginRefs).toHaveBeenCalledWith('remote-host-1', { retryFailed: true })
    expect(hostScopeOpened).toHaveBeenCalledWith('remote-host-1')
    expect(leaveUninstalledPluginTheme).not.toHaveBeenCalled()

    vi.clearAllMocks()

    // Remote plugins.changed event refreshes refs with retryFailed and notifies its host scope.
    onHostEvent({ type: 'plugins.changed' }, 'remote-host-1')
    expect(loadKettuCommands).toHaveBeenCalledWith('remote-host-1')
    expect(loadKettuRoles).toHaveBeenCalledWith('remote-host-1')
    expect(pluginSurfacesChanged).toHaveBeenCalledWith('remote-host-1')
    expect(loadPluginRefs).toHaveBeenCalledWith('remote-host-1', { retryFailed: true })
    expect(hostScopeEvent).toHaveBeenCalledWith('remote-host-1', { type: 'plugins.changed' })

    vi.clearAllMocks()

    // Local agent host reconnect refreshes local plugin state and Marketplace plugins list.
    expect(capturedConnectionListener).toBeDefined()
    capturedConnectionListener!('disconnected')
    capturedConnectionListener!('connected')
    expect(loadKettuCommands).toHaveBeenCalledWith(null)
    expect(loadKettuRoles).toHaveBeenCalledWith(null)
    expect(loadPluginSurfaces).toHaveBeenCalledWith(null)
    expect(loadPluginRefs).toHaveBeenCalledWith(null, { retryFailed: true })
    expect(leaveUninstalledPluginTheme).toHaveBeenCalled()
    expect(marketPluginsChanged).toHaveBeenCalled()
  })
})
