import { useEffect } from 'react'
import {
  pickProjectNavigationSession,
  resolveExistingSessionTarget,
  resolveRegisteredProjectTarget,
} from '@shared/deep-links'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { askRemoveDevice } from '@renderer/features/settings/device-remove'
import { openOverviewDecision } from '@renderer/features/overview/use-overview'
import { recordAction, watchNavigation } from '@renderer/lib/action-log'
import { sessionHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { confirmDebugRestart } from '@renderer/stores/debug'
import { useProjectsStore } from '@renderer/stores/projects'
import { queuePendingProviderImport } from '@renderer/stores/providers'
import { showQuitHint } from '@renderer/stores/quit-hint'
import { openReport } from '@renderer/stores/report'
import { revealMessage } from '@renderer/stores/reveal'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openUpdatesFromCommand } from '@renderer/features/updates/open-updates'
import { checkForUpdates } from '@renderer/stores/updates'
import { useTasksStore } from '@renderer/stores/tasks'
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
  toggleSidebar,
  type SettingsSection,
} from '@renderer/stores/view'
import { newSession, newSessionNoProject, openProjectDialog } from './actions'
import { setWindowHidden } from './bootstrap'
import { closeCurrent } from './close'
import { navigateHistory, toggleHistory } from './history'
import { layerOpen, popupOpen } from './shortcuts'

/** Records where the window goes, for the log. */
export function useActionLog(): void {
  useEffect(() => watchNavigation(), [])
}

/** Commands from main: the app menu and notification clicks. */
export function useAppCommands(): void {
  useEffect(
    () =>
      window.kettu.app.onCommand((command) => {
        recordAction(`command.${command.kind}`)
        switch (command.kind) {
          case 'open-project':
            void openProjectDialog()
            break
          case 'new-session':
            newSession()
            break
          case 'new-session-no-project':
            newSessionNoProject()
            break
          case 'open-settings':
            if (command.section && command.row) {
              openSettingsRow(command.section as SettingsSection, null, command.row)
            } else {
              openSettings((command.section as SettingsSection | undefined) ?? null)
            }
            if (command.section === 'about') void checkForUpdates()
            break
          case 'remove-device':
            askRemoveDevice(null, command.deviceId)
            break
          case 'toggle-sidebar':
            toggleSidebar()
            break
          case 'open-session': {
            const summary = resolveExistingSessionTarget(
              useSessionsStore.getState().byId,
              {
                sessionId: command.sessionId,
                ...(command.hostId ? { hostId: command.hostId } : {}),
              },
              (item) => sessionHost(item.id) ?? hostOfPath(item.projectPath),
            )
            if (!summary) {
              if (command.fromDeepLink) {
                toast(i18n.t('common:deepLink.sessionNotFound'), undefined, { tone: 'warning' })
              }
              break
            }
            const entryId = command.entryId ?? null
            if (summary.origin === 'bot_main' && !summary.archivedAt && summary.bot?.botId) {
              openBotChat(summary.bot.botId, summary.id, entryId)
              break
            }
            openSession(summary.id, summary.projectPath)
            if (entryId) {
              revealMessage({ sessionId: summary.id, entryId, pos: null })
              requestAnimationFrame(() =>
                emitAppEvent({ kind: 'reveal-entry', sessionId: summary.id, entryId }),
              )
            }
            break
          }
          case 'open-project-target': {
            const resolved = resolveRegisteredProjectTarget(
              useProjectsStore.getState().projects,
              command,
              { hostOfPath, rawPath: hostPath },
            )
            if (!resolved.ok) {
              const key =
                resolved.reason === 'archived'
                  ? 'common:deepLink.projectArchived'
                  : resolved.reason === 'ambiguous'
                    ? 'common:deepLink.projectAmbiguous'
                    : 'common:deepLink.projectNotFound'
              toast(i18n.t(key), undefined, { tone: 'warning' })
              break
            }
            const latest = pickProjectNavigationSession(
              Object.values(useSessionsStore.getState().byId),
              resolved.project,
            )
            if (latest) {
              openSession(latest.id, latest.projectPath)
            } else {
              openNewSession(resolved.project.path, null, false, hostOfPath(resolved.project.path))
            }
            break
          }
          case 'open-overview-request':
            openOverviewDecision(command.sessionId, command.entryId, Boolean(command.enlarge))
            break
          case 'open-routines':
            openRoutines()
            break
          case 'open-usage':
            openUsage()
            break
          case 'open-artifacts':
            openArtifacts()
            break
          case 'open-marketplace':
            openMarketplace()
            break
          case 'open-updates':
            openUpdatesFromCommand()
            break
          case 'open-task':
            if (useTasksStore.getState().summaries[command.taskId]) openTask(command.taskId)
            break
          // The menu and native swipe/app-command events share these commands; keep Settings openable.
          case 'go-back':
            if (!popupOpen()) navigateHistory('back', 'command')
            break
          case 'go-forward':
            if (!popupOpen()) navigateHistory('forward', 'command')
            break
          case 'show-history':
            toggleHistory(layerOpen())
            break
          case 'close':
            if (!closeCurrent(command.browser)) window.kettu.app.closeWindow()
            break
          case 'quit-hint':
            showQuitHint(command.countdown)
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
      }),
    [],
  )
}
