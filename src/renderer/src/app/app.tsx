import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { lazyPart, lazySoon, loadSoonParts } from '@renderer/components/lazy-part'
import { useInspectingStore } from '@renderer/features/theme-components/inspecting'
import { PartBoundary } from '@renderer/components/part-boundary'
import { MenuLook } from '@renderer/components/ui/menu-look'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import {
  ACTIVITY_BAR_COLUMN_WIDTH,
  ACTIVITY_SIDEBAR_WIDTH_DEFAULT,
  ACTIVITY_SIDEBAR_WIDTH_MAX,
  ACTIVITY_SIDEBAR_WIDTH_MIN,
  clampActivitySidebarWidth,
  resolveEffectiveSidebarStyle,
  type SidebarStyle,
} from '@shared/sidebar-style'
import { AppShell, type ShellNavItem } from '@renderer/components/affect/app-shell'
import { Toaster, useToastArea } from '@renderer/components/ui/toast'
import { ThemeRecoveryBanner } from '@renderer/components/theme-recovery-banner'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { useBoardStore } from '@renderer/stores/board'
import { useFileDragStore } from '@renderer/features/files/file-drag'
import { LinkConfirmHost } from '@renderer/features/session/link-confirm'
import { loadMarkdown } from '@renderer/features/session/markdown/preload'
import { ThemeReplaceHost } from '@renderer/features/settings/theme-replace-dialog'
import { useViewerStore } from '@renderer/stores/viewer'
import { useTimeAsk } from '@renderer/features/reminders/model'
import { useCoverGuard } from '@renderer/lib/covered'
import { DebugRestartDialog } from '@renderer/features/shell/debug-mode'
import { HostBanner } from '@renderer/features/shell/host-banner'
import { HostNoticeCorner } from '@renderer/features/shell/host-notice-corner'
import { useHostNoticeShift } from '@renderer/features/shell/host-notice'
import { LaunchCover } from '@renderer/features/shell/launch-cover'
import { useLaunchCoverShown, useLaunching } from '@renderer/features/shell/use-launch-cover'
import { SplitDragProvider } from '@renderer/features/split/session-drag'
import { MainArea } from '@renderer/features/shell/main-area'
import {
  CornerControls,
  CornerDragHole,
  DrawerDragHole,
  PeekDragHole,
} from '@renderer/features/shell/top-bar'
import { NARROW_WINDOW_MAX_WIDTH, usePhoneWindow } from '@renderer/features/shell/narrow'
import { readPartsAhead } from '@renderer/features/shell/read-ahead'
import { rideTitleRow } from '@renderer/features/shell/title-row-ride'
import { SIDEBAR_WIDTH_STORAGE_KEY, useToolbarStore } from '@renderer/features/shell/toolbar-model'
import { useToolbarLayout } from '@renderer/features/shell/use-toolbar-layout'
import { useSidebarPeek } from '@renderer/features/shell/sidebar-peek'
import { useMobileHistory } from '@renderer/features/shell/use-mobile-history'
import { useMobilePanelSwipe } from '@renderer/features/shell/use-mobile-swipe'
import { useCommandQuestion } from '@renderer/features/updates/command-confirm-model'
import { useInstallWindow } from '@renderer/features/settings/harness-install'
import { useAccountShell } from '@renderer/features/account/account-row'
import { HostScopeBar } from '@renderer/features/account/host-scope-bar'
import { HostSwitcher } from '@renderer/features/account/host-switcher'
import { CompletedSelectionBar } from '@renderer/features/sidebar/completed-pick'
import { ActivitySidebarBody } from '@renderer/features/sidebar/activity-sidebar'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import { RequestBar } from '@renderer/features/inbox/request-bar'
import { SidebarList, SidebarNotices } from '@renderer/features/sidebar/app-sidebar'
import { GroupFolderDialog } from '@renderer/features/sidebar/group-folder-dialog'
import { SidebarHeadActions } from '@renderer/features/sidebar/sidebar-head-actions'
import { WindowBottom } from '@renderer/features/theme-components/window-bottom'
import { TabWorkbench } from '@renderer/features/tab-window/tab-workbench'
import { useSidebarNav } from '@renderer/features/sidebar/sidebar-nav'
import { useArchiveQuestion } from '@renderer/features/sidebar/archive-confirm-model'
import { useRestartQuestion } from '@renderer/features/sidebar/restart-model'
import { useMoveSessionStore } from '@renderer/features/sidebar/move-session-model'
import { useCloseAllTerminalsQuestion } from '@renderer/features/terminal/close-all-terminals-model'
import { useWorktreeRemoval } from '@renderer/features/worktrees/remove-worktree-model'
import { useProjectSettings } from '@renderer/features/project-settings/project-settings-model'
import { useMarketInboxMonitor } from '@renderer/features/marketplace/needs-inbox-data'
import { PluginInstallHost } from '@renderer/features/marketplace/plugin-install-host'
import { useReportNotices } from '@renderer/features/report/report-notices'
import { isWeb } from '@renderer/lib/platform'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  clampSidebarWidth,
} from '@renderer/lib/toolbar-fold'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { readJson, writeJson } from '@renderer/lib/storage'
import { uiScale } from '@renderer/lib/ui-scale'
import { isMainWindow, ownTab } from '@renderer/lib/window-role'
import { cn } from '@renderer/lib/utils'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useGitStore } from '@renderer/stores/git'
import { isBotOnlyMigrationPlan } from '@shared/migration-contract'
import { registerOfflineBotPackageHandler } from '@renderer/features/migration/offline-hook'
import { hostAt } from '@renderer/lib/host'
import { useNewBotGroup } from '@renderer/features/sidebar/bot-group-actions'
import { openImportBotDialog, useImportBotStore } from '@renderer/stores/import-bot'
import { useMigrationStore } from '@renderer/stores/migration'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { usePluginProjectAddsStore } from '@renderer/stores/plugin-project-adds'
import { useFolderLinkStore } from '@renderer/stores/folder-link'
import { useReportStore } from '@renderer/stores/report'
import { useTopologyStore } from '@renderer/stores/topology'
import { prefersReducedMotion, useSettingsStore } from '@renderer/stores/settings'
import { useSharingStore } from '@renderer/stores/sharing'
import { useSignInsStore } from '@renderer/stores/sign-ins'
import { loadSiteIcons } from '@renderer/stores/site-icons'
import { useThemesStore } from '@renderer/stores/themes'
import { useBrowserExtensionUpdatesStore } from '@renderer/stores/browser-extension-updates'
import { useUpdatesStore } from '@renderer/stores/updates'
import { UnsavedGuardHost } from '@renderer/components/unsaved-prompt'
import {
  installSessionImportEventBridge,
  useSessionImportStore,
} from '@renderer/stores/session-import'
import { showSearch, useViewStore } from '@renderer/stores/view'
import { useSignInTerminalStore } from '@renderer/stores/sign-in-terminal'
import { useProjectFolderStore } from '@renderer/stores/project-folder'
import { useSshSignInStore } from '@renderer/stores/ssh-sign-in'
import { usePathRequest } from '@renderer/web/host-path-request'
import { useKeyboardShortcuts } from './shortcuts'
import { useAttentionNotices } from './attention-notices'
import { useGitMenuSync } from '@renderer/features/git/git-menu'
import { useActionLog, useAppCommands } from './commands'
import { QuitHint } from './quit-hint'
import { ZoomHint } from './zoom-hint'

const QuitConfirm = lazySoon(() =>
  import('@renderer/features/updates/quit-confirm').then((module) => ({
    default: module.QuitConfirm,
  })),
)
const DiscoveryRequestDialog = lazySoon(() =>
  import('@renderer/features/settings/discovery-request').then((module) => ({
    default: module.DiscoveryRequestDialog,
  })),
)
const ArtifactConsentDialog = lazySoon(() =>
  import('@renderer/features/artifacts/consent-dialog').then((module) => ({
    default: module.ArtifactConsentDialog,
  })),
)
const InboxAskPrompt = lazySoon(() =>
  import('@renderer/features/files/inbox-ask').then((module) => ({
    default: module.InboxAskPrompt,
  })),
)
const TransferTray = lazySoon(() =>
  import('@renderer/features/files/transfer-tray').then((module) => ({
    default: module.TransferTray,
  })),
)
const SettingsPage = lazyPart(() => import('@renderer/features/settings/settings-page'))
// The picker for a folder or a program on a host reached over the channel, in place of a system
// dialog; loaded once first asked for.
const HostPathDialog = lazyPart(() => import('@renderer/web/host-path-dialog'))
const ChangeFolderDialog = lazyPart(() => import('@renderer/features/sidebar/change-folder'))
// The first run on a fresh install, over the whole window until it is done.
const Onboarding = lazyPart(() => import('@renderer/features/onboarding/onboarding'))
// What an install of a harness brings, shown before it runs; loaded once an Install first opens it.
const InstallWindow = lazyPart(() => import('@renderer/features/settings/install-window'))
// Global modals and drag overlays stay out of the startup bundle until first triggered.
const ComponentInspector = lazyPart(() => import('@renderer/features/theme-components/inspector'))
const UpdateDialog = lazyPart(() =>
  import('@renderer/features/updates/update-dialog').then((m) => ({ default: m.UpdateDialog })),
)
const ReleaseNotesDialog = lazyPart(() =>
  import('@renderer/features/updates/release-notes-dialog').then((m) => ({
    default: m.ReleaseNotesDialog,
  })),
)
const BrowserExtensionUpdateDialog = lazyPart(() =>
  import('@renderer/features/updates/browser-extension-update-dialog').then((m) => ({
    default: m.BrowserExtensionUpdateDialog,
  })),
)
const CommandConfirmDialog = lazyPart(() =>
  import('@renderer/features/updates/command-confirm').then((m) => ({
    default: m.CommandConfirmDialog,
  })),
)
const ArtifactDialogs = lazyPart(() =>
  import('@renderer/features/artifacts/artifact-dialogs').then((m) => ({
    default: m.ArtifactDialogs,
  })),
)
const AutoPublishNotice = lazyPart(() =>
  import('@renderer/features/artifacts/auto-publish-notice').then((m) => ({
    default: m.AutoPublishNotice,
  })),
)
const MediaViewer = lazyPart(() =>
  import('@renderer/features/session/media/media-viewer').then((m) => ({ default: m.MediaViewer })),
)
const ShortcutsDialog = lazyPart(() =>
  import('@renderer/features/shell/shortcuts-dialog').then((m) => ({
    default: m.ShortcutsDialog,
  })),
)
const SearchDialog = lazyPart(() =>
  import('@renderer/features/search/search-dialog').then((m) => ({ default: m.SearchDialog })),
)
const ImportSessionsDialog = lazyPart(() =>
  import('@renderer/features/sidebar/import-sessions').then((m) => ({
    default: m.ImportSessionsDialog,
  })),
)
const MigrationWizardHost = lazyPart(() =>
  import('@renderer/features/migration/migration-wizard').then((m) => ({
    default: m.MigrationWizardHost,
  })),
)
const ImportBotDialogHost = lazyPart(() =>
  import('@renderer/features/migration/import-bot-dialog').then((m) => ({
    default: m.ImportBotDialogHost,
  })),
)
const NewBotGroupDialog = lazyPart(() =>
  import('@renderer/features/sidebar/bot-group-dialog').then((m) => ({
    default: m.NewBotGroupDialog,
  })),
)
const SignInTerminalDialog = lazyPart(() =>
  import('@renderer/features/agents/sign-in-terminal-dialog').then((m) => ({
    default: m.SignInTerminalDialog,
  })),
)
const ArchiveConfirmDialog = lazyPart(() =>
  import('@renderer/features/sidebar/archive-confirm').then((m) => ({
    default: m.ArchiveConfirmDialog,
  })),
)
const RestartDialog = lazyPart(() =>
  import('@renderer/features/sidebar/restart-dialog').then((m) => ({ default: m.RestartDialog })),
)
const MoveSessionDialog = lazyPart(() =>
  import('@renderer/features/sidebar/move-session-dialog').then((m) => ({
    default: m.MoveSessionDialog,
  })),
)
const ReminderLayer = lazyPart(() =>
  import('@renderer/features/reminders/reminder-layer').then((m) => ({ default: m.ReminderLayer })),
)
const CloseAllTerminalsDialog = lazyPart(() =>
  import('@renderer/features/terminal/close-all-terminals').then((m) => ({
    default: m.CloseAllTerminalsDialog,
  })),
)
const RemoveWorktreeDialog = lazyPart(() =>
  import('@renderer/features/worktrees/remove-worktree-dialog').then((m) => ({
    default: m.RemoveWorktreeDialog,
  })),
)
const ProjectSettingsDialog = lazyPart(() =>
  import('@renderer/features/project-settings/project-settings-dialog').then((m) => ({
    default: m.ProjectSettingsDialog,
  })),
)
const TopologyOverlay = lazyPart(() =>
  import('@renderer/features/topology/topology-overlay').then((m) => ({
    default: m.TopologyOverlay,
  })),
)
const ReportDialog = lazyPart(() =>
  import('@renderer/features/report/report-dialog').then((m) => ({ default: m.ReportDialog })),
)
const SshSignInDialog = lazyPart(() =>
  import('@renderer/features/ssh-sign-in/ssh-sign-in-dialog').then((m) => ({
    default: m.SshSignInDialog,
  })),
)
const SignInsDialog = lazyPart(() =>
  import('@renderer/features/browser/sign-ins-dialog').then((m) => ({ default: m.SignInsDialog })),
)
const GitDialogsHost = lazyPart(() =>
  import('@renderer/features/git/git-dialogs').then((m) => ({ default: m.GitDialogsHost })),
)
const BoardDragOverlay = lazyPart(() =>
  import('@renderer/features/board/drag-overlay').then((m) => ({ default: m.BoardDragOverlay })),
)
const FileDragOverlay = lazyPart(() =>
  import('@renderer/features/files/file-drag-overlay').then((m) => ({
    default: m.FileDragOverlay,
  })),
)
const ThemeFailureNotice = lazyPart(() =>
  import('@renderer/features/marketplace/theme-failure-notice').then((m) => ({
    default: m.ThemeFailureNotice,
  })),
)
const FolderLinkDialog = lazyPart(() =>
  import('@renderer/features/files/folder-link-dialog').then((m) => ({
    default: m.FolderLinkDialog,
  })),
)
const PluginProjectAddDialog = lazyPart(() =>
  import('@renderer/features/plugin-views/project-add-dialog').then((m) => ({
    default: m.PluginProjectAddDialog,
  })),
)

/** Latches true once active so lazy dialogs stay mounted through their close transitions. */
function useMountedOnce(active: boolean): boolean {
  const [mounted, setMounted] = useState(active)
  if (active && !mounted) setMounted(true)
  return mounted
}

/** What follows the app as a whole, which one window does for all of them. */
function AppMonitors() {
  useMarketInboxMonitor()
  useReportNotices()
  return null
}

export function App() {
  // A session's or a tab's own window shows that alone; what the app asks or tells is the main one's.
  const own = !isMainWindow()
  const settingsOpen = useViewStore((s) => s.settings.open)
  const workbench = useRef<HTMLDivElement>(null)
  useCoverGuard(workbench, settingsOpen)
  const launching = useLaunching()
  const launchCoverShown = useLaunchCoverShown()
  // A browser shows another computer's host, whose own app ran its onboarding.
  const onboarding = useSettingsStore(
    (s) => !isWeb && !own && s.loaded && !s.settings.onboarding.done,
  )
  const cloud = useSettingsStore((s) => s.settings.cloud.enabled)
  // Keep elevated protected surfaces suppressed through each full-window cover's fade-out.
  const [launchCoverExiting, setLaunchCoverExiting] = useState(false)
  const [wasLaunchCoverShown, setWasLaunchCoverShown] = useState(launchCoverShown)
  if (wasLaunchCoverShown !== launchCoverShown) {
    setWasLaunchCoverShown(launchCoverShown)
    setLaunchCoverExiting(wasLaunchCoverShown && !launchCoverShown)
  }
  // The window grows in under the onboarding as it leaves; a launch past it shows it at rest.
  const [arriving, setArriving] = useState(false)
  const [onboardingExiting, setOnboardingExiting] = useState(false)
  const [wasOnboarding, setWasOnboarding] = useState(onboarding)
  if (wasOnboarding !== onboarding) {
    setWasOnboarding(onboarding)
    setOnboardingExiting(wasOnboarding && !onboarding)
    if (!onboarding && !prefersReducedMotion()) setArriving(true)
  }
  const handleLaunchCoverExitComplete = useCallback(() => setLaunchCoverExiting(false), [])
  const handleOnboardingExitComplete = useCallback(() => setOnboardingExiting(false), [])
  // Not while the cover only stays over the chosen view, whose composer takes the focus as it opens.
  const shellInert = launching || onboarding
  const shellProtectedSuppressed =
    launchCoverShown || launchCoverExiting || onboarding || onboardingExiting
  // Settings and global modals stay mounted once loaded, so they close with their own exits.
  const settingsLoaded = useMountedOnce(settingsOpen)
  const sshSignInMounted = useMountedOnce(useSshSignInStore((s) => s.requests.length > 0))
  const pathPicker = useMountedOnce(usePathRequest((s) => s.asked !== null))
  const changeFolderMounted = useMountedOnce(useProjectFolderStore((s) => s.dialog !== null))
  const installMounted = useInstallWindow((s) => s.mounted)
  const inspecting = useInspectingStore((s) => s.on)
  const updateDialogMounted = useMountedOnce(useUpdatesStore((s) => s.dialogOpen))
  const releaseNotesMounted = useMountedOnce(useUpdatesStore((s) => s.releaseNotesTarget !== null))
  const browserExtUpdateMounted = useMountedOnce(
    useBrowserExtensionUpdatesStore((s) => !isWeb && s.dialogOpen),
  )
  const commandConfirmMounted = useMountedOnce(useCommandQuestion((s) => s.question !== null))
  const artifactDialogsMounted = useMountedOnce(useArtifactsStore((s) => s.dialog !== null))
  const autoPublishMounted = useMountedOnce(
    useSharingStore((s) => cloud && s.status?.auto.notice === true),
  )
  const mediaViewerMounted = useMountedOnce(useViewerStore((s) => s.request !== null))
  const shortcutsMounted = useMountedOnce(useViewStore((s) => s.shortcutsOpen))
  const searchMounted = useMountedOnce(useViewStore((s) => s.searchOpen))
  const sessionImportMounted = useMountedOnce(useSessionImportStore((s) => s.open))
  const archiveConfirmMounted = useMountedOnce(useArchiveQuestion((s) => s.question !== null))
  const remindersMounted = useMountedOnce(useTimeAsk((s) => s.menu !== null || s.custom !== null))
  const restartMounted = useMountedOnce(useRestartQuestion((s) => s.question !== null))
  const moveSessionMounted = useMountedOnce(useMoveSessionStore((s) => s.request !== null))
  const closeTerminalsMounted = useMountedOnce(
    useCloseAllTerminalsQuestion((s) => s.question !== null),
  )
  const removeWorktreeMounted = useMountedOnce(useWorktreeRemoval((s) => s.question !== null))
  const projectSettingsMounted = useMountedOnce(useProjectSettings((s) => s.shown !== null))
  const reportDialogMounted = useMountedOnce(useReportStore((s) => s.dialog !== null))
  const topologyMounted = useMountedOnce(useTopologyStore((s) => s.open))
  const signInsMounted = useMountedOnce(useSignInsStore((s) => !isWeb && s.dialog !== null))
  const gitDialogsMounted = useMountedOnce(useGitStore((s) => Object.keys(s.dialogs).length > 0))
  const migrationWizardMounted = useMountedOnce(useMigrationStore((s) => s.wizard !== null))
  const signInTerminalMounted = useMountedOnce(useSignInTerminalStore((s) => s.signIn !== null))
  const importBotMounted = useMountedOnce(useImportBotStore((s) => s.open))
  const newBotGroupMounted = useMountedOnce(useNewBotGroup((s) => s.open))

  useEffect(() => {
    return registerOfflineBotPackageHandler(async ({ hostId: targetHostId, targetPath }) => {
      const lower = targetPath.toLowerCase()
      if (lower.endsWith('/kettu-migration.json') || lower.endsWith('\\kettu-migration.json')) {
        return false
      }
      try {
        const preview = await hostAt(targetHostId, 'migration.inspectOffline', {
          scanId: `bot-hook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          targetPath,
        })
        if (!isBotOnlyMigrationPlan(preview.plan)) {
          return false
        }
        openImportBotDialog(targetHostId, { targetPath, preview })
        return true
      } catch {
        return false
      }
    })
  }, [])
  const boardDragMounted = useMountedOnce(
    useBoardStore((s) => s.desktopDrag !== null || s.mobileDrag !== null),
  )
  const fileDragMounted = useMountedOnce(
    useFileDragStore((s) => s.dragging !== null || s.settling !== null),
  )
  const themeFailureMounted = useMountedOnce(useThemesStore((s) => s.state.failed !== null))
  const folderLinkMounted = useMountedOnce(useFolderLinkStore((s) => s.ask !== null))
  const pluginProjectAddMounted = useMountedOnce(
    usePluginProjectAddsStore((s) => s.asks.length > 0),
  )
  useEffect(loadSiteIcons, [])
  useEffect(() => {
    // A session needs the reply renderer first of all, and the dialogs are seldom asked for.
    void loadMarkdown()
      .catch(() => {})
      .finally(loadSoonParts)
  }, [])
  useEffect(readPartsAhead, [])
  useEffect(installSessionImportEventBridge, [])
  // Prefetch the Settings JS chunk once startup settles so the first open does not wait on parse,
  // without mounting the modal or injecting Settings stylesheets ahead of time.
  useEffect(() => {
    if (own) return
    let idleId: number | undefined
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(
          () => {
            void SettingsPage.preload().catch(() => {})
          },
          { timeout: 5000 },
        )
      } else {
        void SettingsPage.preload().catch(() => {})
      }
    }, 4000)
    return () => {
      window.clearTimeout(timer)
      if (idleId !== undefined && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [own])
  useKeyboardShortcuts()
  useAppCommands()
  useGitMenuSync()
  useAttentionNotices()
  useActionLog()
  useMobileHistory()

  return (
    <TooltipProvider delay={500}>
      <div data-kettu-region="app" className="h-svh min-h-0 overflow-hidden">
        <ThemeRegionBackground region="window" />
        {!own && <AppMonitors />}
        <div
          inert={shellInert}
          data-protected-suppressed={shellProtectedSuppressed ? '' : undefined}
          className="relative flex h-full w-full flex-col"
        >
          <ThemeRecoveryBanner />
          <div className="relative min-h-0 flex-1">
            {/* The workbench stays in view under Settings, which opens over it. */}
            <div
              ref={workbench}
              data-covered={settingsOpen ? '' : undefined}
              data-protected-suppressed={settingsOpen ? '' : undefined}
              data-arriving={arriving ? '' : undefined}
              // The main area is the last to settle.
              onAnimationEnd={(event) => {
                if (event.animationName === 'kettu-arrive-main') setArriving(false)
              }}
              // Isolate the workbench's own stacking layers (such as corner controls raised over a
              // narrow or peeking sidebar) beneath full-window overlays like Settings and dialogs.
              className="absolute inset-0 isolate"
            >
              {/* One drag scope for the sidebar and the main area: a session's row drags into
                  the split. */}
              <SplitDragProvider>
                {ownTab() ? <TabWorkbench /> : own ? <SessionWorkbench /> : <Workbench />}
              </SplitDragProvider>
            </div>
            {settingsLoaded && (
              <PartBoundary>
                <SettingsPage />
              </PartBoundary>
            )}
          </div>
        </div>
        <AnimatePresence onExitComplete={handleOnboardingExitComplete}>
          {onboarding && (
            <PartBoundary key="onboarding">
              <Onboarding />
            </PartBoundary>
          )}
        </AnimatePresence>
        <LaunchCover onExitComplete={handleLaunchCoverExitComplete} />
        <PartBoundary>
          <QuitConfirm />
        </PartBoundary>
        {inspecting && (
          <PartBoundary>
            <ComponentInspector />
          </PartBoundary>
        )}
        {updateDialogMounted && (
          <PartBoundary>
            <UpdateDialog />
          </PartBoundary>
        )}
        {releaseNotesMounted && (
          <PartBoundary>
            <ReleaseNotesDialog />
          </PartBoundary>
        )}
        {!isWeb && browserExtUpdateMounted && (
          <PartBoundary>
            <BrowserExtensionUpdateDialog />
          </PartBoundary>
        )}
        {commandConfirmMounted && (
          <PartBoundary>
            <CommandConfirmDialog />
          </PartBoundary>
        )}
        {installMounted && (
          <PartBoundary>
            <InstallWindow />
          </PartBoundary>
        )}
        {!isWeb && <DebugRestartDialog />}
        {artifactDialogsMounted && (
          <PartBoundary>
            <ArtifactDialogs />
          </PartBoundary>
        )}
        <PartBoundary>
          <ArtifactConsentDialog />
        </PartBoundary>
        {folderLinkMounted && (
          <PartBoundary>
            <FolderLinkDialog />
          </PartBoundary>
        )}
        {!own && pluginProjectAddMounted && (
          <PartBoundary>
            <PluginProjectAddDialog />
          </PartBoundary>
        )}
        {!own && cloud && autoPublishMounted && (
          <PartBoundary>
            <AutoPublishNotice />
          </PartBoundary>
        )}
        {mediaViewerMounted && (
          <PartBoundary>
            <MediaViewer />
          </PartBoundary>
        )}
        {shortcutsMounted && (
          <PartBoundary>
            <ShortcutsDialog />
          </PartBoundary>
        )}
        {searchMounted && (
          <PartBoundary>
            <SearchDialog />
          </PartBoundary>
        )}
        {sessionImportMounted && (
          <PartBoundary>
            <ImportSessionsDialog />
          </PartBoundary>
        )}
        {archiveConfirmMounted && (
          <PartBoundary>
            <ArchiveConfirmDialog />
          </PartBoundary>
        )}
        {remindersMounted && (
          <PartBoundary>
            <ReminderLayer />
          </PartBoundary>
        )}
        {restartMounted && (
          <PartBoundary>
            <RestartDialog />
          </PartBoundary>
        )}
        {moveSessionMounted && (
          <PartBoundary>
            <MoveSessionDialog />
          </PartBoundary>
        )}
        {closeTerminalsMounted && (
          <PartBoundary>
            <CloseAllTerminalsDialog />
          </PartBoundary>
        )}
        {removeWorktreeMounted && (
          <PartBoundary>
            <RemoveWorktreeDialog />
          </PartBoundary>
        )}
        {projectSettingsMounted && (
          <PartBoundary>
            <ProjectSettingsDialog />
          </PartBoundary>
        )}
        {reportDialogMounted && (
          <PartBoundary>
            <ReportDialog />
          </PartBoundary>
        )}
        {topologyMounted && (
          <PartBoundary>
            <TopologyOverlay />
          </PartBoundary>
        )}
        {/* Kettu's browser, which sign-ins are brought into, runs in the desktop app alone. */}
        {!isWeb && signInsMounted && (
          <PartBoundary>
            <SignInsDialog />
          </PartBoundary>
        )}
        {/* Mount unconditionally so local-mode own-relay account-free discovery prompts work too. */}
        {!own && (
          <PartBoundary>
            <DiscoveryRequestDialog />
          </PartBoundary>
        )}
        {!own && sshSignInMounted && (
          <PartBoundary>
            <SshSignInDialog />
          </PartBoundary>
        )}
        {pathPicker && (
          <PartBoundary>
            <HostPathDialog />
          </PartBoundary>
        )}
        {changeFolderMounted && (
          <PartBoundary>
            <ChangeFolderDialog />
          </PartBoundary>
        )}
        {gitDialogsMounted && (
          <PartBoundary>
            <GitDialogsHost />
          </PartBoundary>
        )}
        {migrationWizardMounted && (
          <PartBoundary>
            <MigrationWizardHost />
          </PartBoundary>
        )}
        {signInTerminalMounted && (
          <PartBoundary>
            <SignInTerminalDialog />
          </PartBoundary>
        )}
        {importBotMounted && (
          <PartBoundary>
            <ImportBotDialogHost />
          </PartBoundary>
        )}
        {newBotGroupMounted && (
          <PartBoundary>
            <NewBotGroupDialog />
          </PartBoundary>
        )}
        <LinkConfirmHost />
        <ThemeReplaceHost />
        <PluginInstallHost />
        <UnsavedGuardHost />
        {boardDragMounted && (
          <PartBoundary>
            <BoardDragOverlay />
          </PartBoundary>
        )}
        {fileDragMounted && (
          <PartBoundary>
            <FileDragOverlay />
          </PartBoundary>
        )}
        <GroupFolderDialog />
        <PartBoundary>
          <TransferTray />
        </PartBoundary>
        {/* The web client asks nobody: offers are answered on the computer that receives them. */}
        {!isWeb && !own && (
          <div
            inert={shellInert}
            data-protected-suppressed={shellProtectedSuppressed ? '' : undefined}
          >
            <PartBoundary>
              <InboxAskPrompt />
            </PartBoundary>
          </div>
        )}
        {!own && themeFailureMounted && (
          <div
            inert={shellInert}
            data-protected-suppressed={shellProtectedSuppressed ? '' : undefined}
          >
            <PartBoundary>
              <ThemeFailureNotice />
            </PartBoundary>
          </div>
        )}
        <Toaster />
        <LazyDecisionEnlargeHost />
        <QuitHint />
        <ZoomHint />
        {/* Mounted after Workbench and LaunchCover so Electron's document-order drag regions
            (TopBar, LaunchCover) never override the banner's no-drag hit area. */}
        <HostBanner />
        <HostNoticeCorner />
      </div>
    </TooltipProvider>
  )
}

// The sidebar's width as last set, kept across launches (Classic and Activity keep their own).
const SIDEBAR_WIDTH = SIDEBAR_WIDTH_STORAGE_KEY
const SIDEBAR_WIDTH_ACTIVITY = `${SIDEBAR_WIDTH_STORAGE_KEY}-activity`

// Made once, so the frame's renders for its own props pass over them; each follows its stores.
const SIDEBAR_HEAD_ACTIONS = <SidebarHeadActions place="drawer" />
const HOST_SWITCHER = <HostSwitcher />
const HOST_SCOPE_BAR = <HostScopeBar />
const SIDEBAR_LIST = (
  <MenuLook value="kettu">
    <SidebarList />
  </MenuLook>
)
const SIDEBAR_NOTICES = (
  <>
    <RequestBar variant="classic" />
    <CompletedSelectionBar />
    <SidebarNotices />
  </>
)
const ACTIVITY_SIDEBAR_BODY = (
  <MenuLook value="kettu">
    <ActivitySidebarBody />
  </MenuLook>
)
const EMPTY_NAV: ShellNavItem[] = []
const NOTHING = <></>
const CORNER = <CornerControls />
const CORNER_END = <SidebarHeadActions place="corner" />

/**
 * The window: App Shell's frame with Kettu's sidebar, the corner's toggle, Back and Forward, and
 * the main area's sheets on the desk.
 */
function Workbench() {
  const configuredStyle = useSettingsStore((s) => s.settings.appearance.sidebarStyle)
  const phone = usePhoneWindow()
  const sidebarStyle = resolveEffectiveSidebarStyle(configuredStyle, { isPhoneWeb: phone })
  if (sidebarStyle === 'activity') {
    return <WorkbenchFrame sidebarStyle="activity" />
  }
  return <ClassicWorkbenchFrame />
}

/** The frame of a session's own window: no sidebar, so its head starts right after the lights. */
function SessionWorkbench() {
  const frame = useRef<HTMLDivElement>(null)
  useHostNoticeShift(frame)
  return (
    <div className="flex h-full flex-col">
      <div ref={frame} data-kettu-region="workbench" className="relative min-h-0 flex-1">
        <AppShell
          className="kettu-frame"
          chrome="mac"
          lights={false}
          workspacePlacement="none"
          header={false}
          sideCards={false}
          sidebarStyle="classic"
          sidebarBody={NOTHING}
          corner={NOTHING}
          nav={EMPTY_NAV}
          collapsed
          drawer={false}
          onSearch={() => showSearch(true)}
        >
          {MAIN_FRAME}
        </AppShell>
      </div>
      <WindowBottom />
    </div>
  )
}

/** Classic sidebar workbench: subscribes to the Classic row nav and account row hooks. */
function ClassicWorkbenchFrame() {
  const nav = useSidebarNav()
  const account = useAccountShell()
  return <WorkbenchFrame sidebarStyle="classic" nav={nav} account={account} />
}

function WorkbenchFrame({
  sidebarStyle,
  nav,
  account,
}: {
  sidebarStyle: SidebarStyle
  nav?: ReturnType<typeof useSidebarNav>
  account?: ReturnType<typeof useAccountShell>
}) {
  const { t } = useTranslation('sidebar')
  const searchKey = useFormattedShortcut('searchSessions')
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const drawer = useViewStore((s) => s.sidebarDrawer)
  const peek = useViewStore((s) => s.sidebarPeek)
  const frame = useRef<HTMLDivElement>(null)
  useSidebarPeek(frame)
  useToolbarLayout(frame)
  useMobilePanelSwipe(frame)
  useHostNoticeShift(frame)
  // Desktop narrow drawer suspends window drag regions and freezes native browser views under it.
  useOverlayPresence(!isWeb && drawer, { dismissible: true })
  const [classicInitial, setClassicInitial] = useState(() =>
    clampSidebarWidth(readJson(SIDEBAR_WIDTH, 0)),
  )
  const [activityInitial, setActivityInitial] = useState(() =>
    clampActivitySidebarWidth(readJson(SIDEBAR_WIDTH_ACTIVITY, 0)),
  )
  const save = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(save.current), [])
  // Opening a place, Settings or Search from the drawer puts the drawer away, as App Shell's own
  // nav does.
  useEffect(
    () =>
      useViewStore.subscribe((state, previous) => {
        if (!state.sidebarDrawer) return
        if (
          state.main !== previous.main ||
          (state.settings.open && !previous.settings.open) ||
          (state.searchOpen && !previous.searchOpen)
        )
          useViewStore.setState({ sidebarDrawer: false })
      }),
    [],
  )
  const isActivity = sidebarStyle === 'activity'
  const sidebarWidthConfig = isActivity
    ? {
        default: ACTIVITY_SIDEBAR_WIDTH_DEFAULT,
        min: ACTIVITY_SIDEBAR_WIDTH_MIN,
        max: ACTIVITY_SIDEBAR_WIDTH_MAX,
        initial: activityInitial,
      }
    : {
        default: SIDEBAR_WIDTH_DEFAULT,
        min: SIDEBAR_WIDTH_MIN,
        max: SIDEBAR_WIDTH_MAX,
        initial: classicInitial,
      }
  return (
    <div className="flex h-full flex-col">
      <div ref={frame} data-kettu-region="workbench" className="relative min-h-0 flex-1">
        <AppShell
          className={cn('kettu-frame', peek === 'closing' && 'kettu-peek-out')}
          chrome="mac"
          lights={false}
          workspacePlacement="none"
          header={false}
          sideCards={false}
          sidebarStyle={sidebarStyle}
          sidebarBody={isActivity ? ACTIVITY_SIDEBAR_BODY : undefined}
          nav={nav?.nav ?? EMPTY_NAV}
          active={nav?.active}
          onNavigate={nav?.onNavigate}
          user={account?.user}
          userMenu={account?.userMenu}
          userAction={account?.userAction}
          userTools={account?.userTools}
          listHead={isActivity ? undefined : HOST_SCOPE_BAR}
          list={SIDEBAR_LIST}
          footCards={SIDEBAR_NOTICES}
          sidebarActions={SIDEBAR_HEAD_ACTIONS}
          switcher={HOST_SWITCHER}
          onSearch={() => showSearch(true)}
          collapsed={collapsed}
          onCollapsedChange={(next) => useViewStore.setState({ sidebarCollapsed: next })}
          drawer={drawer}
          onDrawerChange={(open) => useViewStore.setState({ sidebarDrawer: open })}
          peek={peek !== null}
          peekClosing={peek === 'closing'}
          sidebarWidth={sidebarWidthConfig}
          onSidebarWidthChange={(width) => {
            useToolbarStore.setState({ sidebarWidth: Math.round(width) })
            if (isActivity) setActivityInitial(Math.round(width))
            else setClassicInitial(Math.round(width))
            clearTimeout(save.current)
            save.current = setTimeout(
              () => writeJson(isActivity ? SIDEBAR_WIDTH_ACTIVITY : SIDEBAR_WIDTH, width),
              300,
            )
          }}
          corner={CORNER}
          cornerEnd={CORNER_END}
          labels={{
            search: t('nav.searchField'),
            searchKey,
            menu: t('nav.label'),
            resize: t('nav.resize'),
            account: t('account.signedOut'),
            openSidebar: t('nav.openSidebar'),
          }}
        >
          {MAIN_FRAME}
        </AppShell>
        <CornerDragHole />
        {!isWeb && drawer && <DrawerDragHole />}
        {peek && <PeekDragHole />}
      </div>
      <WindowBottom />
    </div>
  )
}

/**
 * The main area. A toggle slides the sidebar: the content takes its final width at once, held to
 * the right edge, so the thread lays out once while the frame's columns move around it. The frame
 * cuts the sheets to its shape and a wing of sheet fills it while it is wider than they are, so
 * the sheet's edge follows the slide, and the title row's right group and the title ride with it.
 */
function MainFrame() {
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const frame = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const wing = useRef<HTMLSpanElement>(null)
  const was = useRef(collapsed)
  // How far a slide had brought the title row when the next one cut it short.
  const rode = useRef<number | null>(null)
  // The frame's width as last laid out. The frame does not change width on a toggle, so reading it
  // here keeps the toggle from forcing a layout of the whole window inside the click.
  const appWidth = useRef(0)
  // Cached layout values that do not depend on sidebarCollapsed, refreshed on resize and
  // appearance/theme changes so toggling avoids forcing a synchronous style recalc.
  const slideMetrics = useRef<{
    frameGap: number
    paddingRight: number
    radius: number
    customSideCol: boolean
  } | null>(null)
  useToastArea('main', content)

  useLayoutEffect(() => {
    const box = frame.current
    const app = box?.closest<HTMLElement>('.ui-as-app')
    const main = box?.parentElement
    if (!box || !app || !main) return

    const readMetrics = (): void => {
      const frameGap = parseFloat(getComputedStyle(app).getPropertyValue('--frame-gap'))
      const paddingRight = parseFloat(getComputedStyle(main).paddingRight)
      const radius = parseFloat(getComputedStyle(box).borderTopLeftRadius)
      if (
        !Number.isFinite(frameGap) ||
        !Number.isFinite(paddingRight) ||
        !Number.isFinite(radius)
      ) {
        return
      }
      const customCss =
        document.querySelector('style[data-kettu-theme-style="custom"]')?.textContent ?? ''
      slideMetrics.current = {
        frameGap,
        paddingRight,
        radius,
        customSideCol: customCss.includes('--side-col'),
      }
    }

    let refreshFrame = 0
    const invalidateMetrics = (): void => {
      slideMetrics.current = null
      cancelAnimationFrame(refreshFrame)
      refreshFrame = requestAnimationFrame(() => {
        refreshFrame = 0
        readMetrics()
      })
    }

    const observer = new ResizeObserver(([entry]) => {
      const size = entry?.borderBoxSize[0]?.inlineSize
      if (size !== undefined) appWidth.current = Math.round(size)
      readMetrics()
    })
    observer.observe(app)

    const unsubThemeStyle = onThemeStyleChange(invalidateMetrics)
    const unsubSettings = useSettingsStore.subscribe((state, prev) => {
      if (state.settings.appearance !== prev.settings.appearance) invalidateMetrics()
    })
    const rootObserver = new MutationObserver(invalidateMetrics)
    rootObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-installed-theme'],
    })

    return () => {
      cancelAnimationFrame(refreshFrame)
      observer.disconnect()
      unsubThemeStyle()
      unsubSettings()
      rootObserver.disconnect()
    }
  }, [])

  useLayoutEffect(() => {
    if (was.current === collapsed) return
    was.current = collapsed
    const from = rode.current
    rode.current = null
    const box = frame.current
    const inner = content.current
    const app = box?.closest<HTMLElement>('.ui-as-app')
    const main = box?.parentElement
    // A narrow window's sidebar is a drawer over the page, which does not move.
    if (!box || !inner || !wing.current || !app || !main || prefersReducedMotion()) return
    const appW = appWidth.current || app.clientWidth
    if (appW <= NARROW_FRAME) return
    const cached = slideMetrics.current
    // The first column's width it glides to: the sidebar's, or the desk's gap once collapsed.
    const isActivityStyle = app.dataset.sidebarStyle === 'activity'
    let side: number
    if (cached && !cached.customSideCol) {
      if (collapsed || app.hasAttribute('data-peek')) {
        side = isActivityStyle ? ACTIVITY_BAR_COLUMN_WIDTH * uiScale() : cached.frameGap
      } else {
        // As measured, since a medium window shows it narrower than it was dragged to.
        side = useToolbarStore.getState().sidebarWidth
      }
    } else {
      const rawSide = parseFloat(getComputedStyle(app).getPropertyValue('--side-col'))
      side = Number.isFinite(rawSide)
        ? rawSide
        : (app.querySelector<HTMLElement>(':scope > .ui-as-side')?.offsetWidth ?? 0)
    }
    const paddingRight = cached
      ? cached.paddingRight
      : parseFloat(getComputedStyle(main).paddingRight)
    const radius = cached ? cached.radius : parseFloat(getComputedStyle(box).borderTopLeftRadius)
    const width = appW - side - paddingRight
    inner.style.width = `${width}px`
    // Over the sheets' rounded left edge, so the two meet as one sheet.
    wing.current.style.right = `${width - radius}px`
    box.dataset.sliding = ''
    const ride = rideTitleRow(app, box, { edge: side, hiding: collapsed, from })
    const end = () => {
      const shown = ride.stop()
      inner.style.width = ''
      wing.current?.style.removeProperty('right')
      delete box.dataset.sliding
      app.removeEventListener('transitionend', onEnd)
      clearTimeout(timer)
      return shown
    }
    const onEnd = (event: TransitionEvent) => {
      if (event.target === app && event.propertyName === 'grid-template-columns') end()
    }
    app.addEventListener('transitionend', onEnd)
    // The columns' glide lasts 420 ms; a slide that never reports its end still ends.
    const timer = setTimeout(end, 700)
    return () => {
      const cut = 'sliding' in box.dataset
      const shown = end()
      rode.current = cut ? shown : null
    }
  }, [collapsed])

  return (
    <div
      ref={frame}
      data-kettu-region="main"
      className="kettu-slide relative flex h-full justify-end rounded-card"
    >
      <div ref={content} className="isolate h-full w-full min-w-0 shrink-0">
        {MAIN_AREA}
      </div>
      <LazyInboxToastMount />
      <span ref={wing} aria-hidden className="kettu-slide__wing" />
    </div>
  )
}

// App Shell's own width for a narrow window (< 760px), where the sidebar becomes a drawer.
const NARROW_FRAME = NARROW_WINDOW_MAX_WIDTH

// Made once, so a toggle that renders the frame passes over the main area, which follows its stores.
const MAIN_AREA = <MainArea />
const MAIN_FRAME = <MainFrame />

const LazyInboxToast = lazyPart(() => import('@renderer/features/inbox/inbox-toast'))
const LazyDecisionEnlarge = lazyPart(
  () => import('@renderer/features/inbox/decision-enlarge-overlay'),
)

function LazyInboxToastMount() {
  const hasToast = useInboxUiStore((s) => s.inboxToast !== null)
  if (!hasToast) return null
  return (
    <PartBoundary>
      <LazyInboxToast />
    </PartBoundary>
  )
}

function LazyDecisionEnlargeHost() {
  const hasEnlarged = useInboxUiStore((s) => s.enlargedDecision !== null)
  if (!hasEnlarged) return null
  return (
    <PartBoundary>
      <LazyDecisionEnlarge />
    </PartBoundary>
  )
}
