import { lazySoon } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  MessageMultiple01Icon,
  MoreHorizontalIcon,
  PencilEdit02Icon,
  Settings01Icon,
  SidebarLeftIcon,
  SlidersHorizontalIcon,
  Tick02Icon,
  UserIcon,
  ViewOffSlashIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { visibleBotsForHost } from '@shared/bot-sidebar-dedupe'
import type { BotView } from '@shared/bots'
import { reorderVisibleSidebarPages } from '@shared/sidebar-activity-layout'
import {
  aggregateActivitySessionsSignal,
  isActivitySessionsMainView,
  resolveActivityPageSignal,
  resolveHiddenPagesBadge,
  resolveLastViewedSessionTarget,
  resolveNewSessionBadge,
  resolveSessionsButtonBadge,
  resolveSessionsClickAction,
  resolveSessionsTooltipState,
  resolveSettingsBadge,
  type ActivityBarBadge,
  type ActivityPageSignalsInput,
} from '@shared/sidebar-activity-signals'
import type { ComponentData } from '@shared/theme-components/catalog'
import { newSession } from '@renderer/app/actions'
import { Icon, Popover } from '@renderer/components/affect/app-shell'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { ComputersButton } from '@renderer/features/account/computers-button'
import { LockButton } from '@renderer/features/account/lock-button'
import { identityOf } from '@renderer/features/account/model'
import { PlanRing } from '@renderer/features/account/plan-ring'
import { useSettingsAttention, useThisComputerName } from '@renderer/features/account/use-account'
import { HostNoticeBarMark } from '@renderer/features/shell/host-notice-corner'
import { useHasSessionDraft } from '@renderer/features/session/composer/drafts'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import type { SidebarPageEntry } from '@renderer/features/slots/sidebar-slot'
import { PluginHomeItem } from '@renderer/features/slots/slot-menu'
import type { ThemedPart } from '@renderer/features/theme-components/active'
import { drawnKey, useThemeComponent } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { useCloudOff } from '@renderer/lib/cloud'
import { isHosted, isWeb } from '@renderer/lib/platform'
import { useAriaShortcut, useFormattedShortcut } from '@renderer/lib/shortcuts'
import { barTipOffset } from '@renderer/lib/ui-scale'
import { useAccountStore } from '@renderer/stores/account'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, shownHosts, useOtherHosts } from '@renderer/stores/hosts'
import { isSessionInArchivedProject, useProjectsStore } from '@renderer/stores/projects'
import {
  activityBucketVersion,
  hostOfSession,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { setSettingsDot } from '@renderer/stores/updates'
import {
  openBot,
  openSession,
  openSettings,
  setSidebarPanelOpen,
  useViewStore,
} from '@renderer/stores/view'
import { barItems, useBarTabStop } from './bar-tab-stop'
import { InsecureMark } from './insecure-card'
import { OverviewHeld } from './nav-ends'
import { HiddenPagesMenu } from './nav-menu'
import { openLocalMarketplaceInbox } from '@renderer/features/marketplace/needs-inbox-store'
import { useSidebarNavModel, type SidebarNavModel } from './sidebar-nav'
import { useUsageTooltipText } from './usage-tooltip'
import {
  customizeSidebar,
  hidePage,
  setSidebarOrder,
  setSidebarStyle,
  togglePageVisibility,
} from './sidebar-pages'
import { SortableGroup, SortableList } from './sortable-list'

const AccountMenu = lazySoon(() =>
  import('@renderer/features/account/account-menu').then((module) => ({
    default: module.AccountMenu,
  })),
)

const MASK = '\u2022'.repeat(8)

/**
 * Corner signal badge for Activity bar icon buttons. Every badge sits at the top-right corner with
 * a 2 px ring in the sidebar background and renders at most one strongest signal at a time.
 */
function ActivityCornerBadge({
  badge,
  onClick,
}: {
  badge: ActivityBarBadge | null
  onClick?: () => void
}) {
  if (!badge) return null
  const handleClick = onClick
    ? (event: MouseEvent<HTMLSpanElement>) => {
        event.stopPropagation()
        event.preventDefault()
        onClick()
      }
    : undefined
  if (badge.kind === 'count') {
    return (
      <span
        aria-hidden={!onClick}
        className="kettu-ab-badge"
        data-tone={badge.tone}
        data-clickable={onClick ? '' : undefined}
        onClick={handleClick}
      >
        {badge.label}
      </span>
    )
  }
  return (
    <span
      aria-hidden={!onClick}
      className="kettu-ab-dot"
      data-tone={badge.tone}
      data-clickable={onClick ? '' : undefined}
      onClick={handleClick}
    />
  )
}

/** Gives a button of the bar as the theme draws it, or as it is while the theme has no template. */
function useActivityDrawing() {
  const themed = useThemeComponent('window.activity')
  return (
    button: ReactElement<ComponentProps<'button'>>,
    data: Pick<ComponentData<'window.activity'>, 'id' | 'label' | 'current' | 'open'> & {
      detail?: string | null
    },
    badge: ActivityBarBadge | null,
    icon: ThemedPart,
  ): ReactElement =>
    themed ? (
      <ThemedControl
        of={themed}
        control={button}
        data={{
          ...data,
          detail: data.detail ?? undefined,
          count: badge?.kind === 'count' ? badge.label : undefined,
          tone: badge?.kind === 'dot' ? badge.tone : undefined,
        }}
        parts={{ icon }}
      />
    ) : (
      button
    )
}

const barIcon = (icon: IconSvgElement) =>
  function BarIcon(size = 20) {
    return <Icon icon={icon} size={size} stroke={1.65} />
  }

/** Shared context menu tail for both New session and page buttons. */
function ActivityBarCommonMenuItems({ page }: { page?: SidebarPageEntry }) {
  const { t } = useTranslation('sidebar')
  return (
    <>
      <ContextMenuItem onClick={() => setSidebarStyle('classic')}>
        <MenuGlyph icon={SidebarLeftIcon} />
        {t('activityBar.switchToClassic')}
      </ContextMenuItem>
      {page?.plugin && <PluginHomeItem plugin={page.plugin} />}
      <ContextMenuItem onClick={() => customizeSidebar(page?.key)}>
        <MenuGlyph icon={SlidersHorizontalIcon} />
        {t('nav.customize')}
      </ContextMenuItem>
    </>
  )
}

/** Formats the secondary tooltip/aria detail text for an Activity bar page button. */
function usePageSignalDetail(
  page: SidebarPageEntry,
  nav: SidebarNavModel,
  { overviewWaiting, overviewUnread = 0 }: ActivityPageSignalsInput,
  usageDetail: string | null,
): string | null {
  const { t } = useTranslation('sidebar')
  switch (page.key) {
    case 'overview':
      return overviewWaiting > 0
        ? t('activityBar.signals.overviewWaiting', { count: overviewWaiting })
        : overviewUnread > 0
          ? t('activityBar.signals.overviewUnread', { count: overviewUnread })
          : null
    case 'routines': {
      const sig = nav.routineSignal
      if (sig?.kind === 'waiting' && sig.count > 0) {
        return t('activityBar.signals.routinesWaiting', { count: sig.count })
      }
      if (sig?.kind === 'failed') return t('activityBar.signals.routinesFailed')
      if (nav.routineRunningCount > 0 || sig?.kind === 'running') {
        return t('activityBar.signals.routinesRunning', {
          count: Math.max(1, nav.routineRunningCount),
        })
      }
      if (sig?.kind === 'unread') return t('activityBar.signals.routinesUnread')
      return null
    }
    case 'marketplace': {
      const sig = nav.marketplaceSignal
      if (!sig) return null
      if (sig.kind === 'attention') {
        return t('activityBar.signals.marketplaceAttention', { count: sig.count })
      }
      return t('activityBar.signals.marketplaceUpdates', { count: sig.count })
    }
    case 'usage':
      return usageDetail
    case 'remoteDesktop': {
      const { agentCount, liveCount, pausedCount } = nav.remoteDesktop
      if (agentCount > 0) return t('activityBar.signals.remoteAgent', { count: agentCount })
      const total = liveCount + pausedCount
      if (liveCount > 0) return t('activityBar.signals.remoteConnections', { count: total })
      if (pausedCount > 0) return t('activityBar.signals.remotePaused', { count: pausedCount })
      return null
    }
    case 'artifacts':
      return null
    default:
      return page.badge === true ? t('nav.pluginNew') : (page.badge?.toLocaleString() ?? null)
  }
}

function ActivityPageButton({
  page,
  nav,
  signalsInput,
  usageDetail,
  tabIndex,
  dragging,
  handleRef,
}: {
  page: SidebarPageEntry
  nav: SidebarNavModel
  signalsInput: ActivityPageSignalsInput
  usageDetail: string | null
  tabIndex: number
  dragging: boolean
  handleRef: (element: Element | null) => void
}) {
  const { t } = useTranslation('sidebar')
  const [menuOpen, setMenuOpen] = useState(false)
  const { key } = page
  const label = page.title ?? page.label
  const detail = usePageSignalDetail(page, nav, signalsInput, usageDetail)
  const ariaLabel = detail ? `${label} \u00b7 ${detail}` : label
  const ranked = resolveActivityPageSignal(key, signalsInput)
  const isCurrent = nav.active === key
  const draw = useActivityDrawing()

  const button = draw(
    <button
      ref={handleRef}
      type="button"
      data-kettu-slot="sidebar-item"
      data-ab-item={key}
      data-page={key}
      data-opens={page.part}
      tabIndex={tabIndex}
      aria-label={ariaLabel}
      aria-current={isCurrent ? 'page' : undefined}
      data-open={menuOpen ? '' : undefined}
      onClick={(event) => {
        if (!event.defaultPrevented) nav.openPage(page)
      }}
      className="kettu-ab-btn"
    >
      <Icon icon={page.icon} size={20} stroke={1.65} />
      <ActivityCornerBadge
        badge={ranked?.badge ?? null}
        onClick={
          key === 'marketplace' && nav.marketplaceSignal ? openLocalMarketplaceInbox : undefined
        }
      />
    </button>,
    { id: key, label, detail, current: isCurrent, open: menuOpen },
    ranked?.badge ?? null,
    barIcon(page.icon),
  )

  return (
    <ContextMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip key={drawnKey(button)} disabled={menuOpen || dragging}>
        <TooltipTrigger delay={500} render={<ContextMenuTrigger render={button} />} />
        <TooltipContent side="right" sideOffset={barTipOffset} className="kettu-ab-tip">
          <span>{label}</span>
          {detail && <small className="opacity-70">{detail}</small>}
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent align="start" alignOffset={-4} side="right" sideOffset={8}>
        <ContextMenuItem onClick={() => hidePage(key)}>
          <MenuGlyph icon={ViewOffSlashIcon} />
          {t('activityBar.hideFromBar')}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuGroup>
          <ContextMenuLabel>{t('activityBar.pagesInBar')}</ContextMenuLabel>
          {nav.availablePages.map((candidate) => {
            const shown = !nav.hidden.includes(candidate.key)
            return (
              <ContextMenuItem
                key={candidate.key}
                role="menuitemcheckbox"
                aria-checked={shown}
                closeOnClick={false}
                onClick={() => togglePageVisibility(candidate.key)}
              >
                <span>{candidate.title ?? candidate.label}</span>
                {shown && (
                  <span aria-hidden className="kettu-ab-menu-chk">
                    <Glyph icon={Tick02Icon} size={14} />
                  </span>
                )}
              </ContextMenuItem>
            )
          })}
        </ContextMenuGroup>
        <ContextMenuSeparator />
        <ActivityBarCommonMenuItems page={page} />
      </ContextMenuContent>
    </ContextMenu>
  )
}

function ActivityNewSessionButton({ nav, tabIndex }: { nav: SidebarNavModel; tabIndex: number }) {
  const { t } = useTranslation('sidebar')
  const [menuOpen, setMenuOpen] = useState(false)
  const shortcut = useFormattedShortcut('newSession')
  const ariaShortcut = useAriaShortcut('newSession')
  const hasDraft = useHasSessionDraft(nav.newSessionDraftKey)
  const title = hasDraft ? t('activityBar.resumeDraft') : nav.labels.newSession
  const ariaLabel = shortcut ? `${title} ${shortcut}` : title
  const badge = resolveNewSessionBadge(hasDraft)
  const isCurrent = nav.active === 'newSession'
  const draw = useActivityDrawing()

  const button = draw(
    <button
      type="button"
      data-kettu-slot="sidebar-item"
      data-ab-item="newSession"
      data-page="new"
      tabIndex={tabIndex}
      aria-label={ariaLabel}
      aria-keyshortcuts={ariaShortcut || undefined}
      aria-current={isCurrent ? 'page' : undefined}
      data-open={menuOpen ? '' : undefined}
      onClick={() => newSession()}
      className="kettu-ab-btn"
    >
      <Icon icon={PencilEdit02Icon} size={20} stroke={1.65} />
      <ActivityCornerBadge badge={badge} />
    </button>,
    { id: 'newSession', label: title, current: isCurrent, open: menuOpen },
    badge,
    barIcon(PencilEdit02Icon),
  )

  return (
    <ContextMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip key={drawnKey(button)} disabled={menuOpen}>
        <TooltipTrigger delay={500} render={<ContextMenuTrigger render={button} />} />
        <TooltipContent side="right" sideOffset={barTipOffset} className="kettu-ab-tip">
          <span>{title}</span>
          {shortcut && <kbd className="font-sans opacity-60">{shortcut}</kbd>}
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent align="start" alignOffset={-4} side="right" sideOffset={8}>
        <ActivityBarCommonMenuItems />
      </ContextMenuContent>
    </ContextMenu>
  )
}

/**
 * Fixed Sessions button directly under New session's rule, before the customizable pages.
 * Lights up only when the main area shows a session (including Bot conversations), carries a
 * single collapsed-only priority signal dot, and returns to the last viewed session or toggles
 * the explorer panel.
 */
function ActivitySessionsButton({ tabIndex }: { tabIndex: number }) {
  const { t } = useTranslation('sidebar')
  const [menuOpen, setMenuOpen] = useState(false)
  const shortcut = useFormattedShortcut('toggleSidebar')
  const ariaShortcut = useAriaShortcut('toggleSidebar')

  const mainKind = useViewStore((s) => s.main.kind)
  const mainSessionId = useViewStore((s) => (s.main.kind === 'session' ? s.main.sessionId : null))
  const mainBotEditHasId = useViewStore((s) => s.main.kind === 'bot-edit' && s.main.botId !== null)
  const settingsOpen = useViewStore((s) => s.settings.open)
  const isRoutineRunSession = useSessionsStore((s) =>
    mainSessionId ? s.byId[mainSessionId]?.origin === 'routine' : false,
  )
  const isLit = isActivitySessionsMainView({
    mainKind,
    botEditHasBotId: mainBotEditHasId,
    settingsOpen,
    isRoutineRunSession,
  })

  const narrow = useNarrowWindow()
  const sidebarCollapsed = useViewStore((s) => s.sidebarCollapsed)
  const sidebarDrawer = useViewStore((s) => s.sidebarDrawer)
  const sidebarPeeking = useViewStore((s) => s.sidebarPeek !== null)
  const clickPanelCollapsed = narrow ? !sidebarDrawer : sidebarCollapsed
  const showSignalDot = narrow ? !sidebarDrawer : sidebarCollapsed && !sidebarPeeking

  const lastViewedSession = useViewStore((s) => s.lastViewedSession)
  const lastSession = useSessionsStore(
    useShallow((s) => {
      const summary =
        lastViewedSession?.kind === 'session' ? s.byId[lastViewedSession.sessionId] : undefined
      if (!summary) return null
      const { id, archivedAt, origin, projectPath, projectOwner, scratch } = summary
      const { title, task, bot } = summary
      return { id, archivedAt, origin, projectPath, projectOwner, scratch, title, task, bot }
    }),
  )
  const botsById = useBotsStore((s) => s.byId)
  const projects = useProjectsStore((s) => s.projects)

  const resolvedLast = useMemo(
    () =>
      resolveLastViewedSessionTarget({
        target: lastViewedSession,
        sessionsById: lastSession ? { [lastSession.id]: lastSession } : {},
        botsById,
        isSessionProjectArchived: (session) => isSessionInArchivedProject(session, projects),
        sessionTitleOf: sessionTitle,
      }),
    [lastViewedSession, lastSession, botsById, projects],
  )

  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)
  const otherHosts = useOtherHosts()
  const botHomes = useBotsStore((s) => s.homes)
  // Moves with each change of a session that the dot can depend on, and with no other.
  const sessionsVersion = useSessionsStore((s) => activityBucketVersion(s.byId))

  const signal = useMemo(() => {
    void sessionsVersion
    if (!showSignalDot) {
      return { waitingCount: 0, hasError: false, hasUnread: false }
    }
    const hosts = shownHosts(otherHosts, hostFilter, [], hostWorkspaces)
    const remoteById = new Map(otherHosts.map((host) => [host.id, host]))
    const onlineHosts = new Set<string | null>()
    for (const hostId of hosts) {
      if (hostId === null) {
        onlineHosts.add(null)
        continue
      }
      const remote = remoteById.get(hostId)
      if (!remote || !isAway(remote.connection)) onlineHosts.add(hostId)
    }
    const visibleBots: BotView[] = []
    for (const hostId of onlineHosts) {
      const hostBots = visibleBotsForHost({
        byId: botsById,
        homes: botHomes,
        hostId,
        away: false,
      })
      for (const bot of hostBots) {
        visibleBots.push(bot)
      }
    }
    return aggregateActivitySessionsSignal({
      sessions: Object.values(useSessionsStore.getState().byId),
      bots: visibleBots,
      isSessionExcluded: (session) =>
        !onlineHosts.has(hostOfSession(session)) || isSessionInArchivedProject(session, projects),
    })
  }, [
    showSignalDot,
    otherHosts,
    hostFilter,
    hostWorkspaces,
    botsById,
    botHomes,
    sessionsVersion,
    projects,
  ])

  const badge = resolveSessionsButtonBadge(signal, { collapsed: showSignalDot })
  const tooltipState = resolveSessionsTooltipState({
    isLit,
    panelCollapsed: clickPanelCollapsed,
    waitingCount: signal.waitingCount,
    lastSessionTitle: resolvedLast?.title ?? null,
  })

  const label = t('activityBar.sessions.label')
  let detail: string | null = null
  let showShortcut = false
  switch (tooltipState.kind) {
    case 'waiting':
      detail = t('activityBar.sessions.showListWaiting', { count: tooltipState.count })
      break
    case 'back-to':
      detail = t('activityBar.sessions.backTo', { title: tooltipState.title })
      break
    case 'hide-list':
      detail = t('activityBar.sessions.hideList')
      showShortcut = true
      break
    case 'show-list':
      detail = t('activityBar.sessions.showList')
      showShortcut = true
      break
    case 'label-only':
      break
  }

  const ariaLabel = detail
    ? showShortcut
      ? `${label} \u00b7 ${detail} ${shortcut}`
      : `${label} \u00b7 ${detail}`
    : label

  const handleClick = () => {
    const action = resolveSessionsClickAction({
      mainIsSession: isLit,
      panelCollapsed: clickPanelCollapsed,
      lastSession: resolvedLast?.target ?? null,
    })
    switch (action.kind) {
      case 'toggle-panel':
        setSidebarPanelOpen(action.openPanel)
        break
      case 'open-session':
        if (action.target.kind === 'bot') openBot(action.target.botId)
        else openSession(action.target.sessionId, action.target.projectPath)
        if (action.openPanel) setSidebarPanelOpen(true)
        break
      case 'open-panel-only':
        setSidebarPanelOpen(true)
        break
      case 'noop':
        break
    }
  }

  const draw = useActivityDrawing()
  const button = draw(
    <button
      type="button"
      data-ab-item="sessions"
      tabIndex={tabIndex}
      aria-label={ariaLabel}
      aria-keyshortcuts={showShortcut ? ariaShortcut : undefined}
      aria-current={isLit ? 'page' : undefined}
      data-open={menuOpen ? '' : undefined}
      data-opens={!isLit && resolvedLast?.target.kind === 'bot' ? 'bot' : undefined}
      onClick={handleClick}
      className="kettu-ab-btn"
    >
      <Icon icon={MessageMultiple01Icon} size={20} stroke={1.65} />
      <ActivityCornerBadge badge={badge} />
    </button>,
    { id: 'sessions', label, detail, current: isLit, open: menuOpen },
    badge,
    barIcon(MessageMultiple01Icon),
  )

  return (
    <ContextMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip key={drawnKey(button)} disabled={menuOpen}>
        <TooltipTrigger delay={500} render={<ContextMenuTrigger render={button} />} />
        <TooltipContent side="right" sideOffset={barTipOffset} className="kettu-ab-tip">
          <span>{label}</span>
          {detail && (
            <small
              className={
                tooltipState.kind === 'back-to' ? 'max-w-56 truncate opacity-70' : 'opacity-70'
              }
            >
              {detail}
            </small>
          )}
          {showShortcut && <kbd className="font-sans opacity-60">{shortcut}</kbd>}
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent align="start" alignOffset={-4} side="right" sideOffset={8}>
        <ActivityBarCommonMenuItems />
      </ContextMenuContent>
    </ContextMenu>
  )
}

function ActivityMoreButton({
  nav,
  signalsInput,
  tabIndex,
}: {
  nav: SidebarNavModel
  signalsInput: ActivityPageSignalsInput
  tabIndex: number
}) {
  const { t } = useTranslation('sidebar')
  const [open, setOpen] = useState(false)
  const badge = useMemo(
    () =>
      resolveHiddenPagesBadge(
        nav.hiddenPages.map((page) => page.key),
        signalsInput,
      ),
    [nav.hiddenPages, signalsInput],
  )
  const draw = useActivityDrawing()
  const button = draw(
    <button
      type="button"
      data-kettu-slot="sidebar-item"
      data-ab-item="more"
      tabIndex={tabIndex}
      aria-label={t('nav.moreAria')}
      aria-current={nav.moreActive ? 'page' : undefined}
      data-open={open ? '' : undefined}
      className="kettu-ab-btn"
    >
      <Icon icon={MoreHorizontalIcon} size={20} stroke={1.65} />
      <ActivityCornerBadge badge={badge} />
    </button>,
    { id: 'more', label: nav.labels.more, current: nav.moreActive, open },
    badge,
    barIcon(MoreHorizontalIcon),
  )
  return (
    <Tooltip key={drawnKey(button)} disabled={open}>
      <HiddenPagesMenu
        row={<TooltipTrigger delay={500} render={button} />}
        pages={nav.hiddenPages}
        activePage={nav.activeSidebarPage}
        marketplaceSignal={nav.marketplaceSignal}
        onOpen={nav.openPage}
        onOpenChange={setOpen}
      />
      <TooltipContent side="right" sideOffset={barTipOffset} className="kettu-ab-tip">
        <span>{nav.labels.more}</span>
      </TooltipContent>
    </Tooltip>
  )
}

/** 24 px account avatar button at the foot of the Activity bar; opens AccountMenu to the right. */
function ActivityAccountButton({ tabIndex }: { tabIndex: number }) {
  const { t } = useTranslation('sidebar')
  const status = useAccountStore((s) => s.status)
  const identity = identityOf(status)
  const hidden = useSettingsStore((s) => s.settings.privacy.hideAccount)
  const self = useThisComputerName()
  const cloudOff = useCloudOff()
  const [open, setOpen] = useState(false)
  const [avatarFailed, setAvatarFailed] = useState<string | null>(null)
  const close = useCallback(() => setOpen(false), [])

  const plain = isWeb && !isHosted
  const signingIn = !plain && !cloudOff && status?.state === 'signing-in'
  const name = plain
    ? self
    : cloudOff
      ? t('account.selfHosted')
      : signingIn
        ? t('account.signingInShort')
        : !identity.name
          ? t('account.signedOut')
          : hidden
            ? MASK
            : identity.name
  const generic = plain || cloudOff || signingIn || !identity.name || hidden
  const showAvatar = !generic && Boolean(identity.avatar) && avatarFailed !== identity.avatar

  const draw = useActivityDrawing()
  let avatarNode: ReactNode
  if (signingIn) {
    avatarNode = (
      <span className="kettu-ab-avatar kettu-ab-avatar--muted">
        <span className="ui-as-user__spin" aria-hidden="true" />
      </span>
    )
  } else if (showAvatar && identity.avatar) {
    avatarNode = (
      <img
        src={identity.avatar}
        alt=""
        width={24}
        height={24}
        draggable={false}
        onError={() => setAvatarFailed(identity.avatar ?? null)}
        className="kettu-ab-avatar-img"
      />
    )
  } else if (!generic && identity.initial) {
    avatarNode = <span className="kettu-ab-avatar">{identity.initial}</span>
  } else {
    avatarNode = (
      <span className="kettu-ab-avatar kettu-ab-avatar--muted">
        <Icon icon={UserIcon} size={13} stroke={1.8} />
      </span>
    )
  }

  return (
    <span className="ui-as-anchor kettu-ab-account-anchor">
      <Tooltip disabled={open}>
        <TooltipTrigger
          delay={500}
          render={draw(
            <button
              type="button"
              data-ab-item="account"
              tabIndex={tabIndex}
              aria-label={name || t('activityBar.account')}
              aria-haspopup="menu"
              aria-expanded={open}
              data-open={open ? '' : undefined}
              onClick={() => setOpen((o) => !o)}
              className="kettu-ab-btn"
            />,
            { id: 'account', label: name || t('activityBar.account'), current: false, open },
            null,
            avatarNode,
          )}
        >
          {avatarNode}
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={barTipOffset} className="kettu-ab-tip">
          <span>{name || t('activityBar.account')}</span>
        </TooltipContent>
      </Tooltip>
      <Popover
        open={open}
        onClose={close}
        side="right"
        className="ui-as-user-pop kettu-ab-pop kettu-ab-account-pop"
      >
        {open && (
          <PartBoundary>
            <AccountMenu identity={identity} close={close} />
          </PartBoundary>
        )}
      </Popover>
    </span>
  )
}

function ActivitySettingsButton({ tabIndex }: { tabIndex: number }) {
  const { t } = useTranslation('sidebar')
  const attention = useSettingsAttention()
  const settingsOpen = useViewStore((s) => s.settings.open)
  const shortcut = useFormattedShortcut('settings')
  useEffect(() => {
    if (settingsOpen) setSettingsDot(false)
  }, [settingsOpen])
  const label = t('account.settings')
  const ariaLabel = attention
    ? `${t('account.settingsAttention')} ${shortcut}`
    : `${label} ${shortcut}`
  const badge = resolveSettingsBadge(attention)
  const draw = useActivityDrawing()

  return (
    <Tooltip>
      <TooltipTrigger
        delay={500}
        render={draw(
          <button
            type="button"
            data-kettu-slot="user-action"
            data-ab-item="settings"
            tabIndex={tabIndex}
            aria-label={ariaLabel}
            aria-keyshortcuts={shortcut}
            aria-current={settingsOpen ? 'page' : undefined}
            onClick={() => openSettings()}
            className="kettu-ab-btn"
          />,
          {
            id: 'settings',
            label,
            detail: attention ? t('account.settingsAttention') : null,
            current: settingsOpen,
            open: false,
          },
          badge,
          barIcon(Settings01Icon),
        )}
      >
        <Icon icon={Settings01Icon} size={20} stroke={1.65} />
        <ActivityCornerBadge badge={badge} />
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={barTipOffset} className="kettu-ab-tip">
        <span>{label}</span>
        <kbd className="font-sans opacity-60">{shortcut}</kbd>
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * Narrow vertical Activity bar column rendered at the left edge of the sidebar when
 * `appearance.sidebarStyle === 'activity'`. Shares the exact same page order, hidden state,
 * click actions, and signal derivations as the Classic sidebar.
 */
export function ActivityBar() {
  const { t } = useTranslation('sidebar')
  const nav = useSidebarNavModel()
  const usageDetail = useUsageTooltipText()
  const barRef = useRef<HTMLElement>(null)
  // One roving Tab stop across all buttons in the bar.
  const tabStop = useBarTabStop(barRef, 'newSession')
  const [dragPreview, setDragPreview] = useState<{ from: number; to: number } | null>(null)

  // Overview's numbers are added where they show, by `OverviewHeld`.
  const signalsInput = useMemo<ActivityPageSignalsInput>(
    () => ({
      overviewWaiting: 0,
      routineSignal: nav.routineSignal,
      routineRunningCount: nav.routineRunningCount,
      marketplaceSignal: nav.marketplaceSignal,
      remoteDesktop: nav.remoteDesktop,
      plugins: Object.fromEntries(nav.availablePages.map((page) => [page.key, page.badge])),
    }),
    [
      nav.routineSignal,
      nav.routineRunningCount,
      nav.marketplaceSignal,
      nav.remoteDesktop,
      nav.availablePages,
    ],
  )
  const visibleKeys = useMemo(() => nav.visiblePages.map((page) => page.key), [nav.visiblePages])

  const handleMovePage = useCallback(
    (from: number, to: number) => {
      const next = reorderVisibleSidebarPages(nav.order, visibleKeys, from, to)
      if (next) setSidebarOrder(next)
    },
    [nav.order, visibleKeys],
  )

  const handlePressPage = useCallback(
    (id: string) => {
      const page = nav.visiblePages.find(({ key }) => key === id)
      if (page) nav.openPage(page)
    },
    [nav],
  )

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) return
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const items = barRef.current ? barItems(barRef.current) : []
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLElement)
    let next = at
    if (event.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % items.length
    if (event.key === 'ArrowUp') next = at <= 0 ? items.length - 1 : at - 1
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = items.length - 1
    const target = items[next]
    if (!target) return
    event.preventDefault()
    target.focus()
  }

  const tabIndexOf = (id: string) => (tabStop === id ? 0 : -1)
  const isDragging = dragPreview !== null

  return (
    <nav
      ref={barRef}
      data-kettu-region="activity-bar"
      className="kettu-ab-bar"
      aria-label={t('activityBar.navLabel')}
      onKeyDown={handleKeyDown}
    >
      <div className="kettu-ab-bar__top">
        <ActivityNewSessionButton nav={nav} tabIndex={tabIndexOf('newSession')} />
        <ActivitySessionsButton tabIndex={tabIndexOf('sessions')} />
        <SortableList
          className="kettu-ab-pages"
          onMove={handleMovePage}
          onPress={handlePressPage}
          onPreview={setDragPreview}
        >
          {nav.visiblePages.map((page, index) => {
            const showDropBefore =
              dragPreview !== null &&
              dragPreview.from !== dragPreview.to &&
              dragPreview.to === index &&
              dragPreview.from > dragPreview.to
            const showDropAfter =
              dragPreview !== null &&
              dragPreview.from !== dragPreview.to &&
              dragPreview.to === index &&
              dragPreview.from < dragPreview.to
            return (
              <Fragment key={page.key}>
                {showDropBefore && <span className="kettu-ab-drop" aria-hidden="true" />}
                <SortableGroup
                  id={page.key}
                  index={index}
                  disabled={nav.visiblePages.length <= 1}
                  className="kettu-ab-sortable"
                >
                  {(handleRef) => {
                    const button = (signals: ActivityPageSignalsInput) => (
                      <ActivityPageButton
                        page={page}
                        nav={nav}
                        signalsInput={signals}
                        usageDetail={page.key === 'usage' ? usageDetail : null}
                        tabIndex={tabIndexOf(page.key)}
                        dragging={isDragging}
                        handleRef={handleRef}
                      />
                    )
                    return page.key === 'overview' ? (
                      <OverviewHeld>
                        {(numbers) => button({ ...signalsInput, ...numbers })}
                      </OverviewHeld>
                    ) : (
                      button(signalsInput)
                    )
                  }}
                </SortableGroup>
                {showDropAfter && <span className="kettu-ab-drop" aria-hidden="true" />}
              </Fragment>
            )
          })}
        </SortableList>
        {nav.hiddenPages.length > 0 && (
          <OverviewHeld>
            {(numbers) => (
              <ActivityMoreButton
                nav={nav}
                signalsInput={{ ...signalsInput, ...numbers }}
                tabIndex={tabIndexOf('more')}
              />
            )}
          </OverviewHeld>
        )}
      </div>

      <div className="kettu-ab-bar__foot">
        <HostNoticeBarMark tabIndex={tabIndexOf('hostNotice')} />
        <InsecureMark placement="activity-bar" tabIndex={tabIndexOf('insecure')} />
        <LockButton placement="activity-bar" tabIndex={tabIndexOf('lockWeb')} />
        <PlanRing placement="activity-bar" tabIndex={tabIndexOf('planRing')} />
        <ComputersButton placement="activity-bar" tabIndex={tabIndexOf('remoteAccess')} />
        <ActivityAccountButton tabIndex={tabIndexOf('account')} />
        <ActivitySettingsButton tabIndex={tabIndexOf('settings')} />
      </div>
    </nav>
  )
}
