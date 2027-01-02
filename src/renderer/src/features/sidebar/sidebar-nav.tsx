import {
  cloneElement,
  useMemo,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import { MoreHorizontalIcon, PencilEdit02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { isOwnSidebarPage, type OwnSidebarPage, type SidebarPage } from '@shared/settings'
import { deriveSidebarMarketplaceSignal } from '@shared/marketplace-updates'
import { isHiddenSidebarPageActive, partitionSidebarPages } from '@shared/sidebar-nav-hidden'
import { newSession, resolveCurrentNewSessionDraft } from '@renderer/app/actions'
import { Icon, type AppShellProps, type ShellNavItem } from '@renderer/components/affect/app-shell'
import { useLocalMarketplaceSummary } from '@renderer/features/marketplace/hooks'
import { openLocalMarketplaceInbox } from '@renderer/features/marketplace/needs-inbox-store'
import { useRemoteDesktopAvailability } from '@renderer/features/remote-desktop/remote-desktop-availability'
import {
  runningRoutinesCount,
  strongestSignal,
  signalText,
} from '@renderer/features/routines/model'
import { useOnlineShownRoutines } from '@renderer/features/routines/window-routines'
import { useSidebarPages, type SidebarPageEntry } from '@renderer/features/slots/sidebar-slot'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { usePendingSession } from '@renderer/stores/pending-sessions'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { openMarketplace, useViewStore } from '@renderer/stores/view'
import {
  DraftHeld,
  MarketplaceSignalMark,
  NavDraftPill,
  NavShortcut,
  OverviewBadge,
  OverviewHeld,
  PluginBadgeMark,
  RemoteDesktopSignalMark,
  RoutineSignalMark,
  TightestLimit,
  TodayCost,
  TodayTokens,
  type OverviewNumbers,
} from './nav-ends'
import { HiddenPagesMenu, NavMenu } from './nav-menu'
import { arrangePages } from './sidebar-pages'

/** What stands at the end of a page's row, and what it says in words. */
type PageEnd = Pick<ShellNavItem, 'end' | 'ariaLabel'> & { detail?: string }

export interface SidebarNavModel {
  labels: Record<'newSession' | 'more', string>
  /** The stored order, with the pages it does not name yet at its end. */
  order: SidebarPage[]
  hidden: SidebarPage[]
  visiblePages: SidebarPageEntry[]
  hiddenPages: SidebarPageEntry[]
  availablePages: SidebarPageEntry[]
  active: SidebarPage | 'newSession' | null
  activeSidebarPage: SidebarPage | null
  moreActive: boolean
  /** Read with `useHasSessionDraft` by the row that marks it, so a draft renders that row alone. */
  newSessionDraftKey: string
  routineSignal: ReturnType<typeof strongestSignal>
  routineRunningCount: number
  routines: { end: ReactNode; name: string | undefined }
  marketplaceSignal: ReturnType<typeof deriveSidebarMarketplaceSignal>
  remoteDesktop: ReturnType<typeof useRemoteDesktopAvailability>
  openPage: (page: SidebarPageEntry) => void
}

/**
 * Shared navigation state and live signals used by both the Classic sidebar list and the Activity
 * bar icon column so order, hidden pages, active highlight, and signals stay strictly in sync.
 */
export function useSidebarNavModel(): SidebarNavModel {
  const { t } = useTranslation('sidebar')
  const labels = { newSession: t('nav.newSession'), more: t('nav.more') }
  const pages = useSidebarPages()
  const routines = useRoutinesRow()
  const remoteDesktop = useRemoteDesktopAvailability()
  const marketplaceSummary = useLocalMarketplaceSummary()
  const marketplaceSignal = deriveSidebarMarketplaceSignal(marketplaceSummary)
  const focusedPaneId = useViewStore((s) => s.layout.focus)
  const focusedPending = usePendingSession((s) => Boolean(s.byPane[focusedPaneId]))
  const current = useViewStore((s) => {
    if (s.settings.open) return null
    if (s.main.kind === 'new') return 'newSession'
    return pages.find((page) => page.shows(s.main))?.key ?? null
  })
  const openMarketplaceSmart = () => {
    const { main, settings, marketplaceVisited } = useViewStore.getState()
    if (
      !marketplaceVisited &&
      main.kind !== 'marketplace' &&
      (marketplaceSummary.attentionCount > 0 || marketplaceSummary.updateCount > 0)
    ) {
      openLocalMarketplaceInbox()
      return
    }
    if (main.kind === 'marketplace' && !settings.open) {
      return
    }
    openMarketplace()
  }
  const openPage = (page: SidebarPageEntry) => {
    if (page.key === 'marketplace') openMarketplaceSmart()
    else page.open()
  }
  const routineRun = useRoutineRunShown()
  // 当聚焦 pane 正展示「正在启动会话」视图时，取消「新建会话」的高亮，提示可随时点击再开新会话。
  const resolvedCurrent = current === 'newSession' && focusedPending ? null : current
  const active = resolvedCurrent ?? (routineRun ? 'routines' : null)
  const chosen = useSettingsStore(
    useShallow((s) => ({
      stored: s.settings.appearance.sidebarOrder,
      hidden: s.settings.appearance.sidebarHidden,
    })),
  )
  const layout = useThemeLayout('sidebar.pages')
  const byKey = new Map(pages.map((page) => [page.key, page]))
  const { order, hidden } = arrangePages(chosen.stored, chosen.hidden, [...byKey.keys()], layout)
  const entries = (keys: readonly SidebarPage[]) => keys.flatMap((key) => byKey.get(key) ?? [])
  const split = partitionSidebarPages(
    order,
    hidden,
    order.filter((key) => !byKey.has(key)),
  )
  const visiblePages = entries(split.visible)
  const hiddenPages = entries(split.hidden)
  const availablePages = entries(order)
  const activeSidebarPage: SidebarPage | null = active && active !== 'newSession' ? active : null
  const moreActive = isHiddenSidebarPageActive(activeSidebarPage, split.hidden)
  const newSessionDraftKey = useCurrentNewSessionDraftKey()

  return {
    labels,
    order,
    hidden,
    visiblePages,
    hiddenPages,
    availablePages,
    active,
    activeSidebarPage,
    moreActive,
    newSessionDraftKey,
    routineSignal: routines.signal,
    routineRunningCount: routines.runningCount,
    routines: { end: routines.end, name: routines.name },
    marketplaceSignal,
    remoteDesktop,
    openPage,
  }
}

/** App Shell's row, which is a button. */
type RowButton = ReactElement<ComponentProps<'button'>>

/**
 * The sidebar's menu for App Shell: New session, then the pages Settings shows, in its order, with
 * the row the main area shows marked, and at the rows' ends New session's shortcut, Overview's
 * count of what is for the user and the Routines and Usage rows' marks.
 */
export function useSidebarNav(): Pick<AppShellProps, 'nav' | 'active' | 'onNavigate'> {
  const { t } = useTranslation('sidebar')
  const {
    labels,
    visiblePages,
    hiddenPages,
    active,
    activeSidebarPage,
    moreActive,
    newSessionDraftKey,
    routines,
    marketplaceSignal,
    remoteDesktop,
    openPage,
  } = useSidebarNavModel()
  const usageEnd = useUsageEnd()
  const newSessionShortcut = useFormattedShortcut('newSession')
  const themed = useThemeComponent('sidebar.pages')
  const hover = useThemeLayout('sidebar.pages')?.hover
  /** The row as the theme draws it, or App Shell's own. */
  const draw = (
    row: ReactElement,
    {
      id,
      label,
      icon,
    }: { id: SidebarPage | 'newSession' | 'more'; label: string; icon: IconSvgElement },
    end: ReactNode,
    detail?: string,
    draft = false,
  ): ReactElement => {
    if (!themed) {
      return hover?.includes(id)
        ? cloneElement(row as RowButton, { 'data-theme-hover': '' } as ComponentProps<'button'>)
        : row
    }
    return (
      <ThemedControl
        of={themed}
        control={row as RowButton}
        data={{
          id,
          label,
          current: id === 'more' ? moreActive : active === id,
          detail,
          draft,
          shortcut: id === 'newSession' ? newSessionShortcut || undefined : undefined,
        }}
        parts={{ icon: (size = 16) => <Icon icon={icon} size={size} />, end }}
        {...(hover?.includes(id) ? { 'data-theme-hover': '' } : undefined)}
      />
    )
  }
  const overviewEnd = ({ overviewWaiting, overviewUnread }: OverviewNumbers): PageEnd => ({
    end:
      overviewWaiting > 0 || overviewUnread > 0 ? (
        <OverviewBadge waiting={overviewWaiting} unread={overviewUnread} />
      ) : undefined,
    detail:
      overviewWaiting > 0
        ? t('activityBar.signals.overviewWaiting', { count: overviewWaiting })
        : overviewUnread > 0
          ? t('activityBar.signals.overviewUnread', { count: overviewUnread })
          : undefined,
  })
  const ends: Record<Exclude<OwnSidebarPage, 'overview'>, PageEnd> = {
    artifacts: {},
    routines: { end: routines.end, ariaLabel: routines.name, detail: routines.name },
    marketplace: {
      end: marketplaceSignal ? (
        <MarketplaceSignalMark signal={marketplaceSignal} onClick={openLocalMarketplaceInbox} />
      ) : undefined,
    },
    usage: { end: usageEnd },
    remoteDesktop: {
      end: (
        <RemoteDesktopSignalMark
          liveCount={remoteDesktop.liveCount}
          pausedCount={remoteDesktop.pausedCount}
          agentCount={remoteDesktop.agentCount}
        />
      ),
    },
  }
  const endOf = (
    key: Exclude<SidebarPage, 'overview'>,
    badge: SidebarPageEntry['badge'],
  ): PageEnd => {
    if (isOwnSidebarPage(key)) return ends[key]
    return badge === null ? {} : { end: <PluginBadgeMark badge={badge} /> }
  }
  const newSessionTooltip = (
    <>
      <span>{t('row.draftTooltip')}</span>
      {newSessionShortcut && (
        <span className="shrink-0 whitespace-pre opacity-60">{` ${newSessionShortcut}`}</span>
      )}
    </>
  )
  const newSessionEnd = (drafted: boolean) =>
    drafted ? (
      <NavDraftPill active={active === 'newSession'} />
    ) : (
      <NavShortcut formatted={newSessionShortcut} />
    )
  const moreEnd =
    hiddenPages.some((page) => page.key === 'marketplace') && marketplaceSignal ? (
      <MarketplaceSignalMark signal={marketplaceSignal} />
    ) : undefined
  const nav: ShellNavItem[] = [
    {
      id: 'newSession',
      label: labels.newSession,
      icon: PencilEdit02Icon,
      end: <DraftHeld draftKey={newSessionDraftKey}>{newSessionEnd}</DraftHeld>,
      wrap: (row) => (
        <DraftHeld draftKey={newSessionDraftKey}>
          {(drafted) => (
            <NavMenu
              row={draw(
                drafted
                  ? cloneElement(row as RowButton, {
                      'aria-label': `${labels.newSession} — ${t('row.draftTooltip')}`,
                    })
                  : row,
                { id: 'newSession', label: labels.newSession, icon: PencilEdit02Icon },
                newSessionEnd(drafted),
                drafted ? t('row.draftTooltip') : undefined,
                drafted,
              )}
              tooltip={drafted ? newSessionTooltip : undefined}
            />
          )}
        </DraftHeld>
      ),
    },
    ...visiblePages.map((page): ShellNavItem => {
      const { key: id, icon } = page
      const label = page.title ?? page.label
      const menuOf = (row: ReactElement, { end, detail }: PageEnd) => (
        <NavMenu
          row={draw(row, { id, label, icon }, end, detail)}
          page={page}
          tooltip={page.hostLabel ? label : undefined}
        />
      )
      if (id === 'overview') {
        return {
          id,
          label,
          icon,
          end: <OverviewHeld>{(numbers) => overviewEnd(numbers).end}</OverviewHeld>,
          ariaLabel: page.title,
          wrap: (row) => (
            <OverviewHeld>{(numbers) => menuOf(row, overviewEnd(numbers))}</OverviewHeld>
          ),
        }
      }
      const pageEnd = endOf(id, page.badge)
      return {
        id,
        label,
        icon,
        end: pageEnd.end,
        ariaLabel: pageEnd.ariaLabel ?? page.title,
        wrap: (row) => menuOf(row, pageEnd),
      }
    }),
    ...(hiddenPages.length > 0
      ? [
          {
            id: 'more',
            label: labels.more,
            icon: MoreHorizontalIcon,
            ariaLabel: t('nav.moreAria'),
            noNavigate: true,
            end: moreEnd,
            wrap: (row: ReactElement) => (
              <HiddenPagesMenu
                row={draw(
                  row,
                  { id: 'more', label: labels.more, icon: MoreHorizontalIcon },
                  moreEnd,
                )}
                pages={hiddenPages}
                activePage={activeSidebarPage}
                marketplaceSignal={marketplaceSignal}
                onOpen={openPage}
              />
            ),
          },
        ]
      : []),
  ]
  return {
    nav,
    active: moreActive ? 'more' : (active ?? undefined),
    onNavigate: (id) => {
      if (id === 'newSession') return newSession()
      const page = visiblePages.find(({ key }) => key === id)
      if (page) openPage(page)
    },
  }
}

/** Reactive draft key matching `currentNewSessionDraft()` for the global New session nav row. */
function useCurrentNewSessionDraftKey(): string {
  const { main, newSessionDraft, projectPath } = useViewStore(
    useShallow((s) => ({
      main: s.main.kind === 'new' ? s.main : null,
      newSessionDraft: s.newSessionDraft,
      projectPath: s.projectPath,
    })),
  )
  const projects = useProjectsStore((s) => s.projects)
  return useMemo(
    () => resolveCurrentNewSessionDraft({ main, newSessionDraft, projectPath }, projects),
    [main, newSessionDraft, projectPath, projects],
  )
}

/** Whether the main area shows a session a routine ran, which the Routines row stands for. */
function useRoutineRunShown(): boolean {
  const id = useViewStore((s) =>
    s.main.kind === 'session' && !s.settings.open ? s.main.sessionId : null,
  )
  return useSessionsStore((s) => (id ? s.byId[id]?.origin === 'routine' : false))
}

/** 侧边栏「定时任务」导航行尾部标：聚合展示当前可见主机的运行态圆点/计数与最高优先级状态。 */
function useRoutinesRow(): {
  end: ReactNode
  name: string | undefined
  signal: ReturnType<typeof strongestSignal>
  runningCount: number
} {
  const { t: tr } = useTranslation('routines')
  const routines = useOnlineShownRoutines()
  const signal = strongestSignal(routines)
  const runningCount = runningRoutinesCount(routines)
  if (!signal) return { end: undefined, name: undefined, signal: null, runningCount }
  const detail =
    runningCount > 0 && signal.kind !== 'running'
      ? tr('signal.withRunning', {
          signal: signalText(signal),
          running: tr('signal.running', { count: runningCount }),
        })
      : signalText(signal)
  return {
    end: <RoutineSignalMark signal={signal} runningCount={runningCount} />,
    name: tr('signal.name', { signal: detail }),
    signal,
    runningCount,
  }
}

/** The Usage row's end: today's tokens, cost or plan limit, as Settings chooses. */
function useUsageEnd(): ReactNode {
  const end = useSettingsStore((s) => s.settings.usage.sidebar)
  return end === 'today' ? (
    <TodayTokens />
  ) : end === 'cost' ? (
    <TodayCost />
  ) : end === 'limit' ? (
    <TightestLimit />
  ) : undefined
}
