import { snoozeFromNotification } from '@renderer/features/reminders/notices'
import { completeReminder } from '@renderer/stores/reminders'
import { useEffect } from 'react'
import type { ArtifactSummary } from '@shared/artifacts'
import {
  createDeepLinkNavigationCoordinator,
  type DeepLinkFailureReason,
} from '@shared/deep-link-navigation'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { landingPlace } from '@renderer/features/artifacts/change-walk'
import { readPlaceOutline } from '@renderer/features/artifacts/place-outline'
import { hasUsableBotSession } from '@renderer/features/bots/bot-tasks'
import { openBotChat, openSessionHome } from '@renderer/features/bots/open-bot-chat'
import { runGitMenuAction } from '@renderer/features/git/git-menu'
import { askRemoveDevice } from '@renderer/features/settings/device-remove'
import { archiveNow } from '@renderer/features/sidebar/archive-with-undo'
import { openMarketplaceLink } from '@renderer/features/marketplace/open-link'
import { openInboxItem, openInboxRequest } from '@renderer/features/inbox/inbox-store'
import { pickSide } from '@renderer/features/side-window/side-actions'
import { toggleActiveSidePanel } from '@renderer/features/shell/open-surfaces'
import { openUpdatesFromCommand } from '@renderer/features/updates/open-updates'
import { recordAction, watchNavigation } from '@renderer/lib/action-log'
import { rawSessionId, sessionKey } from '@shared/session-keys'
import { botHost, sessionHost } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { multiHost } from '@renderer/lib/platform'
import {
  hostSupportsArchivedLazy,
  hydrateSessionSummaryResult,
} from '@renderer/stores/archived-sessions'
import { landArtifact } from '@renderer/stores/artifact-walk'
import { refreshAllArtifacts, useArtifactsStore } from '@renderer/stores/artifacts'
import { openBotTask } from '@renderer/stores/bot-panel'
import { useBotsStore } from '@renderer/stores/bots'
import { useConnectionStore } from '@renderer/stores/connection'
import { openPlacedLine } from '@renderer/features/slots/placed-line'
import { confirmDebugRestart } from '@renderer/stores/debug'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { queuePendingProviderImport } from '@renderer/stores/providers'
import { showQuitHint } from '@renderer/stores/quit-hint'
import { openReport } from '@renderer/stores/report'
import { revealMessage } from '@renderer/stores/reveal'
import { queueScreenHandover } from '@renderer/stores/screen-windows-init'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { checkForUpdates } from '@renderer/stores/updates'
import { showZoomHint } from '@renderer/stores/zoom-hint'
import {
  MAIN_ARTIFACT_PANEL,
  openArtifact,
  openArtifactTab,
  openArtifacts,
  openBot,
  openMarketplace,
  openNewSession,
  openProviderSettings,
  openRoutines,
  openSession,
  openSettings,
  openSettingsRow,
  openTask,
  openUsage,
  placeOf,
  toggleSidebar,
  useViewStore,
  type SettingsSection,
} from '@renderer/stores/view'
import { newSession, newSessionNoProject, openProjectDialog } from './actions'
import { takeAreaCaptures } from './area-capture'
import { setWindowHidden } from './bootstrap'
import { disableTerminalWebgl } from '@renderer/features/terminal/xterm-registry'
import { closeCurrent } from './close'
import { showViewHere } from './session-window'
import { composeTab, openPanelHere, showTabHere } from './tab-window'
import { navigateHistory, toggleHistory } from './history'
import { hostListed, hostListsFailed, subscribeHostLists } from './host-sessions'
import { isAutomaticNavigation } from './navigation-context'
import { layerOpen, popupOpen } from './shortcuts'

function deepLinkFailureToastKey(reason: DeepLinkFailureReason) {
  switch (reason) {
    case 'session_not_found':
      return 'common:deepLink.sessionNotFound' as const
    case 'session_ambiguous':
      return 'common:deepLink.sessionAmbiguous' as const
    case 'artifact_not_found':
      return 'common:deepLink.artifactNotFound' as const
    case 'request_not_found':
      return 'common:deepLink.requestNotFound' as const
    case 'project_not_found':
      return 'common:deepLink.projectNotFound' as const
    case 'project_archived':
      return 'common:deepLink.projectArchived' as const
    case 'project_ambiguous':
      return 'common:deepLink.projectAmbiguous' as const
    case 'host_unavailable':
      return 'common:deepLink.hostUnavailable' as const
    case 'load_failed':
      return 'common:deepLink.loadFailed' as const
    case 'timed_out':
      return 'common:deepLink.timedOut' as const
  }
}

function viewNavigationKey(state: ReturnType<typeof useViewStore.getState>): string {
  const place = placeOf(state)
  const newProject = place.kind === 'new' ? state.projectPath : null
  return JSON.stringify([place, newProject, state.layout.focus])
}

/** Records where the window goes, for the log. */
export function useActionLog(): void {
  useEffect(() => watchNavigation(), [])
}

/** Commands from main: the app menu, deep links and notification clicks. */
export function useAppCommands(): void {
  useEffect(() => {
    let stopWatching: (() => void) | null = null

    const detachWatchers = (): void => {
      if (!stopWatching) return
      const stop = stopWatching
      stopWatching = null
      stop()
    }

    const attachWatchers = (): void => {
      if (stopWatching) return
      let lastNavKey = viewNavigationKey(useViewStore.getState())
      const onHydrationUpdate = (): void => coordinator.notify()
      const unsubscribers = [
        useSessionsStore.subscribe(onHydrationUpdate),
        useProjectsStore.subscribe(onHydrationUpdate),
        useArtifactsStore.subscribe(onHydrationUpdate),
        useBotsStore.subscribe(onHydrationUpdate),
        useHostsStore.subscribe(onHydrationUpdate),
        useTasksStore.subscribe(onHydrationUpdate),
        useConnectionStore.subscribe(onHydrationUpdate),
        subscribeHostLists(onHydrationUpdate),
        useViewStore.subscribe((state) => {
          const nextNavKey = viewNavigationKey(state)
          if (nextNavKey === lastNavKey) return
          lastNavKey = nextNavKey
          if (isAutomaticNavigation()) return
          coordinator.cancel()
        }),
      ]
      stopWatching = () => {
        for (const unsubscribe of unsubscribers) unsubscribe()
      }
    }

    const coordinator = createDeepLinkNavigationCoordinator({
      getSnapshot() {
        const sessions = useSessionsStore.getState()
        const projects = useProjectsStore.getState()
        const artifacts = useArtifactsStore.getState()
        const bots = useBotsStore.getState()
        const tasks = useTasksStore.getState()
        const hosts = useHostsStore.getState()
        const connection = useConnectionStore.getState().agentHost
        const artifactsById: Record<string, ArtifactSummary> = {}
        for (const item of artifacts.list ?? []) artifactsById[item.id] = item
        for (const item of artifacts.deleted ?? []) {
          if (!(item.id in artifactsById)) artifactsById[item.id] = item
        }
        return {
          sessionsById: sessions.byId,
          sessionsLoaded: sessions.loaded,
          sessionsError: sessions.error,
          projects: projects.projects,
          projectsLoaded: projects.loaded,
          projectsError: projects.error,
          artifactsById,
          hiddenArtifactIds: artifacts.hidden,
          artifactsLoaded: artifacts.list !== null && artifacts.deleted !== null,
          artifactsError: artifacts.error,
          requestsById: bots.requestsById,
          botsLoaded: bots.loaded,
          botsError: bots.error,
          taskIds: tasks.summaries,
          tasksLoaded: tasks.loaded,
          tasksError: tasks.error,
          localHostFailed: connection === 'failed' || connection === 'revoked',
          remoteHostsDisabled: !multiHost,
          selfHostId: hosts.status?.self.hostId ?? null,
          remoteHosts: hosts.status?.hosts ?? null,
          remoteHostsKeyFailed: hosts.status?.keyFailed === true,
          isRemoteHostListed: hostListed,
          isRemoteHostListsFailed: hostListsFailed,
          isRemoteHostArtifactsRead: (hostId) => artifacts.hostsRead.includes(hostId),
          isRemoteHostArtifactsFailed: (hostId) => artifacts.hostsFailed.includes(hostId),
          isRemoteHostBotsLoaded: (hostId) => hostId in bots.loadedHosts,
          isRemoteHostBotsFailed: (hostId) => hostId in bots.remoteErrors,
          isRemoteHostTasksSettled: (hostId) => Boolean(tasks.remoteSettled[hostId]),
          isRemoteHostTasksFailed: (hostId) => hostId in tasks.remoteErrors,
          canHydrateSession: hostSupportsArchivedLazy,
        }
      },
      projectPathHelpers: { hostOfPath, rawPath: hostPath },
      sessionHostOf: (item) => sessionHost(item.id) ?? hostOfPath(item.projectPath),
      knownSessionHost: sessionHost,
      requestHostsOf: (request) => [botHost(request.botId), request.targetHostId],
      hydrateSession: async (sessionId, hostId) => {
        const result = await hydrateSessionSummaryResult(sessionId, hostId, {
          includeFamily: true,
          force: true,
        })
        if (result.status === 'found') return { status: 'found', summary: result.summary }
        if (result.status === 'not_found') return { status: 'not_found' }
        return { status: 'error' }
      },
      hydrateArtifact: async (artifactId) => {
        await refreshAllArtifacts()
        const artifacts = useArtifactsStore.getState()
        if (artifacts.hidden.has(artifactId)) return { status: 'not_found' }
        const found =
          artifacts.list?.find((a) => a.id === artifactId) ??
          artifacts.deleted?.find((a) => a.id === artifactId) ??
          null
        if (found) return { status: 'found', artifact: found }
        if (artifacts.error !== null || artifacts.hostsFailed.length > 0) return { status: 'error' }
        return { status: 'not_found' }
      },
      onPendingChange(pending) {
        if (pending) attachWatchers()
        else detachWatchers()
      },
      onResolve(resolution) {
        switch (resolution.kind) {
          case 'open-session': {
            const { summary, entryId, sideSessionId } = resolution
            if (summary.origin === 'bot_main' && !summary.archivedAt && summary.bot?.botId) {
              openBotChat(summary.bot.botId, summary.id, entryId)
              return
            }
            openSession(summary.id, summary.projectPath)
            if (sideSessionId) {
              const hostId = hostOfSession(summary)
              const scopedSide = hostId ? sessionKey(hostId, sideSessionId) : sideSessionId
              const resolvedSide = useSessionsStore.getState().byId[scopedSide]
                ? scopedSide
                : sideSessionId
              pickSide(summary.id, resolvedSide)
            }
            if (entryId) {
              revealMessage({ sessionId: summary.id, entryId, pos: null })
              requestAnimationFrame(() =>
                emitAppEvent({ kind: 'reveal-entry', sessionId: summary.id, entryId }),
              )
            }
            return
          }
          case 'open-project':
            if (resolution.session) {
              openSession(resolution.session.id, resolution.session.projectPath)
            } else {
              openNewSession(
                resolution.project.path,
                null,
                false,
                hostOfPath(resolution.project.path),
              )
            }
            return
          case 'open-artifact': {
            const { artifact, place } = resolution
            openArtifact(artifact.id)
            if (place) {
              if (place.kind === 'slide' && place.slug !== null) {
                void readPlaceOutline(artifact.id, artifact.version, 'slides').then((read) =>
                  landArtifact(MAIN_ARTIFACT_PANEL, artifact.id, 'link', {
                    place: landingPlace(place, read),
                  }),
                )
              } else {
                landArtifact(MAIN_ARTIFACT_PANEL, artifact.id, 'link', { place })
              }
            }
            return
          }
          case 'open-request': {
            const { request, session } = resolution
            if (session) {
              openSessionHome(session)
            } else if (request.sessionId && hasUsableBotSession(request)) {
              openSession(
                request.sessionId,
                onHost(request.targetHostId, hostPath(request.projectPath)),
              )
            } else {
              openBot(request.botId)
              openBotTask(request.botId, 'request', request.id, { highlight: true })
            }
            return
          }
          case 'open-task':
            openTask(resolution.taskId)
            return
          case 'failed':
            if (resolution.notify) {
              toast(i18n.t(deepLinkFailureToastKey(resolution.reason)), undefined, {
                tone: 'warning',
              })
            }
            return
        }
      },
    })

    const commandSessionId = (sessionId: string, hostId?: string): string => {
      if (!hostId || hostId === 'self' || hostId === 'local') return rawSessionId(sessionId)
      const selfId = useHostsStore.getState().status?.self.hostId ?? null
      const effectiveHost = selfId !== null && hostId === selfId ? null : hostId
      const scoped = sessionKey(effectiveHost, sessionId)
      return useSessionsStore.getState().byId[scoped] ? scoped : sessionId
    }

    const stopCommands = window.kettu.app.onCommand((command) => {
      recordAction(`command.${command.kind}`)
      switch (command.kind) {
        case 'open-project':
          void openProjectDialog()
          break
        case 'new-session':
          coordinator.cancel()
          newSession()
          break
        case 'new-session-no-project':
          coordinator.cancel()
          newSessionNoProject()
          break
        case 'open-settings':
          coordinator.cancel()
          if (command.section && command.row) {
            openSettingsRow(command.section as SettingsSection, null, command.row)
          } else {
            openSettings((command.section as SettingsSection | undefined) ?? null)
          }
          if (command.section === 'about') void checkForUpdates()
          break
        case 'remove-device':
          coordinator.cancel()
          askRemoveDevice(null, command.deviceId)
          break
        case 'toggle-sidebar':
          toggleSidebar()
          break
        case 'toggle-side-panel':
          toggleActiveSidePanel()
          break
        case 'git':
          runGitMenuAction(command.action)
          break
        case 'open-session':
          // A folder reveal is only for the session already showing in its own window.
          if (command.pendingFolder && command.entryId) {
            coordinator.cancel()
            const sessionId = commandSessionId(command.sessionId, command.hostId)
            const { main } = useViewStore.getState()
            if (main.kind === 'session' && main.sessionId === sessionId) {
              revealMessage({ sessionId, entryId: command.entryId, pos: null, pendingFolder: true })
            }
            break
          }
          coordinator.submit(command)
          if (command.artifactId) {
            openArtifactTab(commandSessionId(command.sessionId, command.hostId), command.artifactId)
          }
          if (command.reminderId) {
            const { reminderId: id } = command
            const sessionId = commandSessionId(command.sessionId, command.hostId)
            void completeReminder({ sessionId, id }, 'opened').catch(() => {})
          }
          break
        case 'snooze-reminder':
          coordinator.cancel()
          snoozeFromNotification(commandSessionId(command.sessionId, command.hostId), command.title)
          break
        case 'open-project-target':
          coordinator.submit(command)
          break
        case 'open-artifact':
          coordinator.submit(command)
          break
        case 'open-request':
          coordinator.submit(command)
          break
        case 'open-overview-request':
          coordinator.cancel()
          openInboxRequest(
            commandSessionId(command.sessionId, command.hostId),
            command.entryId,
            Boolean(command.enlarge),
          )
          break
        case 'open-inbox-item':
          coordinator.cancel()
          openInboxItem(command.itemId, command.hostId ?? null, command.sessionId)
          break
        case 'open-routines':
          coordinator.cancel()
          openRoutines()
          break
        case 'open-usage':
          coordinator.cancel()
          openUsage()
          break
        case 'open-artifacts':
          coordinator.cancel()
          openArtifacts()
          break
        case 'open-plugin-line':
          coordinator.cancel()
          void openPlacedLine(command.entry, command.item)
          break
        case 'open-marketplace':
          coordinator.cancel()
          openMarketplace()
          break
        case 'open-marketplace-listing':
          coordinator.cancel()
          openMarketplaceLink(command.address)
          break
        case 'open-updates':
          coordinator.cancel()
          openUpdatesFromCommand()
          break
        case 'open-task':
          coordinator.submit(command)
          break
        case 'archive-session':
          archiveNow([commandSessionId(command.sessionId, command.hostId)], command.subSessions)
          break
        case 'show-view':
          coordinator.cancel()
          if (command.view.panel) openPanelHere(command.view.panel)
          else showViewHere(command.view)
          break
        case 'show-tab': {
          const { tab } = command
          if (tab.sessionId === null) coordinator.cancel()
          else coordinator.submit({ kind: 'open-session', sessionId: tab.sessionId })
          showTabHere(tab)
          break
        }
        case 'compose-tab':
          composeTab(command.tab, command.content)
          break
        case 'show-screen':
          coordinator.cancel()
          queueScreenHandover(command.handover)
          break
        // The menu and native swipe/app-command events share these commands; keep Settings openable.
        case 'go-back':
          if (!popupOpen()) {
            coordinator.cancel()
            navigateHistory('back', 'command')
          }
          break
        case 'go-forward':
          if (!popupOpen()) {
            coordinator.cancel()
            navigateHistory('forward', 'command')
          }
          break
        case 'show-history':
          toggleHistory(layerOpen())
          break
        case 'close':
          coordinator.cancel()
          if (!closeCurrent(command.browser)) window.kettu.app.closeWindow()
          break
        case 'quit-hint':
          showQuitHint(command.countdown)
          break
        case 'zoom-hint':
          showZoomHint(command.zoom)
          break
        case 'confirm-debug-restart':
          confirmDebugRestart()
          break
        case 'window-hidden':
          setWindowHidden(true, command.blurredOnly ? { blurredOnly: true } : undefined)
          break
        case 'window-shown':
          setWindowHidden(false)
          break
        case 'gpu-crashed':
          disableTerminalWebgl('gpu-process-crashed')
          break
        case 'import-provider':
          coordinator.cancel()
          queuePendingProviderImport(command.draft)
          openProviderSettings(null)
          break
        case 'import-provider-invalid': {
          const key =
            command.reason === 'invalid_endpoint'
              ? 'settings:providers.add.importLink.errorEndpoint'
              : command.reason === 'missing_target'
                ? 'settings:providers.add.importLink.errorMissingTarget'
                : command.reason === 'too_long'
                  ? 'settings:providers.add.importLink.errorTooLong'
                  : 'settings:providers.add.importLink.errorInvalid'
          toast(i18n.t(key), undefined, { tone: 'warning' })
          break
        }
        case 'area-captured':
          void takeAreaCaptures()
          break
        case 'report-problem':
          void openReport(
            command.span
              ? {
                  origin: command.perf ? 'perf' : 'recording',
                  range: { kind: 'span', ...command.span },
                  extras: command.perf ? [] : ['verbose'],
                }
              : {},
          )
          break
      }
    })

    return () => {
      stopCommands()
      coordinator.dispose()
      detachWatchers()
    }
  }, [])
}
