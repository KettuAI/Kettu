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
import type { SidebarPage } from '@shared/settings'
import { deriveSidebarMarketplaceSignal } from '@shared/marketplace-updates'
import { isHiddenSidebarPageActive, partitionSidebarPages } from '@shared/sidebar-nav-hidden'
import { newSession, resolveCurrentNewSessionDraft } from '@renderer/app/actions'
import { Icon, type AppShellProps, type ShellNavItem } from '@renderer/components/affect/app-shell'
import { useLocalMarketplaceSummary } from '@renderer/features/marketplace/hooks'
import { useOverviewBadge } from '@renderer/features/overview/use-overview'
import { useRemoteDesktopAvailability } from '@renderer/features/remote-desktop/remote-desktop-availability'
import {
  runningRoutinesCount,
  strongestSignal,
  signalText,
} from '@renderer/features/routines/model'
import { useShownRoutines } from '@renderer/features/routines/window-routines'
import { useHasSessionDraft } from '@renderer/features/session/composer/drafts'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { formatShortcut } from '@renderer/lib/platform'
import { usePendingSession } from '@renderer/stores/pending-sessions'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { openMarketplace, useViewStore } from '@renderer/stores/view'
import {
  MarketplaceSignalMark,
  NavDraftPill,
  NavShortcut,
  OverviewBadge,
  RemoteDesktopSignalMark,
  RoutineSignalMark,
  TightestLimit,
  TodayCost,
  TodayTokens,
} from './nav-ends'
import { HiddenPagesMenu, NavMenu } from './nav-menu'
import { arrangePages, OPEN_PAGE, PAGE_ICON } from './sidebar-pages'

export interface SidebarNavModel {
  labels: Record<SidebarPage | 'newSession' | 'more', string>
  order: SidebarPage[]
  hidden: SidebarPage[]
  visiblePages: SidebarPage[]
  hiddenPages: SidebarPage[]
  availablePages: SidebarPage[]
  active: SidebarPage | 'newSession' | null
  activeSidebarPage: SidebarPage | null
  moreActive: boolean
  hasNewSessionDraft: boolean
  overviewWaiting: number
  routineSignal: ReturnType<typeof strongestSignal>
  routineRunningCount: number
  routines: { end: ReactNode; name: string | undefined }
  marketplaceSignal: ReturnType<typeof deriveSidebarMarketplaceSignal>
  remoteDesktop: ReturnType<typeof useRemoteDesktopAvailability>
  openPage: (page: SidebarPage) => void
  openMarketplaceSmart: () => void
}

/**
 * Shared navigation state and live signals used by both the Classic sidebar list and the Activity
 * bar icon column so order, hidden pages, active highlight, and signals stay strictly in sync.
 */
export function useSidebarNavModel(): SidebarNavModel {
  const { t } = useTranslation('sidebar')
  const { t: tu } = useTranslation('usage')
  const { t: trd } = useTranslation('remoteDesktop')
  const labels = {
    newSession: t('nav.newSession'),
    more: t('nav.more'),
    overview: t('nav.overview'),
    artifacts: t('nav.artifacts'),
    routines: t('nav.routines'),
    marketplace: t('nav.marketplace'),
    usage: tu('nav.usage'),
    remoteDesktop: trd('title'),
  }
  const routines = useRoutinesRow()
  const overviewBadge = useOverviewBadge()
  const remoteDesktop = useRemoteDesktopAvailability()
  const marketplaceSummary = useLocalMarketplaceSummary()
  const marketplaceSignal = deriveSidebarMarketplaceSignal(marketplaceSummary)
  const focusedPaneId = useViewStore((s) => s.layout.focus)
  const focusedPending = usePendingSession((s) => Boolean(s.byPane[focusedPaneId]))
  const current = useViewStore((s) => {
    if (s.settings.open) return null
    const main = s.main
    if (main.kind === 'new') return 'newSession'
    if (main.kind === 'overview') return 'overview'
    if (main.kind === 'artifacts' || (main.kind === 'artifact' && main.back.kind === 'artifacts'))
      return 'artifacts'
    if (main.kind === 'routines' || main.kind === 'routine') return 'routines'
    if (main.kind === 'marketplace') return 'marketplace'
    if (main.kind === 'usage') return 'usage'
    if (main.kind === 'remote-desktop-hub' || main.kind === 'remote-desktop') return 'remoteDesktop'
    return null
  })
  const openMarketplaceSmart = () => {
    if (current !== 'marketplace') {
      if (marketplaceSummary.attentionCount > 0 || marketplaceSummary.updateCount > 0) {
        openMarketplace({ tab: 'installed' })
        return
      }
    }
    OPEN_PAGE.marketplace()
  }
  const openPage = (page: SidebarPage) => {
    if (page === 'marketplace') {
      openMarketplaceSmart()
      return
    }
    OPEN_PAGE[page]()
  }
  const routineRun = useRoutineRunShown()
  // 当聚焦 pane 正展示「正在启动会话」视图时，取消「新建会话」的高亮，提示可随时点击再开新会话。
  const resolvedCurrent = current === 'newSession' && focusedPending ? null : current
  const active = resolvedCurrent ?? (routineRun ? 'routines' : null)
  const chosen = useSettingsStore(
    useShallow((s) => ({
      order: s.settings.appearance.sidebarOrder,
      hidden: s.settings.appearance.sidebarHidden,
    })),
  )
  const layout = useThemeLayout('sidebar.pages')
  const { order, hidden } = useMemo(
    () => arrangePages(chosen.order, chosen.hidden, layout),
    [chosen, layout],
  )
  const unavailable: SidebarPage[] = remoteDesktop.available ? [] : ['remoteDesktop']
  const { visible: visiblePages, hidden: hiddenPages } = partitionSidebarPages(
    order,
    hidden,
    unavailable,
  )
  const availablePages = useMemo(
    () => order.filter((page) => !unavailable.includes(page)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [order, remoteDesktop.available],
  )
  const activeSidebarPage: SidebarPage | null = active && active !== 'newSession' ? active : null
  const moreActive = isHiddenSidebarPageActive(activeSidebarPage, hiddenPages)
  const newSessionDraftKey = useCurrentNewSessionDraftKey()
  const hasNewSessionDraft = useHasSessionDraft(newSessionDraftKey)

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
    hasNewSessionDraft,
    overviewWaiting: overviewBadge.waiting,
    routineSignal: routines.signal,
    routineRunningCount: routines.runningCount,
    routines: { end: routines.end, name: routines.name },
    marketplaceSignal,
    remoteDesktop,
    openPage,
    openMarketplaceSmart,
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
    order,
    visiblePages,
    hiddenPages,
    active,
    activeSidebarPage,
    moreActive,
    hasNewSessionDraft,
    overviewWaiting,
    routines,
    marketplaceSignal,
    remoteDesktop,
    openPage,
    openMarketplaceSmart,
  } = useSidebarNavModel()
  const usageEnd = useUsageEnd()
  const themed = useThemeComponent('sidebar.pages')
  const hover = useThemeLayout('sidebar.pages')?.hover
  /** The row as the theme draws it, or App Shell's own. */
  const draw = (
    row: ReactElement,
    id: SidebarPage | 'newSession' | 'more',
    icon: IconSvgElement,
    end: ReactNode,
    detail?: string,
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
          label: labels[id],
          current: id === 'more' ? moreActive : active === id,
          detail,
          draft: id === 'newSession' && hasNewSessionDraft,
          shortcut: id === 'newSession' ? formatShortcut('Mod+N') : undefined,
        }}
        parts={{ icon: (size = 16) => <Icon icon={icon} size={size} />, end }}
        {...(hover?.includes(id) ? { 'data-theme-hover': '' } : undefined)}
      />
    )
  }
  const ends: Record<SidebarPage, Pick<ShellNavItem, 'end' | 'ariaLabel'> & { detail?: string }> = {
    overview: {
      end: overviewWaiting > 0 ? <OverviewBadge waiting={overviewWaiting} /> : undefined,
      detail:
        overviewWaiting > 0
          ? t('activityBar.signals.overviewWaiting', { count: overviewWaiting })
          : undefined,
    },
    artifacts: {},
    routines: { end: routines.end, ariaLabel: routines.name, detail: routines.name },
    marketplace: {
      end: marketplaceSignal ? <MarketplaceSignalMark signal={marketplaceSignal} /> : undefined,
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
  const newSessionTooltip = hasNewSessionDraft ? (
    <>
      <span>{t('row.draftTooltip')}</span>
      <span className="shrink-0 whitespace-pre opacity-60">{` ${formatShortcut('Mod+N')}`}</span>
    </>
  ) : undefined
  const newSessionEnd = hasNewSessionDraft ? (
    <NavDraftPill active={active === 'newSession'} />
  ) : (
    <NavShortcut keys="Mod+N" />
  )
  const moreEnd =
    hiddenPages.includes('marketplace') && marketplaceSignal ? (
      <MarketplaceSignalMark signal={marketplaceSignal} />
    ) : undefined
  const nav: ShellNavItem[] = [
    {
      label: labels.newSession,
      icon: PencilEdit02Icon,
      end: newSessionEnd,
      ariaLabel: hasNewSessionDraft ? `${labels.newSession} — ${t('row.draftTooltip')}` : undefined,
      wrap: (row) => (
        <NavMenu
          row={draw(
            row,
            'newSession',
            PencilEdit02Icon,
            newSessionEnd,
            hasNewSessionDraft ? t('row.draftTooltip') : undefined,
          )}
          tooltip={newSessionTooltip}
        />
      ),
    },
    ...visiblePages.map((page) => ({
      label: labels[page],
      icon: PAGE_ICON[page],
      end: ends[page].end,
      ariaLabel: ends[page].ariaLabel,
      wrap: (row: ReactElement) => (
        <NavMenu
          row={draw(row, page, PAGE_ICON[page], ends[page].end, ends[page].detail)}
          page={page}
        />
      ),
    })),
    ...(hiddenPages.length > 0
      ? [
          {
            label: labels.more,
            icon: MoreHorizontalIcon,
            ariaLabel: t('nav.moreAria'),
            noNavigate: true,
            end: moreEnd,
            wrap: (row: ReactElement) => (
              <HiddenPagesMenu
                row={draw(row, 'more', MoreHorizontalIcon, moreEnd)}
                pages={hiddenPages}
                labels={labels}
                activePage={activeSidebarPage}
                marketplaceSignal={marketplaceSignal}
                onOpenMarketplace={openMarketplaceSmart}
              />
            ),
          },
        ]
      : []),
  ]
  return {
    nav,
    active: moreActive ? labels.more : active ? labels[active] : undefined,
    onNavigate: (label) => {
      if (label === labels.newSession) return newSession()
      const page = order.find((p) => labels[p] === label)
      if (!page) return
      openPage(page)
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
  const routines = useShownRoutines()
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
