import { useEffect, useMemo, useState } from 'react'
import {
  AiBrain01Icon,
  Archive01Icon,
  BubbleChatIcon,
  ComputerTerminal01Icon,
  GitBranchIcon,
  Globe02Icon,
  InformationCircleIcon,
  Notification01Icon,
  PackageIcon,
  PaintBoardIcon,
  PieChartIcon,
  RefreshIcon,
  ServerStack02Icon,
  Settings02Icon,
  Share08Icon,
  StackStarIcon,
  UserCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { sortAgentsForSettingsList } from '@shared/agent-availability'
import type { ArtifactConsentRow } from '@shared/artifact-capabilities'
import { originLabel } from '@shared/browser'
import { deriveBrowserExtensionUpdateOffer } from '@shared/browser-extension-updates'
import { isActionableManualSkipReason } from '@shared/fleet-updates'
import { isHarnessInstalled } from '@shared/harness-install-state'
import { matchesHarnessQuery, sortHarnessesByName } from '@shared/harness-list'
import { hostDisplayName } from '@shared/remote/hosts'
import { localizeUpstreamTitlesState, orderAgentSessionRows } from '@shared/session-title-settings'
import { DEFAULT_SETTINGS, USER_FONT_ROLES } from '@shared/settings'
import type { AgentId, HarnessId } from '@shared/thread'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { useCloudOff } from '@renderer/lib/cloud'
import { basename, mediumAgo } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext, useHostHas } from '@renderer/lib/host-features'
import { useHostPlatform } from '@renderer/lib/host-platform'
import {
  formatShortcut,
  isHosted,
  isMac,
  isRelayPage,
  isWeb,
  isWindows,
  platform,
} from '@renderer/lib/platform'
import { useAppInfo } from '@renderer/lib/use-app-info'
import { agentName, harnessStatuses, usableAgents } from '@renderer/stores/agents'
import {
  BrowserDefaultEngine,
  BrowserExternalConnectionRow,
  BrowserIdleDetach,
  BrowserIsolateTabs,
} from './browser-engine-rows'
import { BrowserProxyRow } from './browser-proxy-row'
import { useAccountStore } from '@renderer/stores/account'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { findProjectForPath, useProjectsStore } from '@renderer/stores/projects'
import { useSettingsStore } from '@renderer/stores/settings'
import { loadHosts, useHostsStore } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import { useHostScope } from '@renderer/stores/host-scope'
import { useFleetCombinedView } from '@renderer/stores/fleet-updates'
import { useBrowserExtensionUpdatesStore } from '@renderer/stores/browser-extension-updates'
import { useUpdatesStore } from '@renderer/stores/updates'
import {
  openAgentSettings,
  openHarnessSettings,
  openSettingsItem,
  useViewStore,
} from '@renderer/stores/view'
import { canCustomizeToolbarPin, toolbarRow } from '@renderer/features/shell/toolbar-model'
import { pageRow } from '@renderer/features/sidebar/sidebar-pages'
import {
  AboutHero,
  AboutUpdatesSummaryRow,
  AutomaticUpdates,
  AutoUpdateSafeExtensions,
  ContactEmailText,
  CopyContactEmail,
  DownloadSource,
  FollowOnX,
  JoinWeChat,
  NewIssue,
  RefreshWebCache,
  ReleaseChannelRow,
} from './about-section'
import { UpdatesHero, UpdatesOverview } from './updates-section'
import { AppIconTiles } from './app-icon-section'
import { EffortStyleSection } from './effort-style-section'
import { TrayIconSection } from './tray-icon-section'
import { useIdleSessionRows } from './idle-sessions'
import { IslandManageRow } from './island-row'
import { NotificationSoundRow } from './notification-sound-row'
import { usePluginChannelRows } from './plugin-channels'
import { useIslandDescription } from './island-state'
import { useStartedSessionRows } from './started-sessions'
import { useUserCommandsRolesRows } from './user-commands-roles'
import { useWorkflowRows } from './workflow-settings'
import { useBotSettingsRows } from './bot-settings'
import {
  AgentListItemById,
  AgentPage,
  AgentsFooter,
  AgentsGroupActions,
  AgentsSortableCard,
  NoAgents,
} from './agents-section'
import {
  HarnessesFooter,
  HarnessGroupActions,
  HarnessListItemById,
  HarnessMissingSearch,
  HarnessPage,
} from './harness-section'
import { ArchivedSection } from './archived-section'
import { CloudSwitchRow, MarketplaceCatalogRow, OtherConnections } from './cloud-section'
import { useCloudOffHere } from './use-cloud-off-here'
import { useGitHubOnly } from './use-github-only'
import { FontFamily, FontsCard } from './font-family'
import { ConsentRow, ConsentsState } from './artifacts-section'
import { GroupNote, PageHeader } from './rows'
import { BROUGHT_SHOWN, useBroughtSites } from './brought-sites'
import { BringSignInsRow, BroughtMoreRow, BroughtSiteRow } from './sign-ins-rows'
import { HostPage } from './host-page'
import { hostLine, mainRelayOrigin, platformName, webHostLine } from './host-text'
import {
  AccountComputerRow,
  AccountHostRow,
  AccountHostsActions,
  AccountHostsState,
} from './host-account'
import { useDiscoveredHosts } from './use-discovered'
import {
  AddHostButton,
  AutoUpdateSshDaemonsSwitch,
  ConnectPhoneButton,
  HostRowById,
  HostsLoading,
  HostsNote,
  OtherAccountHosts,
  SelfRowFromStore,
  ThisComputerNameChoice,
} from './hosts-section'
import { AddWorkspaceButton, HostWorkspacesCard } from './host-workspaces'
import { ClientRelayNodesSummary, ClientRelayNodesSummaryFromStore } from './client-relay-nodes'
import {
  AutoPublishSwitch,
  KettuSharingAccount,
  KettuStorage,
  NoSharing,
  PublishedRow,
  SharingAccount,
  SharingPending,
} from './sharing-section'
import { useLoginItemStatus } from './use-login-item'
import { environmentText } from './environment-text'
import { sendKeyDescription } from './send-key-text'
import {
  AccountNote,
  AccountRow,
  DeviceUsage,
  PlanName,
  PointsBalance,
  StorageUsage,
  SubscriptionState,
} from './account-section'
import type { GroupDef, RowDef, SectionDef } from './model'
import {
  AllowedSiteRow,
  AllowedSitesState,
  AlwaysOnTop,
  AutoCollapseAfterTurn,
  AutoExpandDepthChoice,
  AutoExpandToolsChoice,
  AutoFixMaxFailures,
  AutoHideFloatingBoard,
  BackgroundFetch,
  BoardPlacement,
  ClearBrowsingData,
  CloseSidePanelWithLastTab,
  CodeBlockExpand,
  CodeBlockWrap,
  CodeSize,
  ColorMode,
  ConfirmLinks,
  ConversationWidth,
  DefaultAgent,
  FontSize,
  GeneralSwitch,
  GuidedQuestions,
  LightModelChoice,
  SessionTitleConstraintsField,
  ThinkingTranslationModelChoice,
  GhTool,
  GitTool,
  Language,
  NewSessionBoard,
  NewSessionListChoice,
  NotificationPreview,
  NotificationSwitch,
  OpenAtLogin,
  OpenLinksIn,
  OutlineSummaries,
  PromptCacheDropNotice,
  PromptCacheExpiryNotice,
  ReduceMotion,
  RememberedSitesList,
  RestoreAttachmentsOnCancel,
  RestorePromptOnCancel,
  RunningSend,
  SendKey,
  ShellPicker,
  SidebarActivityTime,
  SidebarAutoFollow,
  SidebarBots,
  SidebarHover,
  SidebarPins,
  TerminalCtrlCopyPaste,
  WebLinkPreviews,
  WebNotificationsNote,
  TextSize,
  ThoughtExpandChoice,
  NewSessionWorkspaceChoice,
  WorktreeLocation,
  Zoom,
} from './sections'
import { useAllowedSites } from './allowed-sites'
import { useRemoteDesktopAvailability } from '@renderer/features/remote-desktop/remote-desktop-availability'
import { SidebarCard } from './sidebar-pages'
import { ToolbarCard } from './toolbar-settings'
import { ThemeRow } from './theme-section'
import {
  ClearRecord,
  FromComputer,
  LogRow,
  SidebarEnd,
  SyncLogs,
  TokenUnitChoice,
  UsageIndicatorsChoice,
} from './usage-section'
import { BrowserNameField, ForgetHost, OtherWebHosts, WebHostRow } from './web-host-section'
import { WebLockAutoLockRow, WebLockPasswordRow } from './web-lock-section'
import { useWebLockStore } from '@renderer/stores/web-lock'

// The sections of the Settings page as data, so search and the match counts read the same rows
// the page draws.

function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}

export function useGeneralSection(): SectionDef {
  const { t } = useTranslation('settings')
  const input = group('input', t('general.groups.input'))
  const sendKey = useSettingsStore((s) => s.settings.general.sendKey)
  // Devices reach the computer only while Kettu runs, so remote access holds it on.
  const remoteOn = useSettingsStore((s) => s.settings.remote.enabled)
  const sessions = group('sessions', t('general.groups.sessions'), {
    note: remoteOn && <GroupNote>{t('general.background.lockedByRemote')}</GroupNote>,
    noteFor: 'background',
  })
  const thread = group('thread', t('general.groups.thread'))
  const autoExpandTools = useSettingsStore((s) => s.settings.thread.autoExpandTools)
  const startup = group('startup', t('general.groups.startup'))
  const tray = group(
    'tray',
    t(
      isMac
        ? 'general.groups.menuBar'
        : isWindows
          ? 'general.groups.notificationArea'
          : 'general.groups.systemTray',
    ),
  )
  const trayIconLabel = t(
    isMac
      ? 'general.trayIcon.nameMac'
      : isWindows
        ? 'general.trayIcon.nameWindows'
        : 'general.trayIcon.nameLinux',
  )
  const cloud = group('cloud', t('general.groups.cloud'), {
    note: <GroupNote>{t('general.cloud.note')}</GroupNote>,
  })
  const cloudOn = useSettingsStore((s) => s.settings.cloud.enabled)
  const security = group('security', t('general.groups.security'))
  const webLockAvailable = useWebLockStore((s) => s.available)
  const webLockEnabled = useWebLockStore((s) => s.enabled)
  const { status: loginItem, refresh: refreshLoginItem } = useLoginItemStatus()
  const openAtLoginDescription = loginItem
    ? !loginItem.available
      ? t('general.openAtLogin.unavailable')
      : loginItem.requiresApproval
        ? t('general.openAtLogin.approval')
        : t('general.openAtLogin.description')
    : t('general.openAtLogin.description')
  return {
    id: 'general',
    title: t('sections.general'),
    description: t('pages.general'),
    icon: Settings02Icon,
    rows: [
      ...(isWeb && webLockAvailable
        ? ([
            {
              id: 'web-lock',
              setting: 'general.web-lock',
              group: security,
              render: () => <WebLockPasswordRow />,
            },
            ...(webLockEnabled
              ? ([
                  {
                    id: 'web-lock-timeout',
                    setting: 'general.web-lock-timeout',
                    group: security,
                    render: () => <WebLockAutoLockRow />,
                  },
                ] satisfies RowDef[])
              : []),
          ] satisfies RowDef[])
        : []),
      {
        id: 'language',
        setting: 'general.language',
        group: input,
        render: () => <Language />,
      },
      {
        id: 'send-key',
        setting: 'general.send-key',
        description: sendKeyDescription(t, sendKey),
        group: input,
        render: () => <SendKey />,
      },
      {
        id: 'running-send',
        setting: 'general.running-send',
        group: input,
        render: () => <RunningSend />,
      },
      {
        id: 'new-session-list',
        setting: 'general.new-session-list',
        group: sessions,
        render: () => <NewSessionListChoice />,
      },
      {
        id: 'restore',
        setting: 'general.restore',
        group: sessions,
        render: () => (
          <GeneralSwitch field="restoreLastSession" label={t('general.restore.name')} />
        ),
      },
      {
        id: 'auto-resume-after-update',
        setting: 'general.auto-resume-after-update',
        group: sessions,
        render: () => (
          <GeneralSwitch
            field="autoResumeAfterUpdate"
            label={t('general.autoResumeAfterUpdate.name')}
          />
        ),
      },
      {
        id: 'confirm-quit',
        setting: 'general.confirm-quit',
        group: sessions,
        render: () => (
          <GeneralSwitch field="confirmQuitWhileRunning" label={t('general.confirmQuit.name')} />
        ),
      },
      {
        id: 'background',
        setting: 'general.background',
        group: sessions,
        render: () => (
          <GeneralSwitch
            field="background"
            label={t('general.background.name')}
            disabled={remoteOn}
          />
        ),
      },
      {
        id: 'outline-summaries',
        setting: 'general.outline-summaries',
        group: thread,
        render: () => <OutlineSummaries label={t('general.outlineSummaries.name')} />,
      },
      {
        id: 'prompt-cache-drop-notice',
        setting: 'general.prompt-cache-drop-notice',
        group: thread,
        render: () => <PromptCacheDropNotice label={t('general.promptCacheDropNotice.name')} />,
      },
      {
        id: 'thought-expand',
        setting: 'general.thought-expand',
        group: thread,
        render: () => <ThoughtExpandChoice label={t('general.thoughtExpand.name')} />,
      },
      {
        id: 'auto-expand-tools',
        setting: 'general.auto-expand-tools',
        group: thread,
        render: () => <AutoExpandToolsChoice label={t('general.autoExpandTools.name')} />,
      },
      {
        id: 'auto-expand-depth',
        setting: 'general.auto-expand-depth',
        description:
          autoExpandTools === 'none' ? t('general.autoExpandDepth.descriptionDisabled') : undefined,
        group: thread,
        render: () => <AutoExpandDepthChoice label={t('general.autoExpandDepth.name')} />,
      },
      {
        id: 'auto-collapse-after-turn',
        setting: 'general.auto-collapse-after-turn',
        group: thread,
        render: () => <AutoCollapseAfterTurn label={t('general.autoCollapseAfterTurn.name')} />,
      },
      {
        id: 'web-link-previews',
        setting: 'general.web-link-previews',
        group: thread,
        render: () => <WebLinkPreviews label={t('general.webLinkPreviews.name')} />,
      },
      {
        id: 'open-at-login',
        setting: 'general.open-at-login',
        description: openAtLoginDescription,
        group: startup,
        layout: 'bare',
        render: (text) => (
          <OpenAtLogin
            text={text}
            label={t('general.openAtLogin.name')}
            status={loginItem}
            onRefresh={refreshLoginItem}
          />
        ),
      },
      {
        id: 'tray-icon',
        setting: 'general.tray-icon',
        group: tray,
        render: () => <GeneralSwitch field="trayIcon" label={trayIconLabel} />,
      },
      {
        id: 'cloud',
        setting: 'general.cloud',
        group: cloud,
        layout: 'custom',
        render: () => <CloudSwitchRow />,
      },
      ...(!cloudOn
        ? ([
            {
              id: 'marketplace-catalog',
              setting: 'general.marketplace-catalog',
              group: cloud,
              layout: 'custom',
              render: () => <MarketplaceCatalogRow />,
            },
          ] as const)
        : []),
      {
        id: 'other-connections',
        setting: 'general.other-connections',
        group: cloud,
        layout: 'block',
        render: (text) => <OtherConnections text={text} />,
      },
    ],
  }
}

export function useConversationSection(): SectionDef {
  const { t } = useTranslation('settings')
  const board = group('board', t('conversation.groups.board'))
  const composer = group('composer', t('conversation.groups.composer'))
  const boardPlacement = useViewStore((s) => s.boardPlacement)
  const restorePromptOnCancel = useHostScope().useSettingsStore(
    (s) => s.settings.thread.restorePromptOnCancel ?? DEFAULT_SETTINGS.thread.restorePromptOnCancel,
  )
  return {
    id: 'conversation',
    title: t('sections.conversation'),
    description: t('pages.conversation'),
    icon: BubbleChatIcon,
    rows: [
      {
        id: 'board-placement',
        setting: 'conversation.board-placement',
        group: board,
        render: () => <BoardPlacement />,
      },
      {
        id: 'auto-hide-floating-board',
        setting: 'conversation.auto-hide-floating-board',
        description:
          boardPlacement === 'floating'
            ? undefined
            : t('conversation.autoHideFloatingBoard.descriptionDisabled'),
        group: board,
        render: () => (
          <AutoHideFloatingBoard
            label={t('conversation.autoHideFloatingBoard.name')}
            disabled={boardPlacement !== 'floating'}
          />
        ),
      },
      {
        id: 'new-session-board',
        setting: 'conversation.new-session-board',
        group: board,
        render: () => <NewSessionBoard />,
      },
      {
        id: 'guided-questions',
        setting: 'conversation.guided-questions',
        group: group('question', t('conversation.groups.question')),
        render: () => <GuidedQuestions label={t('conversation.guidedQuestions.name')} />,
      },
      {
        id: 'restore-prompt-on-cancel',
        setting: 'conversation.restore-prompt-on-cancel',
        group: composer,
        render: () => (
          <RestorePromptOnCancel label={t('conversation.restorePromptOnCancel.name')} />
        ),
      },
      {
        id: 'restore-attachments-on-cancel',
        setting: 'conversation.restore-attachments-on-cancel',
        description: restorePromptOnCancel
          ? undefined
          : t('conversation.restoreAttachmentsOnCancel.descriptionDisabled'),
        group: composer,
        render: () => (
          <RestoreAttachmentsOnCancel
            label={t('conversation.restoreAttachmentsOnCancel.name')}
            disabled={!restorePromptOnCancel}
          />
        ),
      },
      {
        id: 'prompt-cache-expiry-notice',
        setting: 'conversation.prompt-cache-expiry-notice',
        group: composer,
        render: () => (
          <PromptCacheExpiryNotice label={t('conversation.promptCacheExpiryNotice.name')} />
        ),
      },
      {
        id: 'auto-switch-account-on-limit',
        setting: 'conversation.auto-switch-account-on-limit',
        group: group('limits', t('conversation.groups.limits')),
        render: () => (
          <GeneralSwitch
            field="autoSwitchAccountOnLimit"
            label={t('conversation.autoSwitchAccountOnLimit.name')}
          />
        ),
      },
      {
        id: 'auto-archive-finished-bot-work',
        setting: 'conversation.auto-archive-finished-bot-work',
        group: group('archive', t('conversation.groups.archive')),
        render: () => (
          <GeneralSwitch
            field="autoArchiveFinishedBotWork"
            label={t('conversation.autoArchiveFinishedBotWork.name')}
          />
        ),
      },
      {
        id: 'auto-archive-finished-sessions',
        setting: 'conversation.auto-archive-finished-sessions',
        group: group('archive', t('conversation.groups.archive')),
        render: () => (
          <GeneralSwitch
            field="autoArchiveFinishedSessions"
            label={t('conversation.autoArchiveFinishedSessions.name')}
          />
        ),
      },
    ],
  }
}

export function useAppearanceSection(): SectionDef {
  const { t } = useTranslation('settings')
  const themeGroup = group('theme', t('appearance.groups.theme'))
  const scale = group('scale', t('appearance.groups.scale'))
  const fonts = group('fonts', t('appearance.groups.fonts'), {
    card: () => <FontsCard />,
  })
  const conversation = group('conversation', t('appearance.groups.conversation'))
  const windowGroup = group('window', t('appearance.groups.window'))
  const toolbar = group('toolbar', t('appearance.groups.toolbar'), {
    description: t(
      isMac && !isWeb ? 'appearance.toolbar.description' : 'appearance.toolbar.descriptionBand',
    ),
    card: (rows) => <ToolbarCard rows={rows} />,
  })
  const sidebar = group('sidebar', t('appearance.groups.sidebar'), {
    card: (rows) => <SidebarCard rows={rows} />,
  })
  const sidebarOrder = useHostScope().useSettingsStore((s) => s.settings.appearance.sidebarOrder)
  const sidebarStyle = useHostScope().useSettingsStore(
    (s) => s.settings.appearance.sidebarStyle ?? DEFAULT_SETTINGS.appearance.sidebarStyle,
  )
  const remoteDesktopAvailable = useRemoteDesktopAvailability().available
  const visibleSidebarOrder = remoteDesktopAvailable
    ? sidebarOrder
    : sidebarOrder.filter((page) => page !== 'remoteDesktop')
  const toolbarLeft = useHostScope().useSettingsStore((s) => s.settings.appearance.toolbarLeft)
  const toolbarRight = useHostScope().useSettingsStore((s) => s.settings.appearance.toolbarRight)
  const appIconDescription = t(
    isMac
      ? 'appearance.appIcon.description'
      : isWindows
        ? 'appearance.appIcon.descriptionWindows'
        : 'appearance.appIcon.descriptionLinux',
  )
  const trayIconGroupLabel = t(
    isMac
      ? 'appearance.groups.trayIconMac'
      : isWindows
        ? 'appearance.groups.trayIconWindows'
        : 'appearance.groups.trayIconLinux',
  )
  const trayIconDescription = t(
    isMac
      ? 'appearance.trayIcon.descriptionMac'
      : isWindows
        ? 'appearance.trayIcon.descriptionWindows'
        : 'appearance.trayIcon.descriptionLinux',
  )
  const zoomKeys = [formatShortcut('Mod+='), formatShortcut('Mod+-')] as const
  const zoomDescription = t('appearance.zoom.description', {
    zoomIn: zoomKeys[0],
    zoomOut: zoomKeys[1],
  })
  const alwaysOnTopShortcut = useFormattedShortcut('toggleAlwaysOnTop')
  const alwaysOnTopDescription = t('appearance.alwaysOnTop.description', {
    shortcut: alwaysOnTopShortcut,
  })
  return {
    id: 'appearance',
    title: t('sections.appearance'),
    description: t('pages.appearance'),
    icon: PaintBoardIcon,
    rows: [
      {
        id: 'theme',
        setting: 'appearance.theme',
        group: themeGroup,
        layout: 'custom',
        render: () => <ThemeRow />,
      },
      {
        id: 'color-mode',
        setting: 'appearance.color-mode',
        group: themeGroup,
        render: () => <ColorMode />,
      },
      {
        id: 'effort-style',
        setting: 'appearance.effort-style',
        group: group('model-picker', t('appearance.groups.modelPicker'), {
          description: t('appearance.effortStyle.description'),
          plain: true,
        }),
        layout: 'custom',
        render: () => <EffortStyleSection />,
      },
      {
        id: 'effort-glow',
        setting: 'appearance.effort-glow',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'app-icon',
        setting: 'appearance.app-icon',
        group: group('app-icon', t('appearance.groups.appIcon'), {
          description: appIconDescription,
          plain: true,
        }),
        layout: 'custom',
        render: () => <AppIconTiles />,
      },
      {
        id: 'mac-sync-app-bundle-icon',
        setting: 'appearance.mac-sync-app-bundle-icon',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'tray-icon-style',
        setting: 'appearance.tray-icon-style',
        group: group('tray-icon', trayIconGroupLabel, {
          description: trayIconDescription,
          plain: true,
        }),
        layout: 'custom',
        render: () => <TrayIconSection />,
      },
      {
        id: 'tray-icon-color',
        setting: 'appearance.tray-icon-color',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'zoom',
        setting: 'appearance.zoom',
        description: zoomDescription,
        group: scale,
        render: () => <Zoom />,
      },
      {
        id: 'text-size',
        setting: 'appearance.text-size',
        group: scale,
        layout: 'bare',
        render: (text) => <TextSize label={text} />,
      },
      {
        id: 'code-size',
        setting: 'appearance.code-size',
        group: scale,
        layout: 'bare',
        render: (text) => <CodeSize label={text} />,
      },
      ...USER_FONT_ROLES.flatMap<RowDef>((role) => [
        {
          id: `font-${role}`,
          setting: `appearance.font-${role}` as const,
          group: fonts,
          render: () => null,
        },
        {
          id: `font-${role}-cjk`,
          setting: `appearance.font-${role}-cjk` as const,
          group: fonts,
          render: () => null,
        },
      ]),
      {
        id: 'conversation-width',
        setting: 'appearance.conversation-width',
        group: conversation,
        render: () => <ConversationWidth />,
      },
      {
        id: 'code-block-wrap',
        setting: 'appearance.code-block-wrap',
        group: conversation,
        render: () => <CodeBlockWrap label={t('appearance.codeBlockWrap.name')} />,
      },
      {
        id: 'code-block-expand',
        setting: 'appearance.code-block-expand',
        group: conversation,
        render: () => <CodeBlockExpand label={t('appearance.codeBlockExpand.name')} />,
      },
      {
        id: 'always-on-top',
        setting: 'appearance.always-on-top',
        description: alwaysOnTopDescription,
        group: windowGroup,
        render: () => <AlwaysOnTop label={t('appearance.alwaysOnTop.name')} />,
      },
      // Drawn by the Toolbar card, which splits them into Left and Right sections.
      {
        id: toolbarRow('toggle'),
        setting: 'appearance.toolbar-toggle',
        group: toolbar,
        render: () => null,
      },
      {
        id: toolbarRow('history'),
        setting: 'appearance.toolbar-history',
        group: toolbar,
        render: () => null,
      },
      ...[...toolbarLeft, ...toolbarRight]
        .filter((item) => canCustomizeToolbarPin || item !== 'pin')
        .map((item) => ({
          id: toolbarRow(item),
          setting: `appearance.toolbar-${item}` as const,
          group: toolbar,
          render: () => null,
        })),
      {
        id: 'sidebar-style',
        setting: 'appearance.sidebar-style',
        group: sidebar,
        render: () => null,
      },
      {
        id: 'sidebar-hover',
        setting: 'appearance.sidebar-hover',
        description:
          sidebarStyle === 'activity'
            ? t('appearance.sidebarHover.descriptionActivity')
            : undefined,
        group: sidebar,
        render: () => <SidebarHover label={t('appearance.sidebarHover.name')} />,
      },
      {
        id: 'sidebar-auto-follow',
        setting: 'appearance.sidebar-auto-follow',
        group: sidebar,
        render: () => <SidebarAutoFollow label={t('appearance.sidebarAutoFollow.name')} />,
      },
      {
        id: 'sidebar-activity-time',
        setting: 'appearance.sidebar-activity-time',
        group: sidebar,
        render: () => <SidebarActivityTime label={t('appearance.sidebarActivityTime.name')} />,
      },
      {
        id: 'close-side-panel-with-last-tab',
        setting: 'appearance.close-side-panel-with-last-tab',
        group: sidebar,
        render: () => (
          <CloseSidePanelWithLastTab label={t('appearance.closeSidePanelWithLastTab.name')} />
        ),
      },
      {
        id: 'sidebar-pins',
        setting: 'appearance.sidebar-pins',
        group: sidebar,
        render: () => <SidebarPins label={t('appearance.sidebarPins.name')} />,
      },
      {
        id: 'sidebar-bots',
        setting: 'appearance.sidebar-bots',
        group: sidebar,
        render: () => <SidebarBots label={t('appearance.sidebarBots.name')} />,
      },
      // Drawn by the group's card, which puts them in the sidebar's order.
      ...visibleSidebarOrder.map((page) => ({
        id: pageRow(page),
        setting: `appearance.sidebar-${page}` as const,
        group: sidebar,
        render: () => null,
      })),
      {
        id: 'reduce-motion',
        setting: 'appearance.reduce-motion',
        group: group('motion', t('appearance.groups.motion')),
        render: () => <ReduceMotion />,
      },
    ],
  }
}

export function useNotificationsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const when = group('when', t('notifications.groups.when'))
  const how = group('how', t('notifications.groups.how'))
  const islandDescription = useIslandDescription()
  const channelRows = usePluginChannelRows()
  const rows: RowDef[] = [
    {
      id: 'preview',
      setting: 'notifications.preview',
      // The preview stands on the page with its test button, as a notification would.
      group: group('preview', t('notifications.groups.preview'), {
        unlabeled: true,
        plain: true,
        note: (
          <>
            <GroupNote>{t(isWeb ? 'notifications.footerWeb' : 'notifications.footer')}</GroupNote>
            {isWeb && <WebNotificationsNote />}
          </>
        ),
      }),
      layout: 'custom',
      render: () => <NotificationPreview />,
    },
    {
      id: 'permission',
      setting: 'notifications.permission',
      group: when,
      render: () => (
        <NotificationSwitch field="permission" label={t('notifications.permission.name')} />
      ),
    },
    {
      id: 'turn-ended',
      setting: 'notifications.turn-ended',
      group: when,
      render: () => (
        <NotificationSwitch field="turnEnded" label={t('notifications.turnEnded.name')} />
      ),
    },
    {
      id: 'routines',
      setting: 'notifications.routines',
      group: when,
      render: () => (
        <NotificationSwitch field="routines" label={t('notifications.routines.name')} />
      ),
    },
    {
      id: 'error',
      setting: 'notifications.error',
      group: when,
      render: () => <NotificationSwitch field="error" label={t('notifications.error.name')} />,
    },
    {
      id: 'bot-work',
      setting: 'notifications.bot-work',
      group: when,
      render: () => <NotificationSwitch field="botWork" label={t('notifications.botWork.name')} />,
    },
    // Kettu's own update and the agents' plan limits are the desktop app's to say.
    ...(isWeb
      ? []
      : [
          {
            id: 'updates',
            setting: 'notifications.updates' as const,
            group: when,
            render: () => (
              <NotificationSwitch field="updates" label={t('notifications.updates.name')} />
            ),
          },
          {
            id: 'plan-limits',
            setting: 'notifications.plan-limits' as const,
            group: when,
            render: () => (
              <NotificationSwitch field="planLimits" label={t('notifications.planLimits.name')} />
            ),
          },
        ]),
    {
      id: 'sound',
      setting: 'notifications.sound',
      group: how,
      layout: 'block',
      render: (text) => <NotificationSoundRow text={text} />,
    },
  ]
  // 灵动岛仅在 macOS 桌面端显示，统一收口为指向 Marketplace 单一家园的克制状态行。
  if (isMac && !isWeb) {
    rows.push({
      id: 'island',
      setting: 'notifications.island',
      group: how,
      description: islandDescription,
      layout: 'custom',
      render: () => <IslandManageRow />,
    })
  }
  // Linux desktops differ in how they show a count, so the row is left out there.
  if (platform !== 'linux') {
    const name = isMac ? t('notifications.badge.nameDock') : t('notifications.badge.nameTaskbar')
    rows.push({
      id: 'badge',
      setting: 'notifications.badge',
      group: how,
      render: () => <NotificationSwitch field="badge" label={name} />,
    })
  }
  rows.push(...channelRows)
  return {
    id: 'notifications',
    title: t('sections.notifications'),
    description: t('pages.notifications', onHost),
    icon: Notification01Icon,
    rows,
  }
}

export function useAccountSection(): SectionDef {
  const { t } = useTranslation('settings')
  const status = useAccountStore((s) => s.status)
  const signedIn = status?.state === 'signed-in' ? status : null
  const card = group('account', t('account.name'), {
    unlabeled: true,
    note: signedIn?.plainText && <GroupNote>{t('account.plainText')}</GroupNote>,
  })
  const rows: RowDef[] = [
    {
      id: 'account',
      setting: 'account.account',
      // Not the email, which search results would show past Hide account.
      description: signedIn ? null : undefined,
      group: card,
      layout: 'custom',
      render: () => <AccountRow />,
    },
  ]
  const plan = signedIn?.plan
  const usage = signedIn?.usage
  if (plan) {
    rows.push({
      id: 'plan',
      setting: 'account.plan',
      group: card,
      render: () => <PlanName plan={plan} />,
    })
  }
  if (plan && usage) {
    rows.push(
      {
        id: 'devices',
        setting: 'account.devices',
        group: card,
        render: () => <DeviceUsage plan={plan} usage={usage} />,
      },
      {
        id: 'storage',
        setting: 'account.storage',
        group: card,
        render: () => <StorageUsage plan={plan} usage={usage} />,
      },
    )
  }
  const points = signedIn?.points
  if (signedIn && points != null) {
    rows.push({
      id: 'points',
      setting: 'account.points',
      group: card,
      render: () => <PointsBalance points={points} url={signedIn.pointsUrl} />,
    })
  }
  if (signedIn && signedIn.subscription !== 'none') {
    rows.push({
      id: 'subscription',
      setting: 'account.subscription',
      group: card,
      render: () => <SubscriptionState status={signedIn.subscription} />,
    })
  }
  return {
    id: 'account',
    title: t('sections.account'),
    description: t('pages.account'),
    icon: UserCircleIcon,
    rows,
    footer: <AccountNote />,
  }
}

export function useUsageSection(): SectionDef {
  const { t } = useTranslation('usage')
  const onHost = useHostContext()
  const { hostId, useAgentsStore, useSettingsStore, useUsageStore } = useHostScope()
  const fromComputer = useSettingsStore((s) => s.settings.usage.fromComputer)
  // Strings only: the status is a new object at every step of a scan.
  const logIds = useUsageStore(useShallow((s) => (s.status?.logs ?? []).map((log) => log.agentId)))
  const logPlaces = useUsageStore(
    useShallow((s) => (s.status?.logs ?? []).map((log) => log.locations.join(' '))),
  )
  const logLiveNames = useAgentsStore(useShallow((s) => logIds.map((id) => s.byId[id]?.name ?? '')))
  const sources = group('sources', t('settings.groups.sources'))
  const rows: RowDef[] = [
    {
      id: 'from-computer',
      setting: 'usage.from-computer',
      params: onHost,
      group: sources,
      render: () => <FromComputer />,
    },
  ]
  if (fromComputer) {
    const logGroup = group('logs', t('settings.groups.logs'), {
      count: logIds.length,
      actions: <SyncLogs />,
    })
    rows.push(
      ...logIds.map((agentId, i): RowDef => ({
        id: `logs-${agentId}`,
        setting: 'usage.logs',
        item: {
          name: logLiveNames[i] || agentName(agentId, hostId),
          description: logPlaces[i] ?? '',
        },
        group: logGroup,
        layout: 'custom',
        render: () => <LogRow agentId={agentId} />,
      })),
    )
  }
  const display = group('display', t('settings.groups.display'))
  rows.push(
    {
      id: 'sidebar',
      setting: 'usage.sidebar',
      group: display,
      render: () => <SidebarEnd />,
    },
    {
      id: 'indicators',
      setting: 'usage.indicators',
      group: display,
      render: () => <UsageIndicatorsChoice />,
    },
    {
      id: 'token-unit',
      setting: 'usage.token-unit',
      group: display,
      render: () => <TokenUnitChoice />,
    },
    {
      id: 'clear-record',
      setting: 'usage.clear-record',
      group: group('danger', t('settings.groups.danger')),
      render: () => <ClearRecord />,
    },
  )
  return {
    id: 'usage',
    title: t('settings.title'),
    description: t('settings.description'),
    icon: PieChartIcon,
    rows,
  }
}

export function useAgentsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const { useAgentsStore, useSettingsStore } = useHostScope()
  const sessionTitles = useSettingsStore(
    (s) => s.settings.general.sessionTitles ?? DEFAULT_SETTINGS.general.sessionTitles,
  )
  const agentMetaKey = useAgentsStore((s) =>
    sortAgentsForSettingsList(usableAgents(s.order, s.byId))
      .map(
        (status) =>
          `${status.id}\0${status.name}\0${status.account?.label ?? ''}\0${status.harnessName} ${
            status.account?.kind === 'none' ? '' : (status.account?.email ?? '')
          }`,
      )
      .join('\n'),
  )
  const idleRows = useIdleSessionRows()
  const startedRows = useStartedSessionRows()
  const workflowRows = useWorkflowRows()
  const botRows = useBotSettingsRows()
  const userCommandsRolesRows = useUserCommandsRolesRows()

  return useMemo(() => {
    const agentMeta = agentMetaKey
      ? agentMetaKey.split('\n').map((line) => {
          const [id, name, accountLabel, keywords] = line.split('\0')
          return {
            id: id as AgentId,
            name: name ?? '',
            accountLabel: accountLabel ?? '',
            keywords: keywords ?? '',
          }
        })
      : []
    const sessions = group('sessions', t('agents.groups.sessions'))
    const localizeUpstreamTitles = localizeUpstreamTitlesState({ sessionTitles })
    const sessionRows: RowDef[] = orderAgentSessionRows<RowDef>({
      'default-agent': {
        id: 'default-agent',
        setting: 'general.default-agent',
        group: sessions,
        layout: 'block',
        render: (text) => <DefaultAgent text={text} />,
      },
      'session-titles': {
        id: 'session-titles',
        setting: 'general.session-titles',
        group: sessions,
        render: () => (
          <GeneralSwitch field="sessionTitles" label={t('general.sessionTitles.name')} />
        ),
      },
      'localize-upstream-titles': {
        id: 'localize-upstream-titles',
        setting: 'general.localize-upstream-titles',
        description: localizeUpstreamTitles.descriptionKey
          ? t(localizeUpstreamTitles.descriptionKey)
          : undefined,
        group: sessions,
        render: () => (
          <GeneralSwitch
            field="localizeUpstreamTitles"
            label={t('general.localizeUpstreamTitles.name')}
            disabled={localizeUpstreamTitles.disabled}
          />
        ),
      },
      'continue-after-limit': {
        id: 'continue-after-limit',
        setting: 'general.continue-after-limit',
        group: sessions,
        render: () => (
          <GeneralSwitch field="continueAfterLimit" label={t('general.continueAfterLimit.name')} />
        ),
      },
      'prompt-suggestions': {
        id: 'prompt-suggestions',
        setting: 'general.prompt-suggestions',
        group: sessions,
        render: () => (
          <GeneralSwitch field="promptSuggestions" label={t('general.promptSuggestions.name')} />
        ),
      },
      'strict-permissions': {
        id: 'strict-permissions',
        setting: 'general.strict-permissions',
        group: sessions,
        render: () => (
          <GeneralSwitch field="strictPermissions" label={t('general.strictPermissions.name')} />
        ),
      },
      'agent-passwords': {
        id: 'agent-passwords',
        setting: 'general.agent-passwords',
        group: sessions,
        render: () => (
          <GeneralSwitch field="agentPasswords" label={t('general.agentPasswords.name')} />
        ),
      },
      'light-model': {
        id: 'light-model',
        setting: 'general.light-model',
        group: sessions,
        render: () => <LightModelChoice label={t('general.lightModel.name')} />,
      },
      'session-title-constraints': {
        id: 'session-title-constraints',
        setting: 'general.session-title-constraints',
        group: sessions,
        layout: 'block',
        render: (text) => (
          <SessionTitleConstraintsField
            text={text}
            label={t('general.sessionTitleConstraints.name')}
          />
        ),
      },
      'thinking-translation-model': {
        id: 'thinking-translation-model',
        setting: 'general.thinking-translation-model',
        group: sessions,
        render: () => (
          <ThinkingTranslationModelChoice label={t('general.thinkingTranslationModel.name')} />
        ),
      },
    })
    // The footer goes under the list, so the workflow groups after it keep their own notes.
    const list: GroupDef =
      agentMeta.length === 0
        ? {
            id: 'agents',
            label: t('agents.groups.list', onHost),
            actions: <AgentsGroupActions />,
            unlabeled: true,
            note: <AgentsFooter />,
          }
        : {
            id: 'agents',
            label: t('agents.groups.list', onHost),
            count: agentMeta.length,
            description: t('agents.order.caption'),
            actions: <AgentsGroupActions />,
            card: (rows) => <AgentsSortableCard rows={rows} />,
            note: <AgentsFooter />,
          }
    const row = (item: (typeof agentMeta)[number]): RowDef => ({
      id: item.id,
      setting: 'agents.agents',
      item: {
        name: item.name,
        ...(item.accountLabel ? { description: item.accountLabel } : {}),
        keywords: item.keywords,
      },
      group: list,
      layout: 'custom',
      render: () => <AgentListItemById agentId={item.id} />,
      open: () => openAgentSettings(item.id),
    })
    return {
      id: 'agents',
      title: t('sections.agents'),
      description: t('pages.agents', onHost),
      icon: AiBrain01Icon,
      rows: [
        ...(agentMeta.length === 0
          ? ([
              {
                id: 'no-agents',
                setting: 'agents.agents',
                item: { name: t('agents.empty.title'), keywords: t('agents.empty.keywords') },
                group: list,
                layout: 'custom' as const,
                render: () => <NoAgents />,
              },
            ] satisfies RowDef[])
          : ([
              ...agentMeta.map(row),
              {
                // Search still finds it; the list's head carries the one Add agent.
                id: 'add-agent',
                setting: 'agents.add-agent',
                group: list,
                searchOnly: true,
                layout: 'custom' as const,
                render: () => null,
              },
              {
                id: 'agent-order',
                setting: 'agents.order',
                group: list,
                searchOnly: true,
                layout: 'custom' as const,
                render: () => null,
              },
            ] satisfies RowDef[])),
        ...sessionRows,
        ...idleRows,
        ...startedRows,
        ...workflowRows,
        ...botRows,
        ...userCommandsRolesRows,
      ],
      itemPage: (agentId) => <AgentPage agentId={agentId as AgentId} />,
    }
  }, [
    agentMetaKey,
    t,
    onHost,
    sessionTitles,
    idleRows,
    startedRows,
    workflowRows,
    botRows,
    userCommandsRolesRows,
  ])
}

export function useHarnessesSection(): SectionDef {
  const { t, i18n } = useTranslation('settings')
  const locale = i18n.resolvedLanguage ?? i18n.language
  const { hostId, useAgentsStore } = useHostScope()
  const onHarnessesSection = useViewStore(
    (s) => s.settings.open && s.settings.section === 'harnesses',
  )
  const resetKey = onHarnessesSection ? `harnesses@${hostId ?? ''}` : null
  const [missingQuery, setMissingQuery] = useState('')
  const [prevResetKey, setPrevResetKey] = useState(resetKey)
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey)
    if (missingQuery !== '') setMissingQuery('')
  }
  const harnessMetaKey = useAgentsStore((s) =>
    harnessStatuses(s.order, s.byId)
      .map(
        (h) =>
          `${h.harnessId}\0${h.harnessName}\0${isHarnessInstalled(h) ? '1' : '0'}\0${
            h.update || h.cli?.update ? '1' : '0'
          }`,
      )
      .join('\n'),
  )
  const environment = useAgentsStore((s) => s.environment)

  return useMemo(() => {
    const items = harnessMetaKey
      ? harnessMetaKey.split('\n').map((line) => {
          const [harnessId, harnessName, installedFlag, updateFlag] = line.split('\0')
          return {
            harnessId: harnessId as HarnessId,
            harnessName: harnessName ?? '',
            installed: installedFlag === '1',
            hasUpdate: updateFlag === '1',
          }
        })
      : []
    const installed = sortHarnessesByName(
      items.filter((h) => h.installed),
      locale,
    )
    const missing = sortHarnessesByName(
      items.filter((h) => !h.installed),
      locale,
    )
    const trimmedQuery = missingQuery.trim()
    const filteringMissing = trimmedQuery.length > 0
    const matchedMissing = filteringMissing
      ? missing.filter((h) => matchesHarnessQuery(h, trimmedQuery))
      : missing
    const matchedMissingIds = new Set(matchedMissing.map((h) => h.harnessId))
    const groups = {
      installed: {
        id: 'installed',
        label: t('harnesses.groups.installed'),
        count: installed.length,
        actions: <HarnessGroupActions />,
      },
      missing: {
        id: 'missing',
        label: t('harnesses.groups.notInstalled'),
        count: filteringMissing ? `${matchedMissing.length} / ${missing.length}` : missing.length,
        actions: <HarnessMissingSearch value={missingQuery} onChange={setMissingQuery} />,
      },
    }
    const row = (item: (typeof items)[number], grp: GroupDef): RowDef => ({
      id: item.harnessId,
      setting: 'harnesses.installed',
      item: { name: item.harnessName },
      group: grp,
      layout: 'custom',
      render: () => <HarnessListItemById harnessId={item.harnessId} />,
      open: () => openHarnessSettings(item.harnessId),
    })
    // Filtered-out harnesses stay in section.rows as searchOnly so global Settings search still finds them.
    const missingRows: RowDef[] = missing.map((h) =>
      matchedMissingIds.has(h.harnessId)
        ? row(h, groups.missing)
        : { ...row(h, groups.missing), searchOnly: true, render: () => null },
    )
    if (missing.length > 0 && matchedMissing.length === 0) {
      missingRows.push({
        id: 'missing-no-matches',
        setting: 'harnesses.installed',
        unsearched: true,
        group: groups.missing,
        layout: 'custom',
        render: () => <p className="ui-ss-empty">{t('harnesses.noMatches')}</p>,
      })
    }
    const updates = items.filter((h) => h.hasUpdate)
    return {
      id: 'harnesses',
      title: t('sections.harnesses'),
      description: t('pages.harnesses'),
      icon: PackageIcon,
      rows: [
        ...installed.map((h) => row(h, groups.installed)),
        ...missingRows,
        {
          id: 'environment',
          setting: 'harnesses.environment',
          description: environmentText(t, environment),
          searchOnly: true,
          render: () => null,
        },
      ],
      footer: <HarnessesFooter />,
      itemPage: (harnessId) => <HarnessPage harnessId={harnessId as HarnessId} />,
      mark:
        updates.length > 0
          ? t('agents.update.mark', { names: updates.map((h) => h.harnessName).join(', ') })
          : undefined,
    }
  }, [harnessMetaKey, environment, locale, missingQuery, t])
}

export function useTerminalSection(): SectionDef {
  const { t } = useTranslation('settings')
  const hostIsWindows = useHostPlatform() === 'win32'
  const rows: RowDef[] = [
    {
      id: 'shell',
      setting: 'terminal.shell',
      description: hostIsWindows
        ? t('terminal.shell.descriptionWindows')
        : t('terminal.shell.description'),
      group: group('shell', t('terminal.groups.shell')),
      render: () => <ShellPicker />,
    },
    {
      id: 'font-family',
      setting: 'terminal.font-family',
      group: group('display', t('terminal.groups.display')),
      render: () => <FontFamily label={t('terminal.fontFamily.name')} />,
    },
    {
      id: 'font-size',
      setting: 'terminal.font-size',
      group: group('display', t('terminal.groups.display')),
      // The preview closes the group, with no line under it.
      layout: 'bare',
      render: (text) => <FontSize label={text} />,
    },
  ]
  if (!isMac) {
    rows.push({
      id: 'ctrl-copy-paste',
      setting: 'terminal.ctrl-copy-paste',
      group: group('shortcuts', t('terminal.groups.shortcuts')),
      render: () => <TerminalCtrlCopyPaste label={t('terminal.ctrlCopyPaste.name')} />,
    })
  }
  return {
    id: 'terminal',
    title: t('sections.terminal'),
    description: t('pages.terminal'),
    icon: ComputerTerminal01Icon,
    rows,
  }
}

export function useGitSection(): SectionDef {
  const { t } = useTranslation('settings')
  const tools = group('tools', t('git.groups.tools'))
  const worktrees = group('worktrees', t('git.groups.worktrees'))
  return {
    id: 'git',
    title: t('sections.git'),
    description: t('pages.git'),
    icon: GitBranchIcon,
    rows: [
      {
        id: 'git',
        setting: 'git.git',
        group: tools,
        render: () => <GitTool />,
      },
      {
        id: 'gh',
        setting: 'git.gh',
        group: tools,
        render: () => <GhTool />,
      },
      {
        id: 'fetch',
        setting: 'git.fetch',
        group: group('sync', t('git.groups.sync')),
        render: () => <BackgroundFetch />,
      },
      {
        id: 'new-session-workspace',
        setting: 'git.new-session-workspace',
        group: worktrees,
        render: () => <NewSessionWorkspaceChoice />,
      },
      {
        id: 'worktree-root',
        setting: 'git.worktree-root',
        group: worktrees,
        render: () => <WorktreeLocation />,
      },
      {
        id: 'autofix-max-failures',
        setting: 'git.autofix-max-failures',
        group: group('autofix', t('git.groups.autofix')),
        render: () => <AutoFixMaxFailures />,
      },
    ],
  }
}

export function useBrowserSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { sites, error, remove, reload } = useAllowedSites()
  const remembered = useSettingsStore((s) => Object.keys(s.settings.thread.alwaysOpenIn).length)
  const allowed = group('allowed-sites', t('browser.groups.allowedSites'), {
    count: sites?.length,
    note: (
      <>
        {error && sites !== null && <GroupNote>{error}</GroupNote>}
        <GroupNote>{t('browser.allowedSites.note')}</GroupNote>
      </>
    ),
  })
  const links = group('links-from-agents', t('browser.groups.links'))
  const engineGroup = group('engine', t('browser.groups.engine'))
  const externalSafetyGroup = group('external-safety', t('browser.groups.externalSafety'))
  const networkGroup = group('network', t('browser.groups.network'))
  const engineRows: RowDef[] = isWeb
    ? []
    : [
        {
          id: 'default-engine',
          setting: 'browser.default-engine',
          group: engineGroup,
          render: () => <BrowserDefaultEngine label={t('browser.engine.defaultName')} />,
        },
        {
          id: 'external-connection',
          setting: 'browser.external-connection',
          group: engineGroup,
          layout: 'custom',
          render: () => <BrowserExternalConnectionRow />,
        },
        {
          id: 'isolate-tabs',
          setting: 'browser.isolate-tabs',
          group: externalSafetyGroup,
          render: () => <BrowserIsolateTabs label={t('browser.externalSafety.isolateTabs.name')} />,
        },
        {
          id: 'idle-detach',
          setting: 'browser.idle-detach',
          group: externalSafetyGroup,
          render: () => <BrowserIdleDetach label={t('browser.externalSafety.idleDetach.name')} />,
        },
        {
          id: 'proxy',
          setting: 'browser.proxy',
          description: t('browser.proxy.description'),
          group: networkGroup,
          layout: 'block',
          render: (text) => <BrowserProxyRow label={text} />,
        },
      ]
  const brought = useBroughtSites()
  const [allBrought, setAllBrought] = useState(false)
  const signIns = group('sign-ins', t('browser.groups.signIns'))
  const shownBrought = allBrought ? (brought ?? []) : (brought ?? []).slice(0, BROUGHT_SHOWN)
  // Kettu's browser, which sign-ins are brought into, runs in the desktop app alone.
  const signInRows: RowDef[] = isWeb
    ? []
    : [
        {
          id: 'bring-sign-ins',
          setting: 'browser.bring-sign-ins',
          group: signIns,
          layout: 'custom',
          render: () => <BringSignInsRow />,
        },
        ...shownBrought.map((site): RowDef => ({
          id: `brought-${site.site}`,
          setting: 'browser.brought-sites',
          item: { name: site.site },
          group: signIns,
          layout: 'custom',
          render: () => <BroughtSiteRow site={site} />,
        })),
        ...((brought?.length ?? 0) > BROUGHT_SHOWN
          ? [
              {
                id: 'brought-more',
                setting: 'browser.brought-sites',
                item: { name: t('browser.signIns.showAll', { count: brought!.length }) },
                group: signIns,
                layout: 'custom',
                render: () => (
                  <BroughtMoreRow
                    count={brought!.length}
                    all={allBrought}
                    onToggle={() => setAllBrought((all) => !all)}
                  />
                ),
              } satisfies RowDef,
            ]
          : []),
      ]
  const rows: RowDef[] = [
    ...engineRows,
    ...signInRows,
    {
      id: 'open-links-in',
      setting: 'browser.open-links-in',
      description: t('browser.openLinksIn.description', { mod: formatShortcut('Mod') }),
      group: links,
      render: () => <OpenLinksIn label={t('browser.openLinksIn.name')} />,
    },
    {
      id: 'confirm-links',
      setting: 'browser.confirm-links',
      group: links,
      render: () => <ConfirmLinks label={t('browser.confirmLinks.name')} />,
    },
    // Shown once the "Open link?" dialog has remembered a site: there is nothing to manage before.
    ...(remembered > 0
      ? [
          {
            id: 'remembered-sites',
            setting: 'browser.remembered-sites',
            group: links,
            layout: 'block',
            render: (text) => <RememberedSitesList label={text} />,
          } satisfies RowDef,
        ]
      : []),
    {
      id: 'clear-data',
      setting: 'browser.clear-data',
      group: group('site-data', t('browser.groups.siteData')),
      render: () => <ClearBrowsingData />,
    },
    {
      id: 'allowed-sites',
      setting: 'browser.allowed-sites',
      searchOnly: !!sites?.length,
      group: allowed,
      layout: 'custom',
      render: () => (
        <AllowedSitesState
          loading={sites === null && error === null}
          error={sites === null ? error : null}
          onRetry={reload}
        />
      ),
    },
    // The web client has no built-in browser, so no sites it allows.
    ...(isWeb ? [] : (sites ?? [])).map((site): RowDef => ({
      id: `site-${site.origin}`,
      setting: 'browser.allowed-sites',
      item: { name: originLabel(site.origin) },
      group: allowed,
      layout: 'custom',
      render: () => <AllowedSiteRow site={site} onRemove={() => remove(site.origin)} />,
    })),
  ]
  const extUpdateStatus = useBrowserExtensionUpdatesStore((s) => s.status)
  const extOffer = !isWeb ? deriveBrowserExtensionUpdateOffer(extUpdateStatus) : null
  return {
    id: 'browser',
    title: t('sections.browser'),
    // The web client shows only the links rows: the built-in browser runs in the desktop app.
    description: isWeb ? t('pages.browserWeb') : t('pages.browser'),
    icon: Globe02Icon,
    ...(extOffer
      ? {
          mark: t('browser.engine.extensionUpdateNavHint', { version: extOffer.version }),
          markTone: 'info' as const,
        }
      : {}),
    rows,
  }
}

export function useUpdatesSection(): SectionDef {
  const { t } = useTranslation(['settings', 'updates'])
  const statusKind = useUpdatesStore((s) => s.status?.state.kind ?? null)
  const fleet = useFleetCombinedView()
  const extUpdateStatus = useBrowserExtensionUpdatesStore((s) => s.status)
  const hasExtUpdate = !isWeb && deriveBrowserExtensionUpdateOffer(extUpdateStatus) !== null
  const updatable = useHostHas('updates')
  const githubOnly = useGitHubOnly()
  const cloudOffHere = useCloudOffHere()
  const onHost = useHostContext()

  const attentionCount = !isWeb
    ? fleet.combined.totalAttention +
      fleet.harnesses.counts.manual +
      fleet.summary.skippedNodes.filter(
        (n) => isActionableManualSkipReason(n.skipReason) && n.targetVersion,
      ).length
    : 0
  const availableCount = !isWeb
    ? fleet.combined.totalTriggerable + (hasExtUpdate ? 1 : 0)
    : statusKind === 'available' || statusKind === 'ready'
      ? 1
      : 0

  return useMemo(() => {
    const badge =
      attentionCount > 0 ? attentionCount : availableCount > 0 ? availableCount : undefined
    const badgeTone: 'attention' | 'info' | undefined =
      attentionCount > 0 ? 'attention' : availableCount > 0 ? 'info' : undefined

    const overview = group('updates-overview', t('settings:about.groups.updates'), {
      unlabeled: true,
      plain: true,
    })
    const preferences = group('updates-preferences', t('settings:about.groups.preferences'))

    return {
      id: 'updates',
      title: t('settings:sections.updates'),
      description: t('settings:pages.updates', onHost),
      icon: RefreshIcon,
      hero: <UpdatesHero />,
      ...(badge !== undefined ? { badge, badgeTone } : {}),
      ...(badge !== undefined
        ? {
            mark:
              attentionCount > 0
                ? t('settings:about.updates.summaryAttention', { count: attentionCount })
                : t('settings:about.updates.summaryAvailable', { count: availableCount }),
          }
        : {}),
      rows: [
        {
          id: 'update',
          setting: 'about.update',
          group: overview,
          layout: 'custom',
          render: () => <UpdatesOverview />,
        },
        ...(updatable === false || statusKind === 'off'
          ? []
          : ([
              {
                id: 'channel',
                setting: 'about.channel',
                group: preferences,
                layout: 'block',
                render: () => <ReleaseChannelRow />,
              },
              {
                id: 'automatic',
                setting: 'about.automatic',
                group: preferences,
                render: () => <AutomaticUpdates />,
              },
              {
                id: 'source',
                setting: 'about.source',
                description: cloudOffHere
                  ? t('settings:about.source.local')
                  : githubOnly
                    ? t('settings:about.source.githubDetail')
                    : t('settings:about.source.autoDetail'),
                group: preferences,
                render: () => <DownloadSource />,
              },
            ] satisfies RowDef[])),
        {
          id: 'auto-update-safe-extensions',
          setting: 'about.auto-update-safe-extensions',
          group: preferences,
          render: () => <AutoUpdateSafeExtensions />,
        },
      ],
    }
  }, [attentionCount, availableCount, updatable, statusKind, cloudOffHere, githubOnly, onHost, t])
}

export function useAboutSection(): SectionDef {
  const { t } = useTranslation('settings')
  const info = useAppInfo()
  return useMemo(() => {
    const web = group('web', t('about.groups.web'))
    const updates = group('updates', t('about.groups.updates'))
    const contact = group('contact', t('about.groups.contact'))
    return {
      id: 'about',
      title: t('sections.about'),
      description: t('pages.about'),
      icon: InformationCircleIcon,
      hero: <AboutHero info={info} />,
      rows: [
        ...(isWeb
          ? ([
              {
                id: 'web-cache',
                setting: 'about.web-cache',
                group: web,
                render: () => <RefreshWebCache />,
              },
            ] satisfies RowDef[])
          : []),
        {
          id: 'about-updates-summary',
          setting: 'about.update',
          group: updates,
          layout: 'block',
          unsearched: true,
          render: () => <AboutUpdatesSummaryRow />,
        },
        { id: 'issues', setting: 'about.issues', group: contact, render: () => <NewIssue /> },
        {
          id: 'email',
          setting: 'about.email',
          rich: <ContactEmailText />,
          group: contact,
          render: () => <CopyContactEmail />,
        },
        { id: 'x', setting: 'about.x', group: contact, render: () => <FollowOnX /> },
        { id: 'wechat', setting: 'about.wechat', group: contact, render: () => <JoinWeChat /> },
        {
          id: 'github',
          setting: 'about.github',
          searchOnly: true,
          render: () => null,
        },
      ],
    }
  }, [info, t])
}

export function useArchivedSection(): SectionDef {
  const { t } = useTranslation('settings')
  return {
    id: 'archived',
    title: t('sections.archived'),
    description: t('pages.archived'),
    icon: Archive01Icon,
    rows: [
      {
        id: 'archived',
        setting: 'archived.sessions',
        searchOnly: true,
        render: () => null,
      },
    ],
    footer: <ArchivedSection />,
  }
}

/**
 * Settings > Hosts in the web client, which reaches only the host that served its page: that host,
 * this browser's name on it, and forgetting it here.
 */
function useWebHostsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const host = useWebHostStore((s) => s.host)
  const relayNodes = useWebHostStore((s) => s.relayNodes)
  const setRelayPreference = useWebHostStore((s) => s.setRelayPreference)
  const measureRelays = useWebHostStore((s) => s.measureRelays)
  const name = host?.name ?? ''
  const online = host?.connection.state === 'online'
  const showRelayNodes = isHosted && relayNodes !== null && relayNodes.official.length > 0
  const relayNodesGroup = showRelayNodes
    ? group('relay-nodes', t('hosts.relayNodes.groupWeb'), {
        note: <GroupNote>{t('hosts.relayNodes.note')}</GroupNote>,
      })
    : null
  return {
    id: 'hosts',
    title: t('sections.hosts'),
    description: t('pages.hostsWeb'),
    icon: ServerStack02Icon,
    rows: [
      {
        id: 'hosts',
        setting: 'hosts.hosts',
        description: t('pages.hostsWeb'),
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'host',
        setting: 'hosts.web-host',
        item: {
          name: name || t('sections.hosts'),
          ...(host ? { description: webHostLine(t, host) } : {}),
        },
        group: group('host', t('sections.hosts'), { unlabeled: true }),
        layout: 'custom',
        render: () => (host ? <WebHostRow host={host} /> : <HostsLoading />),
      },
      ...(showRelayNodes && relayNodesGroup
        ? ([
            {
              id: 'relay-nodes',
              setting: 'hosts.relay-nodes',
              group: relayNodesGroup,
              layout: 'custom' as const,
              render: () => (
                <ClientRelayNodesSummary
                  nodes={relayNodes}
                  onSelect={(next) => {
                    setRelayPreference?.(next)
                  }}
                  onMeasure={measureRelays ?? undefined}
                />
              ),
            },
          ] satisfies RowDef[])
        : []),
      {
        id: 'device-name',
        setting: 'hosts.device-name',
        description: online
          ? t('hosts.web.nameDescription', { name })
          : t('hosts.web.nameOffline', { name }),
        group: group('self', t('hosts.web.self', { name })),
        render: () => <BrowserNameField />,
      },
      {
        id: 'forget',
        setting: 'hosts.forget',
        params: { name },
        group: group('forget', t('hosts.web.forget.name', { name }), { unlabeled: true }),
        render: () => <ForgetHost />,
      },
      ...(isHosted || isRelayPage
        ? ([
            {
              id: 'others',
              setting: 'hosts.others',
              description: t(
                isRelayPage ? 'hosts.web.others.descriptionRelay' : 'hosts.web.others.description',
                { name },
              ),
              group: group('others', t('hosts.web.others.name')),
              layout: 'custom' as const,
              render: () => <OtherWebHosts />,
            },
          ] satisfies RowDef[])
        : []),
    ],
  }
}

/** Settings > Hosts: the hosts this computer connects to, or in a browser the one it does. */
export function useHostsSection(): SectionDef {
  const desktop = useDesktopHostsSection()
  const web = useWebHostsSection()
  return isWeb ? web : desktop
}

function useDesktopHostsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'remote')
  const hostsMetaKey = useHostsStore((s) => {
    const st = s.status
    if (!st) return ''
    const origin = mainRelayOrigin(st.relayNodes)
    const hostsPart =
      st.hosts === null
        ? 'NULL'
        : st.hosts
            .map(
              (h) =>
                `${h.id}\x1f${hostDisplayName(h)}\x1f${hostLine(t, h, origin, st.relayNodes)}\x1f${h.ssh ? '1' : '0'}`,
            )
            .join('\x1e')
    return [
      st.self.name,
      st.self.systemName ?? '',
      st.self.version ?? '',
      String(st.otherAccount ?? 0),
      st.relayNodes && st.relayNodes.official.length > 0 ? '1' : '0',
      hostsPart,
    ].join('\0')
  })
  const discovered = useDiscoveredHosts(active)
  const cloudOff = useCloudOff()
  const ownRelayActive = useSettingsStore((s) =>
    s.settings.remote.ownRelays.length > 0
      ? s.settings.remote.ownRelays.some((entry) => entry.enabled)
      : s.settings.remote.ownRelayEnabled && s.settings.remote.ownRelay !== null,
  )
  const workspaceCount = useSettingsStore((s) => s.settings.hostWorkspaces.length)
  // 仅在切到电脑设置页时读取主机列表与发现列表，避免打开设置即触发系统硬件探测。
  useEffect(() => {
    if (!active) return
    void loadHosts()
  }, [active])

  return useMemo(() => {
    const hasStatus = hostsMetaKey !== ''
    const parts = hasStatus ? hostsMetaKey.split('\0') : []
    const selfName = hasStatus ? parts[0]! : undefined
    const selfSystemName = hasStatus && parts[1] ? parts[1] : undefined
    const selfVersion = hasStatus && parts[2] ? parts[2] : undefined
    const folded = hasStatus ? Number(parts[3] ?? '0') : 0
    const hasOfficialRelayNodes = hasStatus && parts[4] === '1'
    const hostsRaw = hasStatus ? (parts[5] ?? '') : ''
    const hostsNull = hasStatus && hostsRaw === 'NULL'
    const hostItems =
      hasStatus && !hostsNull && hostsRaw !== ''
        ? hostsRaw.split('\x1e').map((entry) => {
            const [id, name, description, sshFlag] = entry.split('\x1f')
            return {
              id: id ?? '',
              name: name ?? '',
              description: description ?? '',
              hasSsh: sshFlag === '1',
            }
          })
        : []
    const hasSshHosts = hostItems.some((host) => host.hasSsh)
    const list = group('hosts', t('hosts.connectedGroup'), {
      count: hasStatus ? 1 + hostItems.length : undefined,
      actions: (
        <>
          <ConnectPhoneButton />
          <AddHostButton />
        </>
      ),
      note: <HostsNote />,
    })
    const rows: RowDef[] = [
      {
        id: 'hosts',
        setting: 'hosts.hosts',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'add-host',
        setting: 'hosts.add-host',
        searchOnly: true,
        render: () => null,
      },
      {
        id: 'this-computer',
        setting: 'hosts.this-computer',
        item: {
          name: selfName ?? t('hosts.self.label'),
          description: [
            t('hosts.self.label'),
            selfSystemName && selfSystemName !== selfName ? selfSystemName : null,
            selfVersion ? t('hosts.version', { version: selfVersion }) : null,
          ]
            .filter((part): part is string => !!part)
            .join(' \u00b7 '),
        },
        group: list,
        layout: 'custom',
        render: () => <SelfRowFromStore />,
      },
      ...hostItems.map((host): RowDef => ({
        id: host.id,
        setting: 'hosts.hosts',
        item: {
          name: host.name,
          description: host.description,
        },
        group: list,
        layout: 'custom',
        render: () => <HostRowById hostId={host.id} />,
        open: () => openSettingsItem('hosts', host.id),
      })),
    ]
    if (folded > 0) {
      rows.push({
        id: 'hosts-other-account',
        setting: 'hosts.hosts',
        group: list,
        layout: 'custom',
        render: () => <OtherAccountHosts count={folded} />,
      })
    }
    if (hostsNull) {
      rows.push({
        id: 'hosts-loading',
        setting: 'hosts.hosts',
        group: list,
        layout: 'custom',
        render: () => <HostsLoading />,
      })
    }
    const workspacesGroup = group('workspaces', t('hosts.workspaces.group'), {
      count: workspaceCount > 0 ? workspaceCount : undefined,
      actions: <AddWorkspaceButton />,
      note: <GroupNote>{t('hosts.workspaces.note')}</GroupNote>,
    })
    rows.push({
      id: 'workspaces',
      setting: 'hosts.workspaces',
      group: workspacesGroup,
      layout: 'custom',
      render: () => <HostWorkspacesCard />,
    })
    const found = discovered?.state === 'ok' ? discovered.hosts : []
    const computers = discovered?.state === 'ok' ? (discovered.computers ?? []) : []
    const accountTotal = found.length + computers.length
    const account = group('account-hosts', t('hosts.account.group'), {
      count: accountTotal > 0 ? accountTotal : undefined,
      actions: <AccountHostsActions signedOut={discovered?.state === 'signed_out'} />,
      note: <GroupNote>{t('hosts.account.note')}</GroupNote>,
    })
    // Placed directly below connected computers so 1-click discovery (account or own relay) is never buried.
    if (!cloudOff || ownRelayActive) {
      rows.push(
        {
          id: 'account-hosts',
          setting: 'hosts.account-hosts',
          group: account,
          layout: 'custom',
          searchOnly: accountTotal > 0,
          render: () => <AccountHostsState discovered={discovered} />,
        },
        ...found.map((host): RowDef => ({
          id: `account-${host.relayId}`,
          setting: 'hosts.account-hosts',
          item: { name: host.name, description: platformName(host.platform) },
          group: account,
          layout: 'custom',
          render: () => <AccountHostRow host={host} />,
        })),
        ...computers.map((computer): RowDef => ({
          id: `account-${computer.state}-${computer.name}`,
          setting: 'hosts.account-hosts',
          item: {
            name: computer.name,
            description: t(
              computer.state === 'added'
                ? 'hosts.account.computer.added'
                : computer.state === 'remote_off'
                  ? 'hosts.account.computer.remoteOff'
                  : 'hosts.state.offline',
            ),
          },
          group: account,
          layout: 'custom',
          render: () => <AccountComputerRow computer={computer} />,
        })),
      )
    }
    if (!cloudOff && hasOfficialRelayNodes) {
      const relayNodesGroup = group('relay-nodes', t('hosts.relayNodes.group'))
      rows.push({
        id: 'relay-nodes',
        setting: 'hosts.relay-nodes',
        group: relayNodesGroup,
        layout: 'custom',
        render: () => <ClientRelayNodesSummaryFromStore />,
      })
    }
    rows.push({
      id: 'this-computer-name',
      setting: 'hosts.this-computer-name',
      group: group('naming', t('hosts.naming.group')),
      render: () => <ThisComputerNameChoice label={t('hosts.naming.name')} />,
    })
    // Only render the SSH daemon auto-update switch when at least one SSH host exists.
    if (hasSshHosts) {
      const sshUpdates = group('ssh-updates', t('hosts.sshUpdates.group'))
      rows.push({
        id: 'auto-update-ssh-daemons',
        setting: 'hosts.auto-update-ssh-daemons',
        group: sshUpdates,
        render: () => <AutoUpdateSshDaemonsSwitch label={t('hosts.sshUpdates.autoUpdate.name')} />,
      })
    }
    return {
      id: 'hosts',
      title: t('sections.hosts'),
      description: t('pages.hosts'),
      icon: ServerStack02Icon,
      hero: (
        <PageHeader id="settings-hosts" title={t('sections.hosts')}>
          {t('pages.hosts')}
        </PageHeader>
      ),
      rows,
      itemPage: (id: string) => <HostPage id={id} />,
    }
  }, [hostsMetaKey, discovered, cloudOff, ownRelayActive, workspaceCount, t])
}

export { useRemoteSection } from './remote-section-def'

/** Each published artifact's title, read while there are published pages to name. */
function usePublishedTitles(some: boolean): ReadonlyMap<string, string> {
  useEffect(() => {
    if (!some) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [some])
  const list = useArtifactsStore((s) => s.list)
  const deleted = useArtifactsStore((s) => s.deleted)
  return useMemo(
    () => new Map([...(deleted ?? []), ...(list ?? [])].map((item) => [item.id, item.title])),
    [list, deleted],
  )
}

export function useSharingSection(): SectionDef {
  const { t } = useTranslation('settings')
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'artifacts')
  const { hostId, sharing } = useHostScope()
  const { useSharingStore } = sharing
  const account = useSharingStore((s) => s.status?.cloudflare ?? null)
  const kettu = useSharingStore((s) => s.status?.kettu.account ?? null)
  const pages = useSharingStore(useShallow((s) => s.status?.published ?? []))
  const blocked = useSharingStore(useShallow((s) => s.status?.auto.blocked ?? []))
  // 仅在分享设置页激活时请求产物标题列表。
  const titles = usePublishedTitles(active && hostId === null && pages.length > 0)
  const shares = useHostHas('sharing')
  const cloudOff = useCloudOffHere()
  const base = {
    id: 'sharing' as const,
    title: t('sections.sharing'),
    description: t('pages.sharing'),
    icon: Share08Icon,
  }
  // A host that publishes nothing, as the daemon, says so in place of the account and the pages.
  if (shares !== true) {
    return {
      ...base,
      rows: [
        {
          id: 'cloudflare',
          setting: 'sharing.cloudflare',
          description: shares === false ? t('sharing.none.title') : null,
          searchOnly: true,
          render: () => null,
        },
      ],
      footer: shares === false ? <NoSharing /> : <SharingPending />,
    }
  }
  const rows: RowDef[] = []
  // Self-hosted, nothing publishes to Kettu, so only the own Cloudflare account and the pages show.
  if (!cloudOff) {
    const kettuGroup = group('kettu', t('sharing.groups.kettu'))
    const full = blocked.filter((entry) => entry.reason === 'storage_full').length
    const large = blocked.length - full
    rows.push(
      {
        id: 'kettu',
        setting: 'sharing.kettu',
        // Not the email, which search results would show past Hide account.
        description: kettu ? null : undefined,
        group: kettuGroup,
        layout: 'custom',
        render: () => <KettuSharingAccount />,
      },
      {
        id: 'auto',
        setting: 'sharing.auto',
        description: [
          t('sharing.auto.description'),
          ...(full > 0 ? [t('sharing.auto.blockedFull', { count: full })] : []),
          ...(large > 0 ? [t('sharing.auto.blockedLarge', { count: large })] : []),
        ].join(' '),
        group: kettuGroup,
        render: () => <AutoPublishSwitch />,
      },
    )
    if (kettu) {
      rows.push({
        id: 'kettu-storage',
        setting: 'sharing.kettu-storage',
        group: kettuGroup,
        render: () => <KettuStorage />,
      })
    }
  }
  const published: RowDef[] = []
  if (pages.length > 0) {
    const list = group('published', t('sharing.groups.published'), { count: pages.length })
    published.push(
      ...pages.map((page): RowDef => {
        const title = titles.get(page.id)
        return {
          id: `published-${page.id}`,
          setting: 'sharing.published',
          item: {
            name: title ?? page.url,
            description: title
              ? page.url
              : t('sharing.published.version', {
                  version: page.version,
                  ago: mediumAgo(page.publishedAt),
                }),
          },
          group: list,
          layout: 'custom',
          render: () => <PublishedRow page={page} title={title} />,
        }
      }),
    )
  }
  const cloudflare: RowDef = {
    id: 'cloudflare',
    setting: 'sharing.cloudflare',
    description: account ? `${account.subdomain}.workers.dev` : t('sharing.account.description'),
    group: group('cloudflare', t('sharing.groups.account')),
    layout: 'custom',
    render: () => <SharingAccount />,
  }
  if (pages.length === 0) {
    published.push({
      id: 'published-empty',
      setting: 'sharing.published',
      group: group('published', t('sharing.groups.published')),
      layout: 'custom',
      render: () => <p className="ui-ss-empty">{t('sharing.published.empty')}</p>,
    })
  }
  // The pages sit between the Kettu account and Cloudflare; self-hosted, they follow Cloudflare.
  if (cloudOff) rows.push(cloudflare, ...published)
  else rows.push(...published, cloudflare)
  return { ...base, rows }
}

/** What the user allowed the artifacts' pages on the host, read again whenever it changes. */
function useConsents() {
  const { request } = useHostScope()
  const active = useViewStore((s) => s.settings.open && s.settings.section === 'permissions')
  const [rows, setRows] = useState<ArtifactConsentRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!active) return
    let live = true
    const load = (): void => {
      request('artifacts.consents', undefined).then(
        (list) => {
          if (!live) return
          setRows(list)
          setError(null)
        },
        (reason: unknown) => {
          if (live) setError(errorMessage(reason))
        },
      )
    }
    load()
    const off = window.kettu.agents.onEvent((event) => {
      if (event.type === 'artifacts.consentsChanged') load()
    })
    return () => {
      live = false
      off()
    }
  }, [active, request, attempt])
  return { rows, error, retry: () => setAttempt((n) => n + 1) }
}

/** Settings › Artifacts: the pages the user allowed to read project files or ask the agent. */
export function useArtifactsSection(): SectionDef {
  const { t } = useTranslation('settings')
  const { rows, error, retry } = useConsents()
  const projects = useProjectsStore((s) => s.projects)
  const where = (row: ArtifactConsentRow): string =>
    findProjectForPath(projects, row.project)?.name ?? basename(row.project)
  const documents = group('documents', t('artifacts.documents.group'))
  const list = group('page-permissions', t('artifacts.group'))
  return {
    id: 'artifacts',
    title: t('sections.artifacts'),
    description: t('pages.artifacts'),
    icon: StackStarIcon,
    rows: [
      {
        id: 'document-project-files',
        setting: 'artifacts.document-project-files',
        group: documents,
        render: () => (
          <GeneralSwitch
            field="documentProjectFiles"
            label={t('artifacts.documents.projectFiles.name')}
          />
        ),
      },
      ...(rows ?? []).map((row): RowDef => ({
        id: `consent-${row.artifactId}`,
        setting: 'artifacts.page-permissions',
        item: { name: row.title, description: where(row) },
        group: list,
        layout: 'custom',
        render: () => <ConsentRow row={row} where={where(row)} />,
      })),
    ],
    footer:
      rows === null ? (
        <ConsentsState state={error ? 'failed' : 'loading'} error={error} onRetry={retry} />
      ) : (
        rows.length === 0 && <ConsentsState state="empty" />
      ),
  }
}
