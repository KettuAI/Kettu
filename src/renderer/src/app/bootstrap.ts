import type { HostEvent, SessionSummary } from '@shared/agent-host'
import { hasValidAgentId, type AgentId } from '@shared/agents'
import {
  FrontBotTracker,
  FrontSessionsTracker,
  OpenedSessionsTracker,
} from '@shared/front-sessions'
import { hostDisplayName, type HostStatus } from '@shared/remote/hosts'
import { consumePageRecoveryHash } from '@shared/page-recovery'
import { explicitHostOfProjectPath, hostOfSessionKey } from '@shared/session-keys'
import type { SessionWindowTarget } from '@shared/session-window'
import {
  closeUnlistedPanes,
  followShownSession,
  removeEmptySessions,
  sessionRemoved,
  clearReturnedDraft,
  takeReturnedMessages,
} from '@renderer/app/actions'
import { hasPendingSessions } from '@renderer/stores/pending-sessions'
import { emitAppEvent, onAppEvent } from '@renderer/app/events'
import { launchTarget } from '@renderer/app/restore'
import {
  followSessionWindows,
  holdOwnSession,
  leaveSessionsElsewhere,
} from '@renderer/app/session-window'
import { followTabWindows, holdOwnTab, showOwnTab } from '@renderer/app/tab-window'
import { restoreDraftAttachments } from '@renderer/features/session/composer/attachments'
import { allPanes, focusedPane, MAX_PANES, readLayout } from '@renderer/features/split/layout'
import { pluginForgotMemory } from '@renderer/features/marketplace/plugin-forgot-memory'
import { pluginInstallHostClosed } from '@renderer/features/marketplace/plugin-hooks'
import { openCatalogRow } from '@renderer/features/marketplace/plugin-landing'
import { frameTold } from '@renderer/lib/plugin-frame/told'
import { pluginViewChanged } from '@renderer/features/plugin-views/view-changes'
import {
  botHost,
  errorMessage,
  followPairedRemoteHosts,
  followRemoteHosts,
  forgetSessionHost,
  fromLocalHostEvent,
  host,
  hostAt,
  learnSessionHosts,
  probeLocalSession,
  resolveSessionHost,
  reloadAppWindow,
  sessionHost,
} from '@renderer/lib/host'
import {
  finalizeSessionStorageMigration,
  hasPendingSessionStorageMigration,
} from '@renderer/lib/session-storage-migration'
import { whenHostHas } from '@renderer/lib/host-features'
import { hostOfPath } from '@renderer/lib/host-paths'
import { syncScrollbarStyles } from '@renderer/lib/conditional-styles'
import { installFocusVisibleAncestors } from '@renderer/lib/focus-visible-ancestors'
import { installScrollbars } from '@renderer/lib/scrollbars'
import { isHosted, isWeb, multiHost, platform } from '@renderer/lib/platform'
import {
  followPageVisibility,
  followWindowFocus,
  isWindowUnfocused,
  setHostWindowHidden,
  subscribeWindowBlurred,
} from '@renderer/lib/page-visibility'
import { afterLaunch, launchBegins } from '@renderer/lib/launch-shown'
import { followCauses, noteCause } from '@renderer/lib/request-cause'
import { setWindowFullScreen } from '@renderer/lib/window-fullscreen'
import { initScreenWindows } from '@renderer/stores/screen-windows-init'
import { receiveMigrationProgress } from '@renderer/stores/migration'
import { initAccount, useAccountStore } from '@renderer/stores/account'
import { loadBrandAssets } from '@renderer/components/providers/brand-icons'
import { toast } from '@renderer/components/ui/toast'
import { identityOf } from '@renderer/features/account/model'
import { i18n, loadEnglishWhenIdle } from '@renderer/lib/i18n'
import { initConfigSync } from '@renderer/stores/config-sync'
import { loadAgentOptions, receiveAgentOptions } from '@renderer/stores/agent-options'
import { initDevices } from '@renderer/stores/devices'
import { initBrowser } from '@renderer/stores/browser'
import { initTabBrowser } from '@renderer/stores/tab-session'
import { clearPlaceOutlineCache } from '@renderer/features/artifacts/place-outline'
import { saveBackSyncStopped } from '@renderer/features/artifacts/save-back'
import { clearArtifactThumbnailsCache } from '@renderer/features/artifacts/thumbnails'
import { watchDrafts } from '@renderer/stores/artifact-drafts'
import { recheckMissingProjects, watchMissingProjects } from './missing-projects'
import { watchUnsavedCanvases } from '@renderer/features/artifacts/canvas-unsaved'
import { watchViewerEdits } from '@renderer/features/artifacts/viewer-edits'
import { clearWaitingRepliesCache } from '@renderer/features/artifacts/waiting-replies'
import {
  clearArtifactChangesCache,
  clearArtifactVersionReadsCache,
} from '@renderer/features/session/entries/artifact-changes'
import { invalidateFilePreviewCache } from '@renderer/features/files/file-hover-cache'
import { sessionWorkspaceRoots } from '@renderer/features/files/multi-root'
import { forgetSessionMedia } from '@renderer/features/session/media/grants'
import {
  botPreparedHostRestarted,
  botPreparedRemoved,
  receiveBotPrepared,
} from '@renderer/features/bots/bot-prepared'
import { botOfChatSession } from '@renderer/features/bots/open-bot-chat'
import { readHostDefaultAgent } from '@renderer/features/session/new-session/default-agent'
import { followFirstProject } from '@renderer/features/session/new-session/draft-transfer'
import {
  hostRestarted,
  preparedRemoved,
  receivePrepared,
} from '@renderer/features/session/new-session/prepared'
import {
  isRemovedPrepared,
  noteRemovedPrepared,
} from '@renderer/features/session/new-session/removed-prepared'
import { clearSessionOutputsCache } from '@renderer/features/sidebar/use-outputs'
import {
  hostAgentChanged,
  hostAgentRemoved,
  receiveSignInLink,
  useAgentsStore,
} from '@renderer/stores/agents'
import { loadProxyHealth, receiveProxyHealth } from '@renderer/stores/proxy-health'
import { clearArtifactViewerState } from '@renderer/stores/artifact-viewer'
import {
  artifactsAccountChanged,
  artifactsChanged,
  artifactsHostClosed,
  artifactsHostOpened,
  onHiddenArtifacts,
  receiveArtifactEvent,
  refreshLocalArtifacts,
} from '@renderer/stores/artifacts'
import { useConnectionStore } from '@renderer/stores/connection'
import {
  filesChanged,
  refreshWatchedFiles,
  rewatchFiles,
  sessionTurnEnded,
} from '@renderer/stores/files'
import {
  gitHostClosed,
  loadGitTools,
  receiveCurrentPr,
  receiveGitStatus,
  receiveGitTools,
  receiveProjectDeepScanProgress,
  receiveReference,
  refreshShownProject,
  rewatchGit,
  syncReferences,
} from '@renderer/stores/git'
import { foldersOfTurn, projectTurnEnded } from '@renderer/stores/turn-repositories'
import { needsRepositorySummaries } from '@renderer/stores/project-repos'
import { notifyProjectConfigConsentsChanged } from '@renderer/stores/project-config-events'
import { loadGitHubStar, receiveGitHubStar } from '@renderer/stores/github-star'
import {
  marketConnectionChanged,
  marketKeysChanged,
  pluginProgressed,
  skillProgressed,
  useMarketplaceStore,
  marketPluginsChanged,
} from '@renderer/stores/marketplace'
import { cardsChanged } from '@renderer/stores/market-cards'
import { botTemplatesChanged, marketRolesChanged } from '@renderer/stores/market-templates'
import { marketPublishedChanged } from '@renderer/stores/market-published'
import { loadKettuCommands } from '@renderer/stores/kettu-commands'
import { receivePluginUiEvent } from '@renderer/features/slots/ui-events'
import { loadPluginSurfaces, pluginSurfacesChanged } from '@renderer/stores/plugin-surfaces'
import {
  clearHostPluginProjectAdds,
  loadPendingPluginProjectAdds,
  receivePluginProjectAddEvent,
} from '@renderer/stores/plugin-project-adds'
import {
  loadHostSshForwards,
  receiveSshForwards,
  receiveSshLeases,
  receiveSshVault,
} from '@renderer/stores/ssh-vault'
import {
  receiveSshSignInAsk,
  receiveSshSignInEnded,
  receiveSshSignInOffer,
  sshSignInHostClosed,
} from '@renderer/stores/ssh-sign-in'
import { loadKettuRoles } from '@renderer/stores/kettu-roles'
import { loadPluginRefs } from '@renderer/stores/plugin-refs'
import { memoryChanged } from '@renderer/stores/memory'
import { findProjectForSession, projectFolders, useProjectsStore } from '@renderer/stores/projects'
import {
  explainStoppedHost,
  receiveFolderChange,
  resumeFolderChange,
} from '@renderer/stores/project-folder'
import { followProjectMoves } from '@renderer/lib/project-moves'
import { sessionFolder } from '@renderer/lib/session-folder'
import { loadSiteDomains } from '@renderer/lib/site-domain'
import { whenIdle } from '@renderer/lib/when-idle'
import { receiveBotGroups } from '@renderer/stores/bot-groups'
import { receiveExternalConnect } from '@renderer/stores/external-connects'
import {
  botsHostClosed,
  botsHostOpened,
  followBotHosts,
  resolveShownBotChatSession,
  useBotsStore,
} from '@renderer/stores/bots'
import { routinesHostClosed, routinesHostOpened, useRoutinesStore } from '@renderer/stores/routines'
import { useIdleReleaseStore } from '@renderer/stores/idle-release'
import { followLaunchLists, launchChose } from '@renderer/stores/launch-lists'
import { useProtocolBridgeStore } from '@renderer/stores/protocol-bridge'
import {
  autoFixHostClosed,
  loadAutoFixSnapshot,
  receiveAutoFixWatch,
} from '@renderer/stores/autofix'
import { hostLoadClosed, hostLoadOpened, receiveLoad } from '@renderer/stores/host-load'
import { useWorkflowsStore } from '@renderer/stores/workflows'
import {
  forgetInboxSession,
  inboxHostOpened,
  observeInboxSessionSummary,
  receiveInboxSuggestion,
} from '@renderer/features/inbox/use-requests'
import { notifyInboxMessageArrived } from '@renderer/features/inbox/inbox-notify'
import {
  agentInboxHostClosed,
  agentInboxHostOpened,
  knownInboxItem,
  loadInboxAtLaunch,
  useAgentInboxStore,
} from '@renderer/stores/agent-inbox'
import {
  loadReminders,
  receiveReminder,
  remindedSessionsOpened,
  remindersHostClosed,
  remindersHostLost,
} from '@renderer/stores/reminders'
import { suggestionsHostOpened, useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { tasksHostClosed, tasksHostOpened, useTasksStore } from '@renderer/stores/tasks'
import { cancelPendingSummary, enqueueSessionSummary } from '@renderer/stores/frame-batch'
import {
  hostSupportsArchivedLazy,
  hydrateSessionSummary,
  scheduleArchivedStatsRefresh,
} from '@renderer/stores/archived-sessions'
import {
  clearOpenedMarks,
  markSessionUnread,
  registerOpenSessionIdsReader,
  registerRoutineNameReader,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { closeOwnWindow } from '@renderer/stores/session-windows'
import { isMainWindow, ownSession, ownTab } from '@renderer/lib/window-role'
import { initSettings, useSettingsStore } from '@renderer/stores/settings'
import {
  agentProvidersHostOpened,
  loadHostModelProviders,
  receiveAgentProviderHostEvent,
} from '@renderer/stores/agent-providers'
import { receiveExternalQuotasChanged } from '@renderer/stores/external-quotas'
import { hostScopeEvent, hostScopeOpened } from '@renderer/stores/host-scope'
import {
  fleetHostClosed,
  fleetHostEvent,
  fleetHostOpened,
  initFleetUpdates,
} from '@renderer/stores/fleet-updates'
import {
  initHosts,
  loadHosts,
  otherHosts,
  resolveHostLabel,
  useHostsStore,
  wakeOnDemandHost,
} from '@renderer/stores/hosts'
import { receiveProvidersChanged } from '@renderer/stores/providers'
import { initRemote } from '@renderer/stores/remote'
import { initRemoteDataServices } from '@renderer/stores/remote-data-services'
import { initSharing } from '@renderer/stores/sharing'
import { shownSides, useSidesStore } from '@renderer/stores/sides'
import { initTerminals } from '@renderer/stores/terminals'
import {
  followUninstalledPluginThemes,
  initThemes,
  leaveUninstalledPluginTheme,
} from '@renderer/stores/themes'
import {
  keepWatched,
  receiveBatch,
  registerOpenFailed,
  rewatchAll,
  useThreadsStore,
} from '@renderer/stores/threads'
import {
  clearHostSessionBrowserTabs,
  forgetSessionBrowserTabs,
  hostBrowserTabsOpened,
  receiveSessionBrowserTabs,
} from '@renderer/stores/session-browser-tabs'
import { forgetViewers, receiveViewers } from '@renderer/stores/viewers'
import { initUpdates } from '@renderer/stores/updates'
import { initBrowserExtensionUpdates } from '@renderer/stores/browser-extension-updates'
import { initDebug } from '@renderer/stores/debug'
import {
  followUsageHosts,
  loadToday,
  loadUsageStatus,
  receiveUsageStatus,
  refreshOpenCodeLimits,
  usageChanged,
} from '@renderer/stores/usage'
import { reloadPromptStashFromStorage } from '@renderer/stores/prompt-stash'
import {
  clearLayoutForPageRecovery,
  closeHiddenArtifacts,
  lastSessionId,
  layoutSessions,
  openArtifact,
  openSession,
  registerOpenAgainListener,
  registerOpenSessionHydrator,
  resetLayout,
  restoreLayout,
  savedLayout,
  sessionsShown,
  shownBotId,
  shownLayoutSessions,
  shownTaskId,
  THIS_COMPUTER,
  updateMigratedLastSessionId,
  useViewStore,
} from '@renderer/stores/view'
import { takeHomeMoved } from '@renderer/web/home-moved'
import { noteTaskOpened } from '@renderer/features/tasks/actions'
import {
  hostRequestEvent,
  hostRequestsClosed,
  hostRequestsOpened,
} from '@renderer/features/settings/host-requests'
import { draftReportHostClosed, draftReportHostOpened } from './draft-report'
import { goneHosts, hostListed, initHostSessions } from './host-sessions'
import { readList, stopLists } from './list-reads'
import { isAutomaticNavigation, withAutomaticNavigation } from './navigation-context'
import { openFailed } from './open-failed'
import { showUnreadableNotices } from './unreadable-notices'
import { watchUnreadFiles } from './unread-files'
import { reportPageLoad } from './page-load'
import { reportWindowContent } from './window-content'
import { followWindowTitle } from './window-title'
import { followRunningBeat } from './running-beat'

/** Refreshes a host's plugin-backed commands, roles, surfaces and link/mention refs. */
export function refreshHostPlugins(
  hostId: string | null,
  options: { loadSurfaces?: boolean } = {},
): void {
  void loadKettuCommands(hostId)
  void loadKettuRoles(hostId)
  if (options.loadSurfaces) void loadPluginSurfaces(hostId)
  else pluginSurfacesChanged(hostId)
  void loadPluginRefs(hostId, { retryFailed: true })
  // A plugin uninstalled while off takes its chosen theme with it, though no theme changed.
  if (hostId === null) void leaveUninstalledPluginTheme()
}

/** An event of this computer's agent host, or with `hostId` of another host's. */
export function onHostEvent(event: HostEvent, hostId: string | null = null): void {
  if (hostId === null) fromLocalHostEvent(event)
  // Another host's requests of devices of the account, which this computer may answer too.
  if (hostId !== null && hostRequestEvent(hostId, event)) return
  switch (event.type) {
    case 'session.patches':
      receiveBatch(event.batch)
      return
    case 'session.side':
    case 'session.summary': {
      // A prepared session belongs to New session or BotEmptyComposer alone until its first message.
      if (event.summary.prepared) {
        if (event.summary.origin === 'bot_main' || event.summary.bot !== null) {
          receiveBotPrepared(event.summary, hostId)
        } else {
          receivePrepared(event.summary, hostId)
        }
        return
      }
      if (isRemovedPrepared(event.summary.id)) return
      if (event.type === 'session.summary') observeInboxSessionSummary(event.summary)
      enqueueSessionSummary(
        event.summary,
        (summary) => {
          if (hostId === null) noteCause('turn')
          // 回合结束时刷新非实时仓库摘要、项目文件树以及媒体缓存。
          const { projects } = useProjectsStore.getState()
          const owner = findProjectForSession(projects, summary)
          if (owner && needsRepositorySummaries(owner)) projectTurnEnded(owner.path, summary)
          // Every folder its view follows, which leaves their refresh to this one.
          const roots = new Set(sessionWorkspaceRoots(sessionFolder(summary), summary, projects))
          roots.add(summary.projectPath)
          for (const folder of summary.folders ?? []) roots.add(folder)
          if (owner) {
            for (const folder of projectFolders(owner)) roots.add(folder)
          }
          roots.delete('')
          const followed = Boolean(useThreadsStore.getState().replicas[summary.id]?.state)
          sessionTurnEnded(summary.id, roots, followed, foldersOfTurn(summary, roots))
        },
        (summary) => useSessionsStore.getState().upsert(summary),
        (id) => useSessionsStore.getState().byId[id],
      )
      return
    }
    case 'session.removed': {
      const prevSummary = useSessionsStore.getState().byId[event.sessionId]
      cancelPendingSummary(event.sessionId)
      forgetInboxSession(event.sessionId)
      forgetViewers(event.sessionId)
      forgetSessionBrowserTabs(event.sessionId)
      forgetSessionMedia(event.sessionId)
      invalidateFilePreviewCache({ sessionId: event.sessionId })
      const wasPrepared = preparedRemoved(event.sessionId) || botPreparedRemoved(event.sessionId)
      const unlisted = wasPrepared || event.prepared === true
      if (unlisted) noteRemovedPrepared(event.sessionId)
      // A host before 0.1.104 could list a prepared session just before it removed it.
      if (!unlisted || prevSummary) sessionRemoved(event.sessionId)
      forgetSessionHost(event.sessionId, hostId)
      // Every window hears of these, most of a session it never knew.
      if (event.prepared && !prevSummary) return
      if (!prevSummary || prevSummary.archivedAt !== null) {
        scheduleArchivedStatsRefresh(hostId)
      }
      return
    }
    case 'session.returned':
      void takeReturnedMessages(event.sessionId, hostId)
      return
    case 'session.returnedCleared':
      clearReturnedDraft(event.sessionId, event.text, event.attachmentIds)
      return
    case 'session.viewers':
      receiveViewers(event.sessionId, event.viewers)
      return
    case 'browser.tabs':
      receiveSessionBrowserTabs(event.sessionId, event.tabs)
      return
    case 'projects.changed':
      useProjectsStore.getState().setAll(event.projects, hostId)
      if (event.noProject) useProjectsStore.getState().setNoProject(hostId, event.noProject)
      if (event.projectGroups !== undefined) {
        useProjectsStore.getState().setProjectGroups(hostId, event.projectGroups)
      }
      scheduleArchivedStatsRefresh(hostId)
      return
    case 'projects.folderChangeChanged':
      receiveFolderChange(hostId, event.change)
      return
    case 'projects.deepScanProgress':
      receiveProjectDeepScanProgress(event.progress)
      return
    case 'git.changed':
      receiveGitStatus(event.status)
      return
    case 'files.changed':
      filesChanged(event.projectPath)
      return
    case 'git.pr':
      receiveCurrentPr(event.projectPath, event.pr)
      return
    case 'git.reference':
      receiveReference(event.url, event.found, hostId)
      return
    case 'git.tools':
      receiveGitTools(hostId, event.tools)
      return
    case 'autofix.changed':
      receiveAutoFixWatch(hostId, event.watch)
      return
    case 'agent.status':
      if (!hasValidAgentId(event.status)) return
      if (hostId === null) useAgentsStore.getState().setOne(event.status)
      else {
        hostAgentChanged(hostId, event.status)
        hostScopeEvent(hostId, event)
      }
      return
    case 'agent.removed':
      if (hostId === null) useAgentsStore.getState().remove(event.agentId)
      else {
        hostAgentRemoved(hostId, event.agentId)
        hostScopeEvent(hostId, event)
      }
      return
    case 'agent.options':
      receiveAgentOptions(event.options, hostId)
      return
    case 'agents.signInLink':
      receiveSignInLink(hostId, event.agentId, event.url)
      return
    case 'routine.changed':
      useRoutinesStore.getState().receive(event.routine, hostId)
      return
    case 'routine.removed':
      useRoutinesStore.getState().removed(event.routineId, hostId)
      return
    case 'routine.run':
      useRoutinesStore.getState().receiveRun(event.run, hostId)
      return
    case 'bot.changed':
      useBotsStore.getState().receiveBot(event.bot, hostId)
      return
    case 'bot.removed':
      useBotsStore.getState().receiveRemoved(event.botId, hostId)
      return
    case 'bot.externalConnect':
      receiveExternalConnect(hostId, event.state)
      return
    case 'bot.groupsChanged':
      receiveBotGroups(hostId, event.state)
      return
    case 'bot.request':
      useBotsStore.getState().receiveRequest(event.request, hostId)
      return
    case 'bot.requestsRemoved':
      useBotsStore.getState().receiveRequestsRemoved(event.botId, event.requestIds, hostId)
      return
    case 'bot.memoryProposals':
      useBotsStore.getState().receiveMemoryProposals(event.botId, event.proposals, hostId)
      return
    case 'bot.channelsChanged':
      useBotsStore.getState().receiveChannels(event.channels, hostId)
      return
    case 'bot.targetsChanged': {
      const bots = useBotsStore.getState()
      if (
        bots.targetsHome === hostId &&
        (bots.targets.length > 0 || bots.targetsState.status === 'error')
      ) {
        void bots.refreshTargets(hostId)
      }
      return
    }
    case 'task.changed':
      useTasksStore.getState().receive(event.task, hostId)
      return
    case 'task.removed':
      useTasksStore.getState().removed(event.taskId)
      return
    case 'workflows.changed':
      useWorkflowsStore.getState().changed(hostId)
      return
    case 'workflows.suggestion':
      useSuggestionsStore.getState().receive(event.suggestion)
      receiveInboxSuggestion(event.suggestion)
      return
    case 'agentInbox.changed': {
      const existed = event.item ? knownInboxItem(event.item, hostId) : true
      useAgentInboxStore.getState().receive(event, hostId)
      if (event.item && !existed) {
        notifyInboxMessageArrived(event.item, hostId)
      }
      return
    }
    case 'reminder.changed':
      receiveReminder(event, hostId)
      return
    case 'idleRelease.changed':
      useIdleReleaseStore.getState().receive(hostId, event.state)
      return
    case 'protocolBridge.changed':
      useProtocolBridgeStore.getState().receive(hostId, event.status)
      return
    case 'migration.progress':
      receiveMigrationProgress(hostId, event.progress)
      return
    case 'host.load':
      receiveLoad(hostId, event.load)
      return
    case 'ssh.leases':
      receiveSshLeases(hostId, event.leases)
      return
    case 'ssh.forwards':
      receiveSshForwards(hostId, event.forwards)
      return
    case 'ssh.signInOffer':
      void receiveSshSignInOffer(hostId, event.askId)
      return
    case 'ssh.signInAsk':
      receiveSshSignInAsk(hostId, event.ask)
      return
    case 'ssh.signInEnded':
      receiveSshSignInEnded(hostId, event.askId, event.reason)
      return
    case 'plugins.frameTold':
      frameTold(event.frames, event.message)
      return
    case 'plugins.viewChanged':
      pluginViewChanged(hostId, event.pluginId, event.views)
      return
  }
  receiveArtifactEvent(event, hostId)
  if (receivePluginProjectAddEvent(event, hostId) || receivePluginUiEvent(event, hostId)) return
  receiveAgentProviderHostEvent(hostId, event)
  if (event.type === 'usage.externalQuotasChanged') receiveExternalQuotasChanged(hostId)
  if (event.type === 'artifacts.changed') artifactsChanged(hostId)
  if (event.type === 'artifacts.syncStopped') {
    saveBackSyncStopped(event.path, event.reason ?? 'changed')
  }
  if (event.type === 'memory.changed') memoryChanged(hostId)
  if (event.type === 'cards.changed') cardsChanged(hostId)
  if (event.type === 'botTemplates.changed') botTemplatesChanged(hostId)
  if (event.type === 'roles.changed') {
    marketRolesChanged(hostId)
    void loadKettuRoles(hostId)
  }
  if (event.type === 'memory.forgotten') pluginForgotMemory(event, hostId)
  if (event.type === 'plugins.changed') {
    refreshHostPlugins(hostId)
    memoryChanged(hostId)
  }
  // The rest is each host's own: another host's goes to its Settings, if they have shown it.
  if (hostId !== null && event.type === 'usage.changed') usageChanged(hostId)
  // Only this window's own host is asked to star, as the prompts show its record.
  if (event.type === 'star.changed') {
    if (hostId === null) receiveGitHubStar(event.state)
    return
  }
  if (event.type === 'settings.open') {
    // A row of the desktop app's own comes only from this computer's host.
    openCatalogRow(event.section, event.item, event.row, hostId)
    return
  }
  if (hostId !== null) {
    fleetHostEvent(hostId, event)
    return hostScopeEvent(hostId, event)
  }
  switch (event.type) {
    case 'environment.changed':
      useAgentsStore.setState({ environment: event.info })
      break
    case 'proxy.healthChanged':
      receiveProxyHealth(event.status)
      break
    case 'usage.changed':
      usageChanged()
      break
    case 'usage.status':
      receiveUsageStatus(event.status)
      break
    case 'market.discoveryChanged':
      if (useMarketplaceStore.getState().discovery)
        void useMarketplaceStore.getState().loadDiscovery()
      if (useMarketplaceStore.getState().terminal)
        void useMarketplaceStore.getState().loadTerminal()
      break
    case 'market.skillProgress':
      skillProgressed(event)
      break
    case 'market.pluginProgress':
      pluginProgressed(event)
      break
    case 'market.skillTerminalChanged':
      if (useMarketplaceStore.getState().skillTerminal)
        void useMarketplaceStore.getState().loadSkillTerminal()
      break
    case 'market.mcpCheckChanged':
      useMarketplaceStore.getState().mcpCheckChanged(event.serverId, event.check)
      break
    case 'market.mcpToolsChanged':
      useMarketplaceStore.getState().mcpToolsChanged(event.serverId, event.changes)
      break
    case 'market.keysChanged':
      marketKeysChanged()
      break
    case 'market.connectionChanged':
      marketConnectionChanged(event)
      break
    case 'plugins.changed':
      marketPluginsChanged()
      break
    case 'market.publishedChanged':
      marketPublishedChanged(null)
      break
    case 'providers.changed':
      receiveProvidersChanged(null)
      break
    case 'projectConfig.consentsChanged':
      notifyProjectConfigConsentsChanged(null, event)
      break
  }
}

/** Finishes Phase 2 storage key cleanup once this computer's session list has loaded. */
async function finalizePendingSessionMigration(): Promise<void> {
  if (typeof localStorage === 'undefined' || !hasPendingSessionStorageMigration(localStorage)) {
    return
  }
  const { loaded, error, byId } = useSessionsStore.getState()
  if (!loaded || error !== null) return
  const localIds = new Set<string>()
  for (const id of Object.keys(byId)) {
    if (hostOfSessionKey(id) === null) localIds.add(id)
  }
  const checkLocal = hostSupportsArchivedLazy(null)
    ? (bareId: string) => probeLocalSession(bareId).catch(() => null)
    : undefined
  const result = await finalizeSessionStorageMigration(localStorage, localIds, checkLocal)
  if (result.migratedLastSessionId) {
    updateMigratedLastSessionId(result.migratedLastSessionId.from, result.migratedLastSessionId.to)
  }
  if (result.changedPromptStash) reloadPromptStashFromStorage()
}

/** The projects and sessions, by which launch chooses what to show. */
function loadLists(): Promise<unknown> {
  return readList(null, 'lists', () =>
    Promise.all([useProjectsStore.getState().refresh(), useSessionsStore.getState().refresh()]),
  ).then(() => finalizePendingSessionMigration())
}

/** What the shell shows beside them and the inbox; `bots` ends with the Bots. */
function loadBesideLists(): { bots: Promise<unknown>; all: Promise<unknown> } {
  const bots = useBotsStore.getState().load()
  const all = Promise.allSettled([
    useRoutinesStore.getState().load(),
    bots,
    useTasksStore.getState().load(),
    loadReminders(null),
    loadAgentOptions(),
  ])
  return { bots, all }
}

/**
 * This computer's agents. The host answers once it has detected them, after the login shell and
 * each harness's `--version`, so launch does not wait for them.
 */
function loadAgents(): Promise<void> {
  return readList(null, 'agents', () => useAgentsStore.getState().refresh())
}

const MARKETPLACE_WARMUP_DELAY_MS = 4_000
const MARKETPLACE_WARMUP_INTERVAL_MS = 6 * 60 * 60_000
let marketplaceWarmupTimer: ReturnType<typeof setTimeout> | null = null
let marketplaceWarmupInterval: ReturnType<typeof setInterval> | null = null

/**
 * Lightweight background warmup of installed Marketplace state (plugins, workflows, community
 * standings, managed skill updates, and MCP statuses) so Sidebar badges and Settings › Updates
 * reflect pending reviews and available updates without opening Marketplace first.
 */
function runMarketplaceWarmup(): void {
  const market = useMarketplaceStore.getState()
  const settings = useSettingsStore.getState().settings
  const tasks: Promise<unknown>[] = [
    market.loadPlugins(),
    market.loadCommunityInstalled(false),
    useWorkflowsStore.getState().load(null),
  ]
  if (settings.marketplace.skills.length > 0) {
    tasks.push(market.checkSkillUpdates())
  }
  if (settings.marketplace.mcp.length > 0) {
    tasks.push(market.loadConnections(), market.loadMcpChecks(), market.loadMcpToolChanges())
  }
  void Promise.allSettled(tasks)
}

function scheduleMarketplaceWarmup(): void {
  if (marketplaceWarmupTimer !== null) clearTimeout(marketplaceWarmupTimer)
  marketplaceWarmupTimer = setTimeout(() => {
    marketplaceWarmupTimer = null
    runMarketplaceWarmup()
  }, MARKETPLACE_WARMUP_DELAY_MS)
  if (marketplaceWarmupInterval === null) {
    marketplaceWarmupInterval = setInterval(runMarketplaceWarmup, MARKETPLACE_WARMUP_INTERVAL_MS)
  }
}

/** Reads what launch leaves out for being large, so that its first use seldom waits for it. */
function loadRestWhenIdle(): void {
  loadEnglishWhenIdle()
  for (const load of [loadSiteDomains, loadBrandAssets]) {
    whenIdle(() => {
      load().catch((error: unknown) => console.warn('Could not read ahead', error))
    })
  }
  whenIdle(() => {
    import('@renderer/features/session/older-steps')
      .then(({ shortenOlderSteps }) => shortenOlderSteps())
      .catch((error: unknown) => console.warn('Could not start shortening older steps', error))
  })
}

/** Loads everything the shell shows; also runs after the agent host comes back. */
export async function loadHostState(): Promise<void> {
  useIdleReleaseStore.getState().reload(null)
  hostLoadOpened(null)
  refreshLocalArtifacts()
  await Promise.allSettled([
    loadLists(),
    loadBesideLists().all,
    useAgentInboxStore.getState().load(null),
    loadAgents(),
    loadProxyHealth(),
    loadGitTools(),
    loadAutoFixSnapshot(null),
    loadGitHubStar(),
    loadUsageStatus(),
    loadToday(),
    loadHostModelProviders(null, { force: true }),
    loadHostSshForwards(null),
    loadPendingPluginProjectAdds(null),
  ])
  scheduleMarketplaceWarmup()
}

/**
 * Loads it all again after it failed. A host that stopped for good refuses every request until it
 * is restarted, and its return reads it all again.
 */
export async function retryHostState(): Promise<void> {
  const state = useConnectionStore.getState().agentHost
  if (state === 'revoked') {
    reloadAppWindow()
    return
  }
  if (state !== 'failed') return loadHostState()
  try {
    await window.kettu.agents.restart()
  } catch (error) {
    useProjectsStore.setState({ error: errorMessage(error) })
  }
}

let launched = false
let recoveredFromPageCrash = false
// The sessions of the panes a launch kept for hosts not listed yet.
const waitingSessions = new Set<string>()

/** Whether launch shows what the last run did, as the user's settings allow. */
function restoresLastSession(): boolean {
  return !recoveredFromPageCrash && useSettingsStore.getState().settings.general.restoreLastSession
}

/** Whether what launch opens is drawn from a Bot: one of its chats, or New session with it. */
function launchShowsBot(): boolean {
  const { byId } = useSessionsStore.getState()
  const isChat = (sessionId: string | null) => {
    const summary = sessionId ? byId[sessionId] : undefined
    return summary !== undefined && botOfChatSession(summary) !== null
  }
  const own = ownSession()
  if (own) return isChat(own.sessionId)
  if (ownTab()) return false
  if (!restoresLastSession()) return false
  const layout = readLayout(savedLayout)
  const panes = layout ? allPanes(layout) : []
  return (
    isChat(lastSessionId) ||
    panes.some(({ view }) =>
      view.kind === 'session' ? isChat(view.sessionId) : Boolean(view.botId),
    )
  )
}

/** Hydrates local saved split/last sessions that are absent from `byId` (e.g. archived sessions). */
async function hydrateSavedLaunchSessions(): Promise<void> {
  if (recoveredFromPageCrash) return
  const own = ownSession()
  if (own) {
    const known = hostOfSessionKey(own.sessionId) !== null || hostOfPath(own.projectPath) !== null
    if (known || useSessionsStore.getState().byId[own.sessionId]) return
    await hydrateSessionSummary(own.sessionId, null, { includeFamily: true })
    return
  }
  if (ownTab()) return
  if (!useSettingsStore.getState().settings.general.restoreLastSession) return
  if (!hostSupportsArchivedLazy(null)) return
  const { byId } = useSessionsStore.getState()
  const missing = new Set<string>()
  const parsed = readLayout(savedLayout)
  if (parsed) {
    for (const pane of allPanes(parsed)) {
      if (
        pane.view.kind === 'session' &&
        hostOfPath(pane.view.projectPath) === null &&
        !byId[pane.view.sessionId]
      ) {
        missing.add(pane.view.sessionId)
      }
    }
  }
  if (lastSessionId && hostOfSessionKey(lastSessionId) === null && !byId[lastSessionId]) {
    missing.add(lastSessionId)
  }
  if (missing.size === 0) return
  await Promise.allSettled(
    [...missing].map((id) => hydrateSessionSummary(id, null, { includeFamily: true })),
  )
}

/**
 * Leaves the launch view for the session shown when the app last closed, as Settings › General
 * allows, else for New session.
 */
function finishLaunch(): void {
  launched = true
  if (ownTab()) return showOwnTab()
  if (hasPendingSessions()) return
  const own = ownSession()
  if (own) return showOwnSession(own)
  const { main } = useViewStore.getState()
  // A viewer opened while launch was restoring would go back to the launch view, which nothing
  // leaves again: what launch shows goes beneath it, and the viewer opens over that.
  const over = main.kind === 'artifact' && main.back.kind === 'launch' ? main : null
  const { byId } = useSessionsStore.getState()
  const target = launchTarget({
    enabled: restoresLastSession(),
    layout: savedLayout,
    lastSessionId,
    main: over ? over.back : main,
    byId,
    // A pane of another host not read since launch waits for it, until its lists say otherwise.
    waiting: ({ projectPath }) => {
      const hostId = hostOfPath(projectPath)
      return (
        multiHost &&
        hostId !== null &&
        !hostListed(hostId) &&
        goneHosts([hostId], useHostsStore.getState().status?.hosts ?? null).length === 0
      )
    },
  })
  withAutomaticNavigation(() => {
    if (target?.kind === 'layout') {
      for (const pane of allPanes(target.layout)) {
        const view = pane.view
        const hostId = view.kind === 'session' ? hostOfPath(view.projectPath) : null
        if (view.kind === 'session' && hostId !== null && !byId[view.sessionId]) {
          learnSessionHosts(hostId, [view.sessionId])
          waitingSessions.add(view.sessionId)
        }
      }
      restoreLayout(target.layout)
    } else if (target?.kind === 'session') {
      resetLayout(target.summary.projectPath, null)
      openSession(target.summary.id, target.summary.projectPath)
    } else if (target) {
      // New session alone, with the target host's default agent, in the selected project.
      const selectedProject = useViewStore.getState().projectPath
      const targetHost = selectedProject !== null ? hostOfPath(selectedProject) : null
      resetLayout(selectedProject, readHostDefaultAgent(targetHost, useAgentsStore.getState()))
    }
    if (over) openArtifact(over.id, over.history ? { history: true } : {})
  })
}

/** Shows the session this window is for, or closes the window when the session is gone. */
function showOwnSession({ sessionId, projectPath }: SessionWindowTarget): void {
  if (useViewStore.getState().main.kind !== 'launch') return
  const { byId, loaded, error } = useSessionsStore.getState()
  const hostId = hostOfSessionKey(sessionId) ?? hostOfPath(projectPath)
  const summary = byId[sessionId]
  if (!summary && hostId === null && loaded && error === null) {
    closeOwnWindow()
    return
  }
  if (!summary && hostId !== null) {
    learnSessionHosts(hostId, [sessionId])
    waitingSessions.add(sessionId)
  }
  withAutomaticNavigation(() => openSession(sessionId, summary?.projectPath ?? projectPath))
}

const frontSessions = new FrontSessionsTracker()
const frontBot = new FrontBotTracker()
const openedSessions = new OpenedSessionsTracker()
let lastShownTask: string | null = null
let lastShownBot: { botId: string | null; chat: string | null } = { botId: null, chat: null }
let pendingBotOpen: { botId: string; seq: number; inFlight: boolean } | null = null
let botOpenSeq = 0
let wasFocused = true
// Keep main-window hidden state so minimized/hidden windows do not report foreground sessions.
let windowHidden = false

/** Syncs main-window hidden/visible state, page visibility pause, and foreground session reporting. */
export function setWindowHidden(hidden: boolean, options?: { blurredOnly?: boolean }): void {
  const surfaceHidden = hidden && options?.blurredOnly !== true
  setHostWindowHidden(surfaceHidden)
  if (windowHidden === hidden) return
  windowHidden = hidden
  showFront(true)
}

/** Unread with no mark of the user's, so being in view makes it read. */
function unreadByItself(summary: SessionSummary | undefined): boolean {
  return summary?.attention === 'unread' && !summary.manualUnread
}

function visibleFrontSessionIds(): string[] {
  if (windowHidden) return []
  const state = useViewStore.getState()
  const activeBotId = shownBotId(state)
  const botsState = useBotsStore.getState()
  const activeBot = activeBotId ? botsState.byId[activeBotId] : undefined
  const botMainSessionId = resolveShownBotChatSession(activeBot, botsState.chatShown)
  const layoutShown = shownLayoutSessions(state)
  return withSides(
    botMainSessionId && !layoutShown.includes(botMainSessionId)
      ? [...layoutShown, botMainSessionId]
      : layoutShown,
  )
}

/** With the side chats currently visible over them, as far as `sessions.show` takes them. */
function withSides(sessionIds: string[]): string[] {
  const sides = shownSides(sessionIds)
  if (sides.length === 0) return sessionIds
  return [...new Set([...sessionIds, ...sides])].slice(0, MAX_PANES)
}

/** The sessions and the task the user opened since the last call, which ends their unread marks. */
function noteOpened(): string[] {
  const state = useViewStore.getState()
  const automatic = isAutomaticNavigation()
  // A hidden window keeps what it showed, so coming back opens nothing.
  if ((windowHidden || isWindowUnfocused()) && !automatic) return []
  const taskId = shownTaskId(state)
  if (taskId !== lastShownTask) {
    lastShownTask = taskId
    if (taskId !== null && !automatic) noteTaskOpened(taskId)
  }
  const botId = shownBotId(state)
  const { byId, chatShown } = useBotsStore.getState()
  const chat = resolveShownBotChatSession(botId ? byId[botId] : undefined, chatShown) ?? null
  // The chat of a Bot that was in view before its chats were read.
  const chatRead = botId !== null && lastShownBot.botId === botId && lastShownBot.chat === null
  lastShownBot = { botId, chat }
  const sessions = !state.settings.open && sessionsShown(state.main)
  const view = focusedPane(state.layout).view
  const opened = openedSessions.note({
    shown: [...new Set([...shownLayoutSessions(state), ...(chat ? [chat] : [])])],
    held: sessions ? layoutSessions(state.layout) : [],
    focused: sessions && view.kind === 'session' ? view.sessionId : null,
    automatic,
  })
  return chatRead ? opened.filter((id) => id !== chat) : opened
}

/**
 * Tells the host which sessions and Bot workbench are shown in front; work that finishes
 * anywhere else leaves its session or Bot unread. Every session of the split stays watched,
 * folded panes included.
 */
export function showFront(again = false): void {
  // The window of a tab shows no session, and leaves what the app shows to the windows that do.
  if (ownTab()) return
  const state = useViewStore.getState()
  const selectedBotId = shownBotId(state)
  const activeBotId = windowHidden ? null : selectedBotId
  const botsState = useBotsStore.getState()
  const activeBot = activeBotId ? botsState.byId[activeBotId] : undefined
  // The Bot's page shows one of its chats, matching BotWorkbench's open-chat fallback.
  const botMainSessionId = resolveShownBotChatSession(activeBot, botsState.chatShown)
  const botHome =
    activeBotId === null ? null : (botsState.homes?.[activeBotId] ?? botHost(activeBotId))
  if (
    activeBotId !== null &&
    botMainSessionId !== null &&
    botHome !== null &&
    sessionHost(botMainSessionId) === null
  ) {
    learnSessionHosts(botHome, [botMainSessionId])
  }
  const layoutShown = shownLayoutSessions(state)
  const sessionIds = windowHidden
    ? []
    : withSides(
        botMainSessionId && !layoutShown.includes(botMainSessionId)
          ? [...layoutShown, botMainSessionId]
          : layoutShown,
      )
  const layoutIds = state.main.kind === 'launch' ? [] : layoutSessions(state.layout)
  keepWatched([
    ...layoutIds,
    ...(botMainSessionId && !layoutIds.includes(botMainSessionId) ? [botMainSessionId] : []),
    ...shownSides(layoutIds),
  ])
  const focused = !windowHidden && !isWindowUnfocused()
  const flip = wasFocused !== (wasFocused = focused)
  const key =
    sessionIds.length === 0 && focused
      ? ''
      : `${focused ? '1' : '0'}\n${sessionIds.map((id) => `${sessionHost(id) ?? ''}\0${id}`).join('\n')}`
  const automatic = isAutomaticNavigation()
  if (
    pendingBotOpen &&
    (selectedBotId !== pendingBotOpen.botId || (automatic && selectedBotId !== lastShownBot.botId))
  ) {
    pendingBotOpen = null
  }
  if (focused && !automatic && activeBotId !== null && lastShownBot.botId !== activeBotId) {
    pendingBotOpen = { botId: activeBotId, seq: ++botOpenSeq, inFlight: false }
  } else if (!focused && pendingBotOpen) {
    pendingBotOpen = { botId: pendingBotOpen.botId, seq: ++botOpenSeq, inFlight: false }
  }
  const botOpen = focused && activeBotId !== null && pendingBotOpen?.botId === activeBotId
  const replayBotOpen = botOpen && !pendingBotOpen!.inFlight
  const opened = noteOpened()
  if (opened.length > 0) {
    clearOpenedMarks(opened)
    remindedSessionsOpened(opened)
  }
  const sessionsState = useSessionsStore.getState()
  const mayClear = (id?: string, h = id ? sessionHost(id) : botHome): boolean =>
    focused && (!(isWeb || h) || flip || (id ? opened.includes(id) : botOpen))
  const unreadShownSessions = windowHidden
    ? []
    : sessionIds.filter((id) => mayClear(id) && unreadByItself(sessionsState.byId[id]))
  const shownChatUnread =
    activeBotId !== null &&
    botMainSessionId !== null &&
    unreadByItself(sessionsState.byId[botMainSessionId])
  let sentSessionsPromise: Promise<unknown> | null = null
  const sentSessions = frontSessions.sync({
    sessionIds,
    key,
    unreadSessionIds: unreadShownSessions,
    openedSessionIds: opened,
    force: again || flip,
    send: (ids) => {
      sentSessionsPromise = host('sessions.show', { sessionIds: ids, focused, opened })
      return sentSessionsPromise
    },
    onClearUnread: (ids) => {
      const store = useSessionsStore.getState()
      for (const id of ids) {
        const currentSummary = store.byId[id]
        if (currentSummary && unreadByItself(currentSummary)) {
          store.upsert({ ...currentSummary, attention: 'none' })
        }
      }
    },
  })
  const botUnreadWhileShown = activeBotId !== null && activeBot?.unread === true
  frontBot.sync({
    hostId: botHome,
    botId: activeBotId,
    chatSessionId: botMainSessionId,
    unread: mayClear() && (botUnreadWhileShown || shownChatUnread),
    force: again || replayBotOpen || (focused && flip && !botMainSessionId && activeBotId !== null),
    // `sessions.show` tells which chat was opened.
    send: (targetHost, params) => {
      const hostSessionIds =
        params.botId !== null
          ? sessionIds.filter((id) => resolveSessionHost(id) === targetHost)
          : []
      const hasUnprobedBare =
        targetHost === null && sessionIds.some((id) => resolveSessionHost(id) === undefined)
      const needFocusSync =
        params.botId !== null &&
        (targetHost === null
          ? !sentSessions && !hasUnprobedBare
          : hostSessionIds.length === 0 || !sentSessions)
      const focusPromise = needFocusSync
        ? hostAt(targetHost, 'sessions.show', {
            sessionIds: hostSessionIds,
            ...(hostSessionIds.length > 0 ? { reminders: true, opened: [] } : {}),
            focused,
          })
        : null
      const openSeq =
        params.botId !== null && botOpen && pendingBotOpen?.botId === params.botId
          ? ++botOpenSeq
          : null
      if (openSeq !== null && params.botId !== null) {
        pendingBotOpen = { botId: params.botId, seq: openSeq, inFlight: true }
      }
      const botPromise = hostAt(
        targetHost,
        'bots.show',
        params.botId !== null ? { ...params, opened: botOpen } : params,
      )
      const combined = focusPromise ? Promise.all([focusPromise, botPromise]) : botPromise
      if (openSeq !== null) {
        const settleGate = sentSessionsPromise
          ? Promise.all([sentSessionsPromise, combined])
          : combined
        void settleGate.then(
          () => {
            if (pendingBotOpen?.seq === openSeq) pendingBotOpen = null
          },
          () => {
            if (pendingBotOpen?.seq === openSeq) pendingBotOpen.inFlight = false
          },
        )
      }
      return combined
    },
    onClearUnread: () => {
      if (!mayClear()) return
      if (activeBotId !== null) {
        botsState.clearUnreadLocal(activeBotId)
      }
      if (activeBotId !== null && botMainSessionId !== null) {
        const currentSummary = useSessionsStore.getState().byId[botMainSessionId]
        if (currentSummary && unreadByItself(currentSummary)) {
          useSessionsStore.getState().upsert({ ...currentSummary, attention: 'none' })
        }
      }
    },
  })
}

function remoteHostNamesKey(hosts: readonly HostStatus[] | null): string {
  if (!hosts || hosts.length === 0) return ''
  return hosts
    .filter((host) => !host.removed)
    .map((host) => `${host.id}\0${hostDisplayName(host)}`)
    .sort()
    .join('\n')
}

let wasDisconnected = false

/**
 * Starts loading what the shell shows; resolves once the settings and the themes are in, or
 * failed to load.
 */
export function bootstrap(): Promise<unknown> {
  const session = ownSession()
  const tab = ownTab()
  const own = !isMainWindow()
  if (session) holdOwnSession(session.sessionId)
  if (tab) holdOwnTab(tab)
  if (own) document.documentElement.dataset.ownWindow = ''
  recoveredFromPageCrash = consumePageRecoveryHash(window.location, window.history)
  if (recoveredFromPageCrash) clearLayoutForPageRecovery()
  document.documentElement.dataset.platform = platform
  launchBegins()
  if (!isWeb) {
    followCauses()
    // This computer's host put off what nobody waits for until then.
    afterLaunch(() => void host('launch.shown', undefined).catch(() => {}))
  }
  syncScrollbarStyles()
  installScrollbars()
  installFocusVisibleAncestors()
  document.documentElement.dataset.client = window.kettu.client
  registerRoutineNameReader((id) => useRoutinesStore.getState().byId[id]?.name)
  registerOpenFailed(openFailed)
  registerOpenSessionIdsReader(() => {
    const state = useViewStore.getState()
    if (state.main.kind === 'launch') return new Set<string>()
    const ids = new Set<string>(layoutSessions(state.layout))
    if (state.main.kind === 'session') ids.add(state.main.sessionId)
    for (const side of shownSides([...ids])) ids.add(side)
    return ids
  })
  registerOpenSessionHydrator((sessionId, projectPath) => {
    const embeddedHost = hostOfSessionKey(sessionId)
    const targetHost = embeddedHost !== null ? embeddedHost : explicitHostOfProjectPath(projectPath)
    if (targetHost && embeddedHost === null) learnSessionHosts(targetHost, [sessionId])
    if (targetHost && !isAutomaticNavigation()) wakeOnDemandHost(targetHost)
    if (!useSessionsStore.getState().byId[sessionId]) {
      void hydrateSessionSummary(sessionId, targetHost, { includeFamily: true, force: true })
    }
  })
  registerOpenAgainListener((view) => {
    if (isAutomaticNavigation()) return
    if ('taskId' in view) return noteTaskOpened(view.taskId)
    const summary = useSessionsStore.getState().byId[view.sessionId]
    if (summary?.manualUnread && summary.attention === 'unread') {
      void markSessionUnread(view.sessionId, false).catch(() => {})
    }
  })
  const agents = window.kettu.agents
  agents.onEvent((event) => onHostEvent(event))
  followProjectMoves()
  resumeFolderChange()
  window.kettu.sshVault?.onChanged((snapshot) => receiveSshVault(null, snapshot))
  agents.onSilent((silentSince) => useConnectionStore.setState({ silentSince }))
  agents.onConnection((state) => {
    useConnectionStore.setState({ agentHost: state })
    if (state === 'failed') void explainStoppedHost()
    // The host keeps the session through the drop: nothing is read again.
    if (state === 'resuming') return
    if (state !== 'connected') {
      wasDisconnected = true
      stopLists(null)
      remindersHostLost()
      clearHostSessionBrowserTabs(null)
      clearHostPluginProjectAdds(null)
      pluginInstallHostClosed(null)
      return
    }
    if (!wasDisconnected) {
      showFront()
      return
    }
    wasDisconnected = false
    hostBrowserTabsOpened(null)
    // A host that stopped before it recorded the removal runs it now; one that did does nothing.
    void removeEmptySessions()
    draftReportHostOpened(null)
    void loadHostState()
    void showUnreadableNotices(null)
    artifactsChanged()
    refreshHostPlugins(null, { loadSurfaces: true })
    marketPluginsChanged()
    suggestionsHostOpened(null)
    inboxHostOpened(null)
    hostRestarted(null)
    botPreparedHostRestarted(null)
    rewatchAll((sessionId) => sessionHost(sessionId) === null)
    showFront(true)
    rewatchGit(null)
    rewatchFiles(null)
  })
  useViewStore.subscribe(() => showFront())
  useSidesStore.subscribe((state, prev) => {
    if (state.bySession !== prev.bySession) showFront()
  })
  useSessionsStore.subscribe((state, prev) => {
    if (windowHidden) return
    const visibleIds = visibleFrontSessionIds()
    if (visibleIds.some((id) => unreadByItself(state.byId[id]) && !unreadByItself(prev.byId[id]))) {
      showFront()
    }
  })
  useBotsStore.subscribe((state, prev) => {
    const activeBotId = windowHidden ? null : shownBotId(useViewStore.getState())
    if (!activeBotId) return
    const nextBot = state.byId[activeBotId]
    const prevBot = prev.byId[activeBotId]
    if (
      nextBot?.mainSessionId !== prevBot?.mainSessionId ||
      nextBot?.defaultChatId !== prevBot?.defaultChatId ||
      nextBot?.chats !== prevBot?.chats ||
      state.chatShown?.[activeBotId] !== prev.chatShown?.[activeBotId] ||
      state.homes?.[activeBotId] !== prev.homes?.[activeBotId] ||
      (nextBot?.unread === true && prevBot?.unread !== true)
    ) {
      showFront()
    }
  })
  onHiddenArtifacts((hidden) => {
    closeHiddenArtifacts(hidden)
    clearArtifactViewerState(hidden)
  })
  let seenAccountId: string | null | undefined = undefined
  let seenAccountState: string | null = null
  useAccountStore.subscribe((state) => {
    if (state.status === null) return
    const prevState = seenAccountState
    seenAccountState = state.status.state
    if (!own && prevState === 'signing-in' && state.status.state === 'signed-in') {
      const hidden = useSettingsStore.getState().settings.privacy.hideAccount
      const displayName = hidden ? '•'.repeat(8) : identityOf(state.status).name
      if (displayName) {
        toast(i18n.t('sidebar:account.signedInToast', { name: displayName }), undefined, {
          tone: 'success',
        })
      }
    }
    const next = state.status.state === 'signed-in' ? state.status.account.id : null
    if (seenAccountId === undefined) {
      seenAccountId = next
      return
    }
    if (next === seenAccountId) return
    seenAccountId = next
    clearArtifactChangesCache()
    clearArtifactThumbnailsCache()
    clearPlaceOutlineCache()
    clearWaitingRepliesCache()
    clearArtifactVersionReadsCache()
    clearSessionOutputsCache()
    artifactsAccountChanged()
  })
  watchUnsavedCanvases()
  watchDrafts()
  watchViewerEdits()
  watchMissingProjects()
  followFirstProject()
  followShownSession()
  followUsageHosts()
  // A project list that fills after launch, as after a failed first read, leaves the launch view.
  useProjectsStore.subscribe((state, previous) => {
    if (launched && state.projects !== previous.projects) finishLaunch()
  })

  const settingsReady = initSettings()
  const themesReady = initThemes()
  followUninstalledPluginThemes()
  void initRemote()
  // A host without them, as the daemon, is never asked.
  whenHostHas('sharing', () => void initSharing())
  whenHostHas('updates', () => {
    initUpdates().catch((error: unknown) => console.error('Could not read the updates', error))
  })
  // What the desktop app's main does for its windows; the web client has none of it.
  if (!isWeb) {
    window.kettu.app.onFullScreen?.(setWindowFullScreen)
    initScreenWindows()
    initDebug().catch((error: unknown) => console.error('Could not read debug mode', error))
    if (!own) {
      initFleetUpdates()
      initBrowserExtensionUpdates()
    }
  }
  // The computers shown beside the window's own.
  if (multiHost) {
    // The sidebar narrowed to the page's own computer shows all of them once that is another one.
    if (isWeb && takeHomeMoved() && useViewStore.getState().hostFilter === THIS_COMPUTER) {
      useViewStore.setState({ hostFilter: null })
    }
    initHosts()
    const knowsRemoteHost = (id: string) =>
      otherHosts(useHostsStore.getState()).some((h) => h.id === id)
    followRemoteHosts(knowsRemoteHost)
    followPairedRemoteHosts(() => otherHosts(useHostsStore.getState()).length > 0)
    followBotHosts(knowsRemoteHost)
    void loadHosts()
    initHostSessions({
      event: (hostId, event) => onHostEvent(event, hostId),
      opened: (hostId) => {
        draftReportHostOpened(hostId)
        void showUnreadableNotices(hostId)
        hostBrowserTabsOpened(hostId)
        artifactsHostOpened(hostId)
        routinesHostOpened(hostId)
        botsHostOpened(hostId)
        tasksHostOpened(hostId)
        suggestionsHostOpened(hostId)
        inboxHostOpened(hostId)
        agentInboxHostOpened(hostId)
        void loadReminders(hostId)
        hostScopeOpened(hostId)
        void agentProvidersHostOpened(hostId)
        fleetHostOpened(hostId)
        hostRequestsOpened(hostId)
        hostRestarted(hostId)
        botPreparedHostRestarted(hostId)
        hostLoadOpened(hostId)
        refreshHostPlugins(hostId, { loadSurfaces: true })
        void loadPendingPluginProjectAdds(hostId)
        rewatchAll((sessionId) => sessionHost(sessionId) === hostId)
        showFront(true)
        rewatchGit(hostId)
        void loadGitTools(hostId)
        void loadAutoFixSnapshot(hostId)
        void loadHostSshForwards(hostId)
        rewatchFiles(hostId)
        if (waitingSessions.size > 0) closeUnlistedPanes(waitingSessions)
      },
      closed: (hostId) => {
        draftReportHostClosed(hostId)
        clearHostSessionBrowserTabs(hostId)
        clearHostPluginProjectAdds(hostId)
        pluginInstallHostClosed(hostId)
        hostRequestsClosed(hostId)
        artifactsHostClosed(hostId)
        routinesHostClosed(hostId)
        botsHostClosed(hostId)
        tasksHostClosed(hostId)
        agentInboxHostClosed(hostId)
        remindersHostClosed(hostId)
        hostLoadClosed(hostId)
        fleetHostClosed(hostId)
        gitHostClosed(hostId)
        receiveSshForwards(hostId, [])
        sshSignInHostClosed(hostId)
        autoFixHostClosed(hostId)
      },
      resync: (hostId) => {
        fleetHostOpened(hostId)
        rewatchAll((sessionId) => sessionHost(sessionId) === hostId)
        showFront(true)
        rewatchGit(hostId)
        rewatchFiles(hostId)
      },
    })
    useHostsStore.subscribe((state, previous) => {
      if (waitingSessions.size > 0 && state.status !== previous.status) {
        closeUnlistedPanes(waitingSessions)
      }
      if (state.status !== null) {
        const selfNameChanged =
          previous.status === null || state.status.self.name !== previous.status.self.name
        const remoteNamesChanged =
          previous.status !== null &&
          remoteHostNamesKey(state.status.hosts) !== remoteHostNamesKey(previous.status.hosts)
        const initialHostsLoaded = previous.status === null && (state.status.hosts?.length ?? 0) > 0
        if (selfNameChanged || remoteNamesChanged || initialHostsLoaded) {
          const bots = useBotsStore.getState()
          if (bots.targets.length > 0) {
            const home = bots.targetsHome
            const names = new Map<string | null, string>()
            for (const target of bots.targets) {
              const resolved = resolveHostLabel(target.hostId, target.name, {
                homeHostId: home,
                state,
              })
              if (resolved) names.set(target.hostId, resolved)
            }
            bots.syncTargetNames(home, names)
            if (remoteNamesChanged && home === null) void bots.refreshTargets(null)
          }
        }
      }
    })
  }
  if (!isWeb) {
    if (tab) initTabBrowser(tab)
    else initBrowser()
    initDevices()
    void initAccount()
    void initRemoteDataServices()
    void initConfigSync()
    followWindowTitle()
    reportWindowContent()
    reportPageLoad()
  }
  void import('@renderer/lib/perf-monitor')
    .then(({ startRendererPerfMonitor }) => startRendererPerfMonitor())
    .catch((error: unknown) => console.warn('Could not start perf monitor', error))
  if (isHosted) void initAccount()
  initTerminals()
  // The terminal command exiting is the only signal a sign-in finished. Read the account again,
  // including when the last attempt had marked it required.
  onAppEvent((event) => {
    if (event.kind !== 'sign-in-finished') return
    void hostAt(event.hostId, 'agents.refreshAccount', {
      agentId: event.agentId as AgentId,
      force: true,
      afterSignIn: true,
    })
      .catch((error: unknown) =>
        console.warn(`Could not read the account after sign-in: ${errorMessage(error)}`),
      )
      .finally(() =>
        emitAppEvent({
          kind: 'sign-in-checked',
          agentId: event.agentId,
          hostId: event.hostId,
        }),
      )
  })
  // Before any composer shows, so each finds its draft's attachments.
  void restoreDraftAttachments()
  if (!own) void takeReturnedMessages()
  // Asked first, so the host reads the threads before the ones the launch opens.
  if (!own) void removeEmptySessions()
  draftReportHostOpened(null)
  refreshLocalArtifacts()
  const lists = loadLists()
  const beside = loadBesideLists()
  const listsShow = followLaunchLists({
    first: lists,
    beside: beside.all,
    inbox: loadInboxAtLaunch(),
  })
  const ownWindows = Promise.all([followSessionWindows(), followTabWindows()])
  void loadAgents()
  void loadGitTools()
  void loadAutoFixSnapshot(null)
  void loadGitHubStar()
  void loadPendingPluginProjectAdds(null)
  // Leaving the launch view waits for the projects and sessions, only for a moment for the lists
  // beside them, and not for the agents or git tools, whose detection and `gh auth status` can take
  // seconds.
  void Promise.allSettled([settingsReady, lists, ownWindows]).then(() =>
    hydrateSavedLaunchSessions()
      .finally(() => (launchShowsBot() ? beside.bots : listsShow))
      .finally(() => {
        launchChose(useViewStore.getState().main.kind === 'launch')
        finishLaunch()
        if (own) {
          loadRestWhenIdle()
          return
        }
        leaveSessionsElsewhere()
        void showUnreadableNotices(null)
        void watchUnreadFiles()
        scheduleMarketplaceWarmup()
        loadRestWhenIdle()
      }),
  )

  // 同步页面遮挡/隐藏态到 DOM 属性及主进程，驱动按窗口独立的流式补丁节流。
  followRunningBeat()
  followPageVisibility((hidden) => {
    window.kettu.app?.setPageVisibility?.(hidden)
  })
  const onDesktopWindowFocus = !isWeb ? window.kettu.app?.onWindowFocus : undefined
  subscribeWindowBlurred(() => {
    showFront()
  })
  followWindowFocus(
    onDesktopWindowFocus
      ? (listener) =>
          onDesktopWindowFocus.call(window.kettu.app, (focused) => {
            listener(focused)
            if (focused) void recheckMissingProjects()
          })
      : undefined,
  )
  window.addEventListener('online', () => {
    refreshOpenCodeLimits({ force: true, onlyWhenNeedsRecovery: true, includeRemote: true })
  })
  window.addEventListener('focus', () => {
    showFront()
    refreshShownProject()
    refreshWatchedFiles()
    void recheckMissingProjects()
    refreshOpenCodeLimits({ force: false, onlyWhenNeedsRecovery: false, includeRemote: false })
  })
  // 窗口短时隐藏时延迟 15s 再向宿主发送空引用列表，避免快速切窗造成 <1 items>/<0 items> 震荡。
  let hideReferencesTimer: ReturnType<typeof setTimeout> | null = null
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (hideReferencesTimer === null) {
        hideReferencesTimer = setTimeout(() => {
          hideReferencesTimer = null
          if (document.visibilityState === 'hidden') syncReferences(true)
        }, 15_000)
      }
      return
    }
    if (hideReferencesTimer !== null) {
      clearTimeout(hideReferencesTimer)
      hideReferencesTimer = null
    }
    syncReferences(true)
  })
  return Promise.allSettled([settingsReady, themesReady])
}
