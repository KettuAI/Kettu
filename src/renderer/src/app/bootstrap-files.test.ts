import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Project, SessionSummary } from '@shared/agent-host'

const {
  filesChangedMock,
  rewatchFilesMock,
  refreshWatchedFilesMock,
  refreshShownProjectMock,
  scheduleProjectRepositoriesRefreshMock,
  hostScopeEventMock,
  sessionsById,
  projectsList,
} = vi.hoisted(() => ({
  filesChangedMock: vi.fn(),
  rewatchFilesMock: vi.fn(),
  refreshWatchedFilesMock: vi.fn(),
  refreshShownProjectMock: vi.fn(),
  scheduleProjectRepositoriesRefreshMock: vi.fn(),
  hostScopeEventMock: vi.fn(),
  sessionsById: {} as Record<string, SessionSummary>,
  projectsList: [] as Project[],
}))

let focusListener: (() => void) | undefined

vi.mock('@renderer/app/actions', () => ({
  closeUnlistedPanes: vi.fn(),
  followShownSession: vi.fn(),
  removeEmptySessions: vi.fn(() => Promise.resolve()),
  sessionRemoved: vi.fn(),
  takeReturnedMessages: vi.fn(() => Promise.resolve()),
  usePendingSession: { getState: () => ({ pending: false }) },
}))
vi.mock('@renderer/app/events', () => ({ onAppEvent: vi.fn() }))
vi.mock('@renderer/app/host-sessions', () => ({
  goneHosts: () => [],
  hostListed: () => true,
  initHostSessions: vi.fn(),
}))
vi.mock('@renderer/app/window-title', () => ({ followWindowTitle: vi.fn() }))
vi.mock('@renderer/app/restore', () => ({ launchTarget: () => null }))
vi.mock('@renderer/features/session/composer/attachments', () => ({
  restoreDraftAttachments: vi.fn(() => Promise.resolve()),
}))
vi.mock('@renderer/features/split/layout', () => ({ allPanes: () => [] }))
vi.mock('@renderer/features/marketplace/plugin-landing', () => ({ openCatalogRow: vi.fn() }))
vi.mock('@renderer/lib/host', () => ({
  errorMessage: String,
  forgetSessionHost: vi.fn(),
  host: vi.fn(() => Promise.resolve()),
  hostAt: vi.fn(() => Promise.resolve()),
  learnSessionHosts: vi.fn(),
  sessionHost: () => null,
}))
vi.mock('@renderer/lib/host-features', () => ({ whenHostHas: vi.fn() }))
vi.mock('@renderer/lib/host-paths', () => ({ hostOfPath: () => null }))
vi.mock('@renderer/lib/platform', () => ({ isHosted: false, isWeb: false, platform: 'darwin' }))
vi.mock('@renderer/lib/page-visibility', () => ({ followPageVisibility: vi.fn() }))
vi.mock('@renderer/stores/account', () => ({
  initAccount: vi.fn(() => Promise.resolve()),
  useAccountStore: { subscribe: vi.fn(), getState: () => ({ status: null }) },
}))
vi.mock('@renderer/stores/agent-options', () => ({
  loadAgentOptions: vi.fn(() => Promise.resolve()),
  receiveAgentOptions: vi.fn(),
}))
vi.mock('@renderer/features/artifacts/place-outline', () => ({
  clearPlaceOutlineCache: vi.fn(),
}))
vi.mock('@renderer/features/artifacts/thumbnails', () => ({
  clearArtifactThumbnailsCache: vi.fn(),
}))
vi.mock('@renderer/features/artifacts/waiting-replies', () => ({
  clearWaitingRepliesCache: vi.fn(),
}))
vi.mock('@renderer/features/session/entries/artifact-changes', () => ({
  clearArtifactChangesCache: vi.fn(),
  clearArtifactVersionReadsCache: vi.fn(),
}))
vi.mock('@renderer/features/session/new-session/prepared', () => ({
  hostRestarted: vi.fn(),
  preparedRemoved: () => false,
  receivePrepared: vi.fn(),
}))
vi.mock('@renderer/features/sidebar/use-outputs', () => ({
  clearSessionOutputsCache: vi.fn(),
}))
vi.mock('@renderer/stores/devices', () => ({ initDevices: vi.fn() }))
vi.mock('@renderer/stores/browser', () => ({ initBrowser: vi.fn() }))
vi.mock('@renderer/stores/agents', () => ({
  hostAgentChanged: vi.fn(),
  hostAgentRemoved: vi.fn(),
  receiveSignInLink: vi.fn(),
  useAgentsStore: {
    getState: () => ({ refresh: vi.fn(() => Promise.resolve()), setOne: vi.fn(), remove: vi.fn() }),
    setState: vi.fn(),
  },
}))
vi.mock('@renderer/stores/artifact-viewer', () => ({ clearArtifactViewerState: vi.fn() }))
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
  filesChanged: filesChangedMock,
  rewatchFiles: rewatchFilesMock,
  refreshWatchedFiles: refreshWatchedFilesMock,
}))
vi.mock('@renderer/stores/git', () => ({
  gitHostClosed: vi.fn(),
  loadGitTools: vi.fn(() => Promise.resolve()),
  receiveCurrentPr: vi.fn(),
  receiveGitStatus: vi.fn(),
  receiveGitTools: vi.fn(),
  receiveReference: vi.fn(),
  refreshShownProject: refreshShownProjectMock,
  rewatchGit: vi.fn(),
  scheduleProjectRepositoriesRefresh: scheduleProjectRepositoriesRefreshMock,
  syncReferences: vi.fn(),
}))
vi.mock('@renderer/stores/github-star', () => ({
  loadGitHubStar: vi.fn(() => Promise.resolve()),
  receiveGitHubStar: vi.fn(),
}))
vi.mock('@renderer/stores/marketplace', () => ({
  marketConnectionChanged: vi.fn(),
  marketKeysChanged: vi.fn(),
  marketPluginsChanged: vi.fn(),
  useMarketplaceStore: { getState: () => ({}) },
}))
vi.mock('@renderer/stores/market-published', () => ({ marketPublishedChanged: vi.fn() }))
vi.mock('@renderer/stores/kettu-commands', () => ({
  loadKettuCommands: vi.fn(() => Promise.resolve()),
}))
vi.mock('@renderer/stores/plugin-surfaces', () => ({
  loadPluginSurfaces: vi.fn(() => Promise.resolve()),
  pluginSurfacesChanged: vi.fn(),
}))
vi.mock('@renderer/stores/kettu-roles', () => ({ loadKettuRoles: vi.fn(() => Promise.resolve()) }))
vi.mock('@renderer/stores/plugin-refs', () => ({ loadPluginRefs: vi.fn(() => Promise.resolve()) }))
vi.mock('@renderer/stores/memory', () => ({ memoryChanged: vi.fn() }))
vi.mock('@renderer/stores/projects', () => ({
  findProjectForSession: (
    projects: readonly Project[],
    session: Pick<SessionSummary, 'projectPath'>,
  ) =>
    projects.find(
      (project) =>
        project.path === session.projectPath || project.folders?.includes(session.projectPath),
    ),
  projectFolders: (project: Pick<Project, 'path' | 'folders'>) =>
    project.folders && project.folders.length > 0 ? project.folders : [project.path],
  useProjectsStore: {
    getState: () => ({ refresh: vi.fn(() => Promise.resolve()), projects: projectsList }),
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
  useSessionsStore: {
    getState: () => ({
      refresh: vi.fn(() => Promise.resolve()),
      byId: sessionsById,
      upsert: (summary: SessionSummary) => {
        sessionsById[summary.id] = summary
      },
    }),
  },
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
vi.mock('@renderer/stores/host-scope', () => ({
  hostScopeEvent: hostScopeEventMock,
  hostScopeOpened: vi.fn(),
}))
vi.mock('@renderer/stores/hosts', () => ({
  initHosts: vi.fn(),
  loadHosts: vi.fn(() => Promise.resolve()),
  useHostsStore: { getState: () => ({ status: null }), subscribe: vi.fn() },
}))
vi.mock('@renderer/stores/remote', () => ({ initRemote: vi.fn(() => Promise.resolve()) }))
vi.mock('@renderer/stores/sharing', () => ({ initSharing: vi.fn(() => Promise.resolve()) }))
vi.mock('@renderer/stores/terminals', () => ({ initTerminals: vi.fn() }))
vi.mock('@renderer/stores/themes', () => ({
  followUninstalledPluginThemes: vi.fn(),
  initThemes: vi.fn(() => Promise.resolve()),
  leaveUninstalledPluginTheme: vi.fn(() => Promise.resolve()),
}))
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
vi.mock('@renderer/stores/autofix', () => ({
  autoFixHostClosed: vi.fn(),
  loadAutoFixSnapshot: vi.fn(() => Promise.resolve()),
  receiveAutoFixWatch: vi.fn(),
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

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 'sess-1',
    agentId: 'claude-code',
    projectPath: '/work/primary',
    scratch: false,
    title: 'Test',
    createdAt: 1,
    updatedAt: 1,
    status: 'running',
    attention: 'none',
    permissionCount: 0,
    parentId: null,
    origin: 'user',
    routine: null,
    description: null,
    missing: false,
    branch: null,
    pr: null,
    cache: null,
    model: null,
    pinnedAt: null,
    archivedAt: null,
    acpSessionId: null,
    ...overrides,
  }
}

describe('bootstrap multi-directory files refresh wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    focusListener = undefined
    for (const key of Object.keys(sessionsById)) delete sessionsById[key]
    projectsList.length = 0
    vi.stubGlobal('document', {
      documentElement: { dataset: {} },
      addEventListener: vi.fn(),
    })
    vi.stubGlobal('window', {
      addEventListener: vi.fn((name: string, fn: () => void) => {
        if (name === 'focus') focusListener = fn
      }),
      kettu: {
        client: 'desktop',
        agents: {
          onEvent: vi.fn(),
          onConnection: vi.fn(),
        },
      },
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('notifies filesChanged for all project roots when an agent turn completes', async () => {
    projectsList.push({
      path: '/work/primary',
      name: 'workspace',
      folders: ['/work/primary', '/work/secondary'],
      missing: false,
      lastOpenedAt: 100,
      pinnedAt: null,
      order: null,
    })
    sessionsById['sess-1'] = makeSession({ status: 'running' })

    const { onHostEvent } = await import('./bootstrap')
    onHostEvent({
      type: 'session.summary',
      summary: makeSession({ status: 'ready' }),
    })

    expect(filesChangedMock).toHaveBeenCalledWith('/work/primary')
    expect(filesChangedMock).toHaveBeenCalledWith('/work/secondary')
  })

  it('forwards remote host files.changed events to filesChanged instead of dropping them', async () => {
    const { onHostEvent } = await import('./bootstrap')
    const remotePath = 'kettu-host:0123456789abcdef0123456789abcdef:/srv/repo'

    onHostEvent(
      { type: 'files.changed', projectPath: remotePath },
      '0123456789abcdef0123456789abcdef',
    )

    expect(filesChangedMock).toHaveBeenCalledWith(remotePath)
    expect(hostScopeEventMock).not.toHaveBeenCalled()
  })

  it('refreshes watched file trees alongside git status on window focus', async () => {
    const { bootstrap } = await import('./bootstrap')
    await bootstrap()
    expect(focusListener).toBeDefined()

    focusListener!()

    expect(refreshShownProjectMock).toHaveBeenCalledTimes(1)
    expect(refreshWatchedFilesMock).toHaveBeenCalledTimes(1)
  })
})
