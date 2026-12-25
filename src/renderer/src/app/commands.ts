import { snoozeFromNotification } from '@renderer/features/reminders/notices'
import { completeReminder } from '@renderer/stores/reminders'
import { useEffect } from 'react'
import {
  createDeepLinkNavigationCoordinator,
  type DeepLinkFailureReason,
} from '@shared/deep-link-navigation'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { runGitMenuAction } from '@renderer/features/git/git-menu'
import { askRemoveDevice } from '@renderer/features/settings/device-remove'
import { openMarketplaceLink } from '@renderer/features/marketplace/open-link'
import { openOverviewDecision } from '@renderer/features/overview/use-overview'
import { toggleActiveSidePanel } from '@renderer/features/shell/open-surfaces'
import { openUpdatesFromCommand } from '@renderer/features/updates/open-updates'
import { recordAction, watchNavigation } from '@renderer/lib/action-log'
import { sessionHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { multiHost } from '@renderer/lib/platform'
import {
  hostSupportsArchivedLazy,
  hydrateSessionSummaryResult,
} from '@renderer/stores/archived-sessions'
import { useConnectionStore } from '@renderer/stores/connection'
import { openPlacedLine } from '@renderer/features/slots/placed-line'
import { confirmDebugRestart } from '@renderer/stores/debug'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { queuePendingProviderImport } from '@renderer/stores/providers'
import { showQuitHint } from '@renderer/stores/quit-hint'
import { openReport } from '@renderer/stores/report'
import { takeScreenBack } from '@renderer/stores/screen-windows'
import { revealMessage } from '@renderer/stores/reveal'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { checkForUpdates } from '@renderer/stores/updates'
import { showZoomHint } from '@renderer/stores/zoom-hint'
import {
  openArtifacts,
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
import { closeCurrent } from './close'
import { navigateHistory, toggleHistory } from './history'
import { hostListed, hostListsFailed, subscribeHostLists } from './host-sessions'
import { isAutomaticNavigation } from './navigation-context'
import { layerOpen, popupOpen } from './shortcuts'

function deepLinkFailureToastKey(reason: DeepLinkFailureReason) {
  switch (reason) {
    case 'session_not_found':
      return 'common:deepLink.sessionNotFound' as const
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
        const tasks = useTasksStore.getState()
        const hosts = useHostsStore.getState()
        const connection = useConnectionStore.getState().agentHost
        return {
          sessionsById: sessions.byId,
          sessionsLoaded: sessions.loaded,
          sessionsError: sessions.error,
          projects: projects.projects,
          projectsLoaded: projects.loaded,
          projectsError: projects.error,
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
          isRemoteHostTasksSettled: (hostId) => Boolean(tasks.remoteSettled[hostId]),
          isRemoteHostTasksFailed: (hostId) => hostId in tasks.remoteErrors,
          canHydrateSession: hostSupportsArchivedLazy,
        }
      },
      projectPathHelpers: { hostOfPath, rawPath: hostPath },
      sessionHostOf: (item) => sessionHost(item.id) ?? hostOfPath(item.projectPath),
      knownSessionHost: sessionHost,
      hydrateSession: async (sessionId, hostId) => {
        const result = await hydrateSessionSummaryResult(sessionId, hostId, {
          includeFamily: true,
        })
        if (result.status === 'found') return { status: 'found', summary: result.summary }
        if (result.status === 'not_found') return { status: 'not_found' }
        return { status: 'error' }
      },
      onPendingChange(pending) {
        if (pending) attachWatchers()
        else detachWatchers()
      },
      onResolve(resolution) {
        switch (resolution.kind) {
          case 'open-session': {
            const { summary, entryId } = resolution
            if (summary.origin === 'bot_main' && !summary.archivedAt && summary.bot?.botId) {
              openBotChat(summary.bot.botId, summary.id, entryId)
              return
            }
            openSession(summary.id, summary.projectPath)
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
          coordinator.submit(command)
          if (command.reminderId) {
            const { sessionId, reminderId: id } = command
            void completeReminder({ sessionId, id }, 'opened').catch(() => {})
          }
          break
        case 'snooze-reminder':
          coordinator.cancel()
          snoozeFromNotification(command.sessionId, command.title)
          break
        case 'open-project-target':
          coordinator.submit(command)
          break
        case 'open-overview-request':
          coordinator.cancel()
          openOverviewDecision(command.sessionId, command.entryId, Boolean(command.enlarge))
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
        case 'show-screen':
          coordinator.cancel()
          takeScreenBack(command.handover)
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
          setWindowHidden(true)
          break
        case 'window-shown':
          setWindowHidden(false)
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
                  origin: 'recording',
                  range: { kind: 'span', ...command.span },
                  extras: ['verbose'],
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
