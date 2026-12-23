// What the panel's pages, usage, routines and plugin widgets say, before anything draws it.

import { useContext } from 'react'
import Alert02Icon from '@hugeicons/core-free-icons/Alert02Icon'
import PieChartIcon from '@hugeicons/core-free-icons/PieChartIcon'
import PuzzleIcon from '@hugeicons/core-free-icons/PuzzleIcon'
import StackStarIcon from '@hugeicons/core-free-icons/StackStarIcon'
import Store01Icon from '@hugeicons/core-free-icons/Store01Icon'
import TimeScheduleIcon from '@hugeicons/core-free-icons/TimeScheduleIcon'
import type { IconSvgElement } from '@hugeicons/react'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import { TRAY_PAGES, type TrayPage, type TrayWidgetSize } from '@shared/tray'
import { pluginIcon } from '@renderer/features/slots/plugin-icon'
import { PanelApiContext } from './context'
import { clockTime, compactTokens, hourBucketLabel, usdText, weekdayLabel } from './format'
import { t } from './i18n'
import {
  buildTrayUsageView,
  LIMITS_FADE_MS,
  limitsView,
  routinesSummary,
  trayPages,
  trayUsageBounds,
  type LimitsView,
  type TrayUsageBar,
  type TrayUsageRange,
} from './model'
import { trayUsageDisplay, usageScopeOf, useTrayStore } from './store'

export const PAGE_ICON: Record<TrayPage, IconSvgElement> = {
  usage: PieChartIcon,
  routines: TimeScheduleIcon,
  artifacts: StackStarIcon,
  marketplace: Store01Icon,
}

/** The pages the panel offers: the sidebar's, or all once the sidebar hides every one. */
export function useShownPages(): readonly TrayPage[] {
  const order = useTrayStore((s) => s.settings!.appearance.sidebarOrder)
  const hidden = useTrayStore((s) => s.settings!.appearance.sidebarHidden)
  const visible = trayPages(order, hidden)
  return visible.length > 0 ? visible : TRAY_PAGES
}

/** The usage widget's figures. Only its large size can show the week in place of today. */
export function useUsage(size: TrayWidgetSize, range: TrayUsageRange, now: number) {
  const agents = useTrayStore((s) => s.agents)
  const scope = useTrayStore((s) => usageScopeOf(s.settings))
  const todaySlice = useTrayStore((s) => s.usageToday)
  const weekSlice = useTrayStore((s) => s.usageWeek)
  const usageStatus = useTrayStore((s) => s.usageStatus)
  const tokenUnit = useTrayStore((s) => s.settings!.usage.tokenUnit)
  const addedAgents = useTrayStore((s) => s.settings?.addedAgents)

  const scanning = Boolean(usageStatus?.scanning)
  const todayStart = trayUsageBounds(now).todayStart
  const todayInfo = trayUsageDisplay(todaySlice, scope, todayStart)
  const weekInfo = trayUsageDisplay(weekSlice, scope, todayStart)
  const viewOf = (which: TrayUsageRange, start: number | null) =>
    buildTrayUsageView(
      which,
      weekInfo.summary,
      todayInfo.summary,
      agents,
      start ?? todayStart,
      addedAgents,
    )
  const todayView = viewOf('today', todayInfo.todayStart)
  const weekView = viewOf('7d', weekInfo.todayStart)
  const week = size === '4x2' && range === '7d'
  const active = week ? weekView : todayView
  const activeInfo = week ? weekInfo : todayInfo
  const activeError = activeInfo.error !== null && activeInfo.summary === null
  const todayError = todayInfo.error !== null && todayInfo.summary === null
  const showingLoading = (activeInfo.loading || scanning) && active.empty && !activeError
  return {
    tokenUnit,
    scanning,
    todayView,
    weekView,
    active,
    activeInfo,
    activeError,
    todayError,
    showingLoading,
  }
}

/** What a bar says: its day or hour, its amount, and the other of cost and tokens. */
export function barTexts(
  bar: TrayUsageBar,
  range: TrayUsageRange,
  unit: 'cost' | 'tokens',
  tokenUnit: 'locale' | 'kmb',
): { label: string; value: string; detail: string } {
  return {
    label: range === 'today' ? hourBucketLabel(bar.from) : weekdayLabel(bar.from),
    value: unit === 'cost' ? usdText(bar.cost ?? 0) : compactTokens(bar.tokens, tokenUnit),
    detail:
      unit === 'cost'
        ? compactTokens(bar.tokens, tokenUnit)
        : bar.cost !== null
          ? usdText(bar.cost)
          : bar.tokens > 0
            ? t('usage.noPrice')
            : '',
  }
}

/** The limits the panel lists, and whether they are old. */
export function useLimits(now: number): { limits: LimitsView; stale: boolean } {
  const agents = useTrayStore((s) => s.agents)
  const others = useTrayStore((s) => s.hostAgents)
  const addedAgents = useTrayStore((s) => s.settings?.addedAgents)
  const limits = limitsView(agents, others, now, addedAgents)
  return { limits, stale: limits.readAt !== null && now - limits.readAt >= LIMITS_FADE_MS }
}

export function useRoutines(now: number) {
  const routines = useTrayStore((s) => s.routines)
  const summary = routinesSummary(Object.values(routines))
  const nextText =
    summary.nextRunAt !== null
      ? t('routines.next', { time: clockTime(summary.nextRunAt, now) })
      : null
  const status =
    summary.kind === 'waiting'
      ? t('routines.waiting', { count: summary.count })
      : summary.kind === 'running'
        ? t('routines.running')
        : summary.kind === 'failed'
          ? t('routines.failed', { count: summary.count })
          : t('routines.active', { count: summary.activeCount })
  const sub =
    summary.kind === 'running'
      ? summary.name
      : summary.kind === 'failed' && summary.name
        ? summary.name
        : (nextText ?? t('routines.noneScheduled'))
  return { summary, nextText, status, sub }
}

/**
 * What a plugin's script says on its tile. One that says nothing keeps its name, one that failed
 * says so, and one whose plugin is off or gone waits for it, or to be taken off the panel.
 */
export function usePlugin(kind: PluginSlotKey) {
  const api = useContext(PanelApiContext)!
  const entry = useTrayStore((s) => s.tiles.find((tile) => tile.key === kind))
  const shows = entry?.shows ?? null
  const item = shows?.ok ? shows.items[0] : undefined
  const failed = shows?.ok === false
  const icon = item?.icon ?? entry?.icon
  return {
    failed,
    gone: !entry,
    icon: failed ? Alert02Icon : icon ? pluginIcon(icon) : PuzzleIcon,
    title: item?.text ?? entry?.title ?? t('widgets.plugin'),
    note: failed
      ? t('widgets.pluginFailed')
      : entry
        ? (item?.detail ?? (item ? entry.title : entry.plugin))
        : t('widgets.pluginGone'),
    value:
      item?.value ?? (item?.progress === undefined ? undefined : `${Math.round(item.progress)}%`),
    progress: item?.progress,
    tone: item?.tone,
    tip: entry ? `${entry.plugin} · ${entry.title}` : undefined,
    open: () => {
      if (!entry) return
      api.tray.open({
        kind: 'plugin',
        entry: kind,
        ...(item?.id === undefined ? {} : { item: item.id }),
      })
    },
  }
}
