// Usage page: a single header, two summary tiles switching between usage statistics and plan
// quota, a sticky view-specific toolbar, and the active view below.

import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  ChartLineData01Icon,
  Clock01Icon,
  CodeIcon,
  ComputerIcon,
  CpuIcon,
  DatabaseIcon,
  Download04Icon,
  FilterIcon,
  Folder01Icon,
  GridTableIcon,
  InformationCircleIcon,
  Layers01Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { AgentId } from '@shared/thread'
import type { UsageScope, UsageSource } from '@shared/usage'
import { countedSpan } from '@shared/plan-quota'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { AgentMarkHost } from '@renderer/components/agents/agent-mark-host'
import { useRefresh } from '@renderer/components/refresh'
import { RefreshIcon as RefreshMark } from '@renderer/components/refresh-icon'
import { Trans } from '@renderer/components/trans'
import { Bar } from '@renderer/components/ui/bar'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { EmptyNote } from '@renderer/components/ui/empty'
import { chosenHost } from '@renderer/features/account/model'
import { notifyOverlayGeometryChange } from '@renderer/features/browser/overlay-cover'
import { Notice } from '@renderer/features/routines/kit'
import { openHostSettingsRow } from '@renderer/features/settings/host-sections'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { PageHead } from '@renderer/features/shell/top-bar'
import { useToolbarStore } from '@renderer/features/shell/toolbar-model'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { CardSlot } from '@renderer/features/slots/card-slot'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { basename, bytes, clockTime, longAgo, tokens, usd } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useHostContext } from '@renderer/lib/host-features'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useClock, useNow } from '@renderer/lib/use-now'
import { useBackLayer } from '@renderer/stores/back-layers'
import {
  cachedHostScopeOf,
  hostScope,
  HostScopeContext,
  LOCAL_SCOPE,
  subscribeHostUsageStatus,
  useHostScope,
  type HostScope,
} from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { useOverlayPresence } from '@renderer/stores/overlays'
import { openReport } from '@renderer/stores/report'
import {
  loadUsagePage,
  setUsageFilters,
  setUsageHostFilter,
  setUsageUi,
  setUsageView,
  syncUsage,
  syncUsageHosts,
  triggerUsageFocusSync,
  usageDayTurned,
  usagePageShown,
  useUsageHost,
  useUsageHostAway,
  useUsageStore,
  type UsageBreakdownGrouping,
  type UsagePage as PageData,
  type UsageTileSnapshot,
  type UsageTrendLegendState,
  type UsageViewMode,
} from '@renderer/stores/usage'
import { returnedTo, THIS_COMPUTER, useViewStore } from '@renderer/stores/view'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { Activity } from './activity'
import { useBarReading } from './bar-reading'
import { Bars } from './bars'
import { BreakdownCard } from './breakdown'
import type { UsageExportFormat } from './export'
import { FigureCards, type HourTotals } from './figures'
import { pageOfPlaces } from './merge'
import { MissingHosts } from './missing-hosts'
import {
  addDays,
  clocksChange,
  dayOf,
  dayTotals,
  figures,
  firstDayOfWeek,
  hourBars,
  hourValues,
  hoursSoFar,
  isSingleAgentFilter,
  matchesAgentFilter,
  metricKind,
  presets,
  RANGE_KINDS,
  TILE_SPARK_DAYS,
  trend,
  wholeDays,
  type AgentFilter,
  type DayTotal,
  type Metric,
  type RangeKind,
  type TrendBar,
  type TrendUnit,
  type WindowChoice,
} from './model'
import { QuotaSummaryTile, QuotaToolbar, QuotaView } from './plan-limits'
import {
  quotaPool,
  quotaRangeName,
  useFollowAccountPlaces,
  useFollowQuotaWindow,
  useQuotaAccount,
  type QuotaAccount,
} from './quota-windows'
import { usePlanQuota, type PlanQuotaState } from './use-plan-quota'
import { usageAgentName } from './series'
import { dayText, momentText, useRangeText } from './text'
import { TimeOfDay } from './time-of-day'
import { TrendCard } from './trend'
import './usage.css'

/** A scan with less than this to read is over before its progress is worth showing. */
const IMPORT_SHOWN = 50_000_000
const DAY_MS = 86_400_000
/** The computer choice for every host added up; host ids never take this form. */
const ALL_HOSTS = '\nall'
const NO_USED: Readonly<Record<string, readonly AgentId[]>> = {}
const NO_TOTALS: DayTotal[] = []
/** A quicker read shows no loading, so a range switch does not flash. */
const LOADING_AFTER_MS = 200

// Lazy-load the custom date picker to avoid bloating initial Usage page evaluation.
const LazyDateRangePicker = lazyPart(() =>
  import('@renderer/components/affect/date-range-picker').then((m) => ({
    default: m.DateRangePicker,
  })),
)

function OverlayGeometryNotifier({ active }: { active: boolean }) {
  useLayoutEffect(() => {
    if (!active) return
    notifyOverlayGeometryChange()
    return () => notifyOverlayGeometryChange()
  }, [active])
  return null
}

/** Lightweight square calendar trigger before the date picker chunk finishes loading. */
function CalendarStubButton({
  label,
  expanded,
  onOpen,
  onPrefetch,
}: {
  label: string
  expanded: boolean
  onOpen?: () => void
  onPrefetch?: () => void
}) {
  return (
    <div className="k-u__cal">
      <button
        type="button"
        className="k-u__cal-stub"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={expanded}
        onPointerEnter={onPrefetch}
        onFocus={onPrefetch}
        onClick={onOpen}
      >
        <svg viewBox="0 0 24 24" className="k-u__cal-stub-icon" aria-hidden="true">
          <path d="M7 3v3M17 3v3M4.5 9.5h15M6 5h12a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
        </svg>
      </button>
    </div>
  )
}

/**
 * Usage page scoped to its own computer picker (defaulting to all computers), independent from
 * the sidebar and window host selection.
 */
export default function UsagePage() {
  const host = useUsageHost()
  const scope = host.kind === 'one' && host.hostId !== null ? hostScope(host.hostId) : LOCAL_SCOPE
  return (
    <HostScopeContext.Provider value={scope}>
      <AgentMarkHost.Provider value={scope.hostId}>
        <Page />
      </AgentMarkHost.Provider>
    </HostScopeContext.Provider>
  )
}

function Page() {
  const { t } = useTranslation('usage')
  const { useUsageStore: useStatusStore, useSettingsStore } = useHostScope()
  const unavailable = useStatusStore((s) => s.status?.unavailable ?? false)
  const importing = useStatusStore((s) => (s.status?.scanning?.bytes ?? 0) >= IMPORT_SHOWN)
  const fromComputer = useStatusStore((s) => !!s.status?.fromComputer)
  const settingsFromComputer = useSettingsStore((s) => s.settings.usage.fromComputer)
  const effectiveFromComputer = fromComputer || settingsFromComputer

  const view = useUsageStore((s) => s.view)
  const page = useUsageStore((s) => s.page)
  const tile = useUsageStore((s) => s.tile)
  const error = useUsageStore((s) => s.error)
  const rangeKind = useUsageStore((s) => s.filters.range.kind)
  const narrowed = useUsageStore(
    (s) =>
      (s.filters.scope === 'kettu' && effectiveFromComputer) ||
      s.filters.model !== null ||
      s.filters.project !== null,
  )
  const awayHost = useUsageHostAway()
  const away = awayHost !== null
  const resetSeq = useViewStore((s) => s.sidebarResetSeq.usage)
  const phone = usePhoneWindow()
  const cornerControlsWidth = useToolbarStore((s) => s.cornerControlsWidth)
  const rangeText = useRangeText()

  const scroller = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const usageTabRef = useRef<HTMLButtonElement>(null)
  const quotaTabRef = useRef<HTMLButtonElement>(null)
  const pendingRestore = useRef<number | null>(null)
  const scrollTopRef = useRef<number | null>(null)
  const prevResetSeqRef = useRef(resetSeq)
  const [stuck, setStuck] = useState(false)

  const idPrefix = useId()
  const usageTabId = `${idPrefix}-tab-usage`
  const quotaTabId = `${idPrefix}-tab-quota`
  const panelId = `${idPrefix}-panel`

  const hasPage = page !== null
  const quota = usePlanQuota(page?.used ?? NO_USED, view)
  const account = useQuotaAccount(quota, page?.used ?? NO_USED)
  useFollowQuotaWindow(account)
  useFollowAccountPlaces(account)
  const places = useUsageStore((s) => s.accountChip?.places)
  // The account's own figures; what the filters offer still comes from the whole page.
  const shownPage = useMemo(
    () => (page && places ? pageOfPlaces(page, places) : page),
    [page, places],
  )
  const waiting = useWaiting(page) && !away

  const allDays = useMemo(
    () => (page ? dayTotals(page.summary, page.starts, 'all') : NO_TOTALS),
    [page],
  )
  const used = useMemo(
    () => new Set(allDays.filter((d) => d.total > 0).map((d) => d.day)),
    [allDays],
  )

  // Track midnight rollover even while looking at the quota view so today's summary tile updates.
  const day = useClock(dayOf)
  useEffect(() => usageDayTurned(day), [day])

  useEffect(() => {
    usagePageShown(true)
    const onFocus = (): void => triggerUsageFocusSync()
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') triggerUsageFocusSync()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      if (
        scrollTopRef.current !== null &&
        useUsageStore.getState().ui.scrollTop !== scrollTopRef.current
      ) {
        setUsageUi({ scrollTop: scrollTopRef.current })
      }
      usagePageShown(false)
    }
  }, [])

  // Detect when the sticky toolbar touches the top edge of the scroller so its hairline appears.
  useEffect(() => {
    const root = scroller.current
    const sentinel = sentinelRef.current
    if (!root || !sentinel || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (!entry) return
        setStuck(
          !entry.isIntersecting &&
            entry.boundingClientRect.top <= root.getBoundingClientRect().top + 1,
        )
      },
      { root, threshold: 0 },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [])

  // Restore scroll position when returning from another page or session.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !hasPage) return
    pendingRestore.current = null
    if (!returnedTo({ kind: 'usage' })) return
    const savedTop = scrollTopRef.current ?? useUsageStore.getState().ui.scrollTop
    if (savedTop <= 0) return
    el.scrollTo({ top: savedTop })
    if (el.scrollTop >= savedTop - 2) return

    pendingRestore.current = savedTop
    const stop = () => {
      pendingRestore.current = null
      observer?.disconnect()
      window.clearTimeout(timer)
      el.removeEventListener('wheel', stop)
      el.removeEventListener('pointerdown', stop)
      el.removeEventListener('touchstart', stop)
      el.removeEventListener('keydown', stop)
    }
    const tryRestore = () => {
      if (pendingRestore.current === null) return
      el.scrollTo({ top: savedTop })
      if (el.scrollTop >= savedTop - 2) stop()
    }
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(tryRestore) : null
    if (observer) {
      observer.observe(el)
      for (const child of el.children) {
        if (child instanceof HTMLElement) observer.observe(child)
      }
    }
    el.addEventListener('wheel', stop, { passive: true })
    el.addEventListener('pointerdown', stop, { passive: true })
    el.addEventListener('touchstart', stop, { passive: true })
    el.addEventListener('keydown', stop)
    const timer = window.setTimeout(stop, 1500)
    return stop
  }, [hasPage])

  // Re-clicking Usage in the sidebar scrolls back to top while keeping view and filters.
  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return
    prevResetSeqRef.current = resetSeq
    pendingRestore.current = null
    scrollTopRef.current = 0
    setUsageUi({ scrollTop: 0 })
    scroller.current?.scrollTo({ top: 0 })
  }, [resetSeq])

  const switchView = (next: UsageViewMode, moveFocus = false) => {
    setUsageView(next)
    if (moveFocus) {
      const target = next === 'usage' ? usageTabRef.current : quotaTabRef.current
      target?.focus()
    }
  }

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      switchView(view === 'usage' ? 'quota' : 'usage', true)
    } else if (event.key === 'Home') {
      event.preventDefault()
      switchView('usage', true)
    } else if (event.key === 'End') {
      event.preventDefault()
      switchView('quota', true)
    }
  }

  const empty = !!page && page.summary.first === null && !narrowed
  const usageBare = (away && !page) || unavailable || empty
  const showToolbar = view === 'usage' ? !usageBare : quota.summary.kind !== 'none'
  const cornerStyle =
    phone && cornerControlsWidth != null
      ? ({ '--corner-controls': `${cornerControlsWidth}px` } as CSSProperties)
      : undefined

  let panelBody: ReactNode
  if (view === 'quota') {
    panelBody = (
      <>
        {awayHost !== null && <WindowHostAway hostId={awayHost.id} read={quota.cards.length > 0} />}
        <AwayContent away={away}>
          <QuotaView quota={quota} away={away} />
        </AwayContent>
      </>
    )
  } else if (away && !page) {
    panelBody = <WindowHostAway hostId={awayHost.id} read={false} />
  } else if (unavailable) {
    panelBody = <Unavailable />
  } else if (empty) {
    panelBody = importing ? <ImportProgress alone /> : <FirstRun />
  } else {
    panelBody = (
      <>
        {awayHost !== null && <WindowHostAway hostId={awayHost.id} read />}
        {error && <ReadFailed error={error} kept={!!page} />}
        {page && importing && <ImportProgress alone={false} />}
        {page && <ExternalLogsBanner />}
        <AwayContent away={away}>
          {shownPage && <MissingHosts page={shownPage} />}
          {shownPage?.unread ? null : shownPage ? (
            <Body
              page={shownPage}
              allDays={allDays}
              waiting={waiting}
              account={places ? account : null}
            />
          ) : (
            !error && <LoadingState />
          )}
        </AwayContent>
      </>
    )
  }

  const waitingMark = view === 'usage' && waiting && <Spinner className="k-u__wait" />
  const headTools = (
    <div className="k-u__top-end">
      <ComputerPicker />
      {view === 'quota' ? (
        <QuotaRefreshControl quota={quota} away={away} />
      ) : (
        <UsageSyncControl away={away} />
      )}
    </div>
  )

  return (
    <div data-kettu-region="usage" className="flex h-full flex-col">
      <PageHead page="usage" title={t('page.title')}>
        {waitingMark}
        {headTools}
      </PageHead>
      <div
        ref={scroller}
        className="k-u"
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop
          if (pendingRestore.current !== null && top < pendingRestore.current - 2) return
          scrollTopRef.current = top
        }}
      >
        {phone && (
          <header className="k-u__top" data-cornered style={cornerStyle}>
            <div className="k-u__top-lead">
              <h1 className="ui-as-page-title">{t('page.title')}</h1>
              {waitingMark}
            </div>
            {headTools}
          </header>
        )}

        <div className="k-u-tiles" role="tablist" aria-label={t('tabs.label')}>
          <UsageSummaryTile
            tile={tile}
            loading={!tile && !unavailable && !empty && !error && !away}
            selected={view === 'usage'}
            id={usageTabId}
            panelId={panelId}
            buttonRef={usageTabRef}
            onSelect={() => switchView('usage')}
            onKeyDown={handleTabKeyDown}
          />
          <QuotaSummaryTile
            quota={quota}
            selected={view === 'quota'}
            id={quotaTabId}
            panelId={panelId}
            buttonRef={quotaTabRef}
            onSelect={() => switchView('quota')}
            onKeyDown={handleTabKeyDown}
          />
        </div>

        <div ref={sentinelRef} aria-hidden className="k-u__sentinel" />

        {showToolbar && (
          <div
            className="k-u-bar"
            data-stuck={stuck || undefined}
            data-cornered={phone || undefined}
            style={cornerStyle}
          >
            {view === 'usage' ? (
              <>
                <div
                  className="k-u-bar__inner"
                  inert={away || undefined}
                  data-away={away || undefined}
                >
                  <RangeChoice page={page} used={used} />
                  {account && account.ranges.length > 0 && <WindowPicker account={account} />}
                  <span aria-hidden className="k-u-vr" />
                  <AgentFilterControl page={page} />
                  <SourcePicker />
                  <span className="k-u-bar__end">
                    {page && rangeKind !== 'custom' && page.filters.range.kind !== 'window' && (
                      <span className="k-u-bar__span k-num">
                        {rangeText(page.range.from, page.range.to)}
                      </span>
                    )}
                    <ExportMenu page={shownPage} waiting={waiting} />
                  </span>
                </div>
                {account && <WindowNote account={account} now={quota.now} />}
                <DrillFilterBar away={away} />
              </>
            ) : (
              <QuotaToolbar quota={quota} away={away} />
            )}
          </div>
        )}

        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={view === 'usage' ? usageTabId : quotaTabId}
          className="k-u__content"
        >
          {panelBody}
        </div>
      </div>
    </div>
  )
}

/** Splits a formatted compact count like "1.9B" into its digits and unit suffix. */
function splitCompactCount(value: string): { num: string; unit: string | null } {
  const match = /^([0-9.,]+)\s*([^\d.,\s].*)$/.exec(value.trim())
  if (!match) return { num: value, unit: null }
  return { num: match[1]!, unit: match[2]! }
}

const NO_TILE_DAYS: readonly number[] = Array.from({ length: TILE_SPARK_DAYS }, () => 0)

/**
 * Usage summary tile: today's tokens, last-30-days total and est. cost, and a 30-day sparkline. The
 * day under the pointer takes the place of today and of the total.
 */
function UsageSummaryTile({
  tile,
  loading,
  selected,
  id,
  panelId,
  buttonRef,
  onSelect,
  onKeyDown,
}: {
  tile: UsageTileSnapshot | null
  loading: boolean
  selected: boolean
  id: string
  panelId: string
  buttonRef?: RefObject<HTMLButtonElement | null>
  onSelect: () => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const reading = useBarReading(TILE_SPARK_DAYS)
  const read = tile && reading.at !== null ? tile.days[reading.at] : undefined

  let num: ReactNode
  let foot: ReactNode
  let viz: ReactNode

  if (loading) {
    num = <span aria-hidden className="k-u-tile__sknum" />
    foot = <span aria-hidden className="k-u-tile__skfoot" />
    viz = (
      <span
        aria-hidden
        className="k-u-spark"
        data-skeleton=""
        style={{ '--n': TILE_SPARK_DAYS, '--gap': '2px' } as CSSProperties}
      >
        {Array.from({ length: TILE_SPARK_DAYS }, (_, i) => (
          <i key={i} style={{ height: `${24 + ((i * 19) % 52)}%` }} />
        ))}
      </span>
    )
  } else {
    const todayCount = tile?.todayTokens ?? 0
    const last30Tokens = tile?.last30Tokens ?? 0
    const last30Cost = tile?.last30Cost ?? null
    const { num: digits, unit } = splitCompactCount(tokens(read?.tokens ?? todayCount, tokenUnit))

    num = (
      <>
        <span>
          {digits}
          {unit && <small>{unit}</small>}
        </span>
        <em>{read && read.day !== tile?.today ? dayText(read.day) : t('tabs.todayTokens')}</em>
      </>
    )
    if (read) {
      foot =
        read.tokens === 0 ? (
          t('figures.none')
        ) : (
          <Trans
            t={t}
            i18nKey={read.cost ? 'tabs.dayCost' : 'tabs.day'}
            values={{
              count: read.requests,
              requests: tokens(read.requests, tokenUnit),
              cost: usd(read.cost ?? 0),
            }}
            components={{ b: <b /> }}
          />
        )
    } else if (last30Tokens === 0) {
      foot = t('tabs.noRecentUsage')
    } else if (last30Cost !== null && last30Cost > 0) {
      foot = (
        <Trans
          t={t}
          i18nKey="tabs.last30Cost"
          values={{ tokens: tokens(last30Tokens, tokenUnit), cost: usd(last30Cost) }}
          components={{ b: <b /> }}
        />
      )
    } else {
      foot = (
        <Trans
          t={t}
          i18nKey="tabs.last30"
          values={{ tokens: tokens(last30Tokens, tokenUnit) }}
          components={{ b: <b /> }}
        />
      )
    }
    viz = (
      <Bars values={tile ? tile.days.map((day) => day.tokens) : NO_TILE_DAYS} reading={reading} />
    )
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      role="tab"
      id={id}
      aria-selected={selected}
      aria-controls={panelId}
      tabIndex={selected ? 0 : -1}
      className="k-u-tile"
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <span className="k-u-tile__txt">
        <span className="k-u-tile__head">
          <Icon icon={ChartLineData01Icon} size={15} />
          <b>{t('tabs.usage')}</b>
          {!selected && (
            <span className="k-u-tile__go">
              <Icon icon={ArrowRight01Icon} size={14} />
            </span>
          )}
        </span>
        <span className="k-u-tile__num k-num">{num}</span>
        <span className="k-u-tile__foot">{foot}</span>
      </span>
      <span className="k-u-tile__viz">{viz}</span>
    </button>
  )
}

/** Quota freshness timestamp and refresh button in the page header. */
function QuotaRefreshControl({ quota, away }: { quota: PlanQuotaState; away: boolean }) {
  const { t } = useTranslation('usage')
  const state = quota.reading
    ? t('quota.readingTime')
    : quota.readAt > 0
      ? t('limits.read', { ago: longAgo(quota.readAt, quota.now) })
      : null
  return (
    <span className="k-u__fresh" inert={away || undefined} data-away={away || undefined}>
      {state && <span className="k-u-synced">{state}</span>}
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="k-u-ibtn k-u__sync"
              aria-label={state ? `${t('quota.refresh')}: ${state}` : t('quota.refresh')}
              aria-busy={quota.reading || undefined}
              disabled={quota.reading || away}
              onClick={() => void quota.refreshAll()}
            />
          }
        >
          <RefreshMark phase={quota.reading ? 'turning' : 'idle'} className="size-[15px]" />
        </TooltipTrigger>
        <TooltipContent className="max-w-80 flex-col items-start">
          <b>{t('quota.refresh')}</b>
          {state && <span>{state}</span>}
        </TooltipContent>
      </Tooltip>
    </span>
  )
}

/** Aggregates usage sync state across all online hosts when viewing "All computers". */
function useAllHostsSyncSnapshot(enabled: boolean): {
  fromComputerHosts: (string | null)[]
  hasKettuOnlyOnlineHost: boolean
  synced: number | null
  reading: boolean
} {
  const hosts = useOtherHosts()
  const onlineIds = useMemo(
    () => hosts.filter((h) => h.connection.state === 'online').map((h) => h.id),
    [hosts],
  )
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const bump = () => setTick((n) => n + 1)
    const unsubs: (() => void)[] = [
      subscribeHostUsageStatus(null, bump),
      LOCAL_SCOPE.useSettingsStore.subscribe(bump),
    ]
    for (const id of onlineIds) {
      unsubs.push(
        subscribeHostUsageStatus(id, bump),
        hostScope(id).useSettingsStore.subscribe(bump),
      )
    }
    return () => {
      for (const unsub of unsubs) unsub()
    }
  }, [enabled, onlineIds])

  if (!enabled) {
    return { fromComputerHosts: [], hasKettuOnlyOnlineHost: false, synced: null, reading: false }
  }
  const scopes: { hostId: string | null; scope: HostScope }[] = [
    { hostId: null, scope: LOCAL_SCOPE },
  ]
  for (const id of onlineIds) {
    const scope = cachedHostScopeOf(id)
    if (scope) scopes.push({ hostId: id, scope })
  }
  const fromComputerHosts: (string | null)[] = []
  let hasKettuOnlyOnlineHost = false
  let synced: number | null = null
  let reading = false
  for (const { hostId, scope } of scopes) {
    const status = scope.useUsageStore.getState().status
    const settingsOn = scope.useSettingsStore.getState().settings.usage.fromComputer
    if (status?.fromComputer || settingsOn) fromComputerHosts.push(hostId)
    else hasKettuOnlyOnlineHost = true
    if (status?.scanning != null) reading = true
    for (const log of status?.logs ?? []) {
      if (log.syncedAt !== null && (synced === null || log.syncedAt > synced)) {
        synced = log.syncedAt
      }
    }
  }
  return { fromComputerHosts, hasKettuOnlyOnlineHost, synced, reading }
}

/** Usage sync timestamp and sync/refresh button in the page header. */
function UsageSyncControl({ away }: { away: boolean }) {
  const { t } = useTranslation('usage')
  const usageHost = useUsageHost()
  const allMode = usageHost.kind === 'all'
  const { hostId, useUsageStore: useStatusStore } = useHostScope()
  const singleFromComputer = useStatusStore((s) => s.status?.fromComputer ?? false)
  const singleSynced = useStatusStore(
    (s) =>
      s.status?.logs.reduce<number | null>(
        (latest, log) =>
          log.syncedAt !== null && (latest === null || log.syncedAt > latest)
            ? log.syncedAt
            : latest,
        null,
      ) ?? null,
  )
  const singleReading = useStatusStore((s) => s.status?.scanning != null)
  const allSnapshot = useAllHostsSyncSnapshot(allMode)

  const fromComputer = allMode ? allSnapshot.fromComputerHosts.length > 0 : singleFromComputer
  const synced = allMode ? allSnapshot.synced : singleSynced
  const reading = allMode ? allSnapshot.reading : singleReading

  const now = useNow()
  const refresh = useRefresh({ busy: reading })
  const [failed, setFailed] = useState<string | null>(null)
  const scanning = refresh.phase === 'turning'
  const state =
    failed && !scanning
      ? t('page.syncFailed')
      : scanning
        ? t('page.syncing')
        : fromComputer && synced !== null
          ? t('page.synced', { ago: longAgo(synced, now) })
          : null

  return (
    <span className="k-u__fresh" inert={away || undefined} data-away={away || undefined}>
      {state && (
        <span className="k-u-synced" data-failed={(failed && !scanning) || undefined}>
          {state}
        </span>
      )}
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="k-u-ibtn k-u__sync"
              aria-label={state ? `${t('page.sync')}: ${state}` : t('page.sync')}
              aria-busy={scanning || undefined}
              data-failed={(failed && !scanning) || undefined}
              disabled={scanning || away}
              onClick={() => {
                setFailed(null)
                void refresh
                  .run(async () => {
                    if (allMode) {
                      if (allSnapshot.fromComputerHosts.length > 0) {
                        await syncUsageHosts(allSnapshot.fromComputerHosts)
                        if (allSnapshot.hasKettuOnlyOnlineHost) await loadUsagePage()
                      } else {
                        await loadUsagePage()
                      }
                      return
                    }
                    await (singleFromComputer ? syncUsage(hostId) : loadUsagePage())
                  })
                  .catch((e: unknown) => setFailed(errorMessage(e)))
              }}
            />
          }
        >
          <RefreshMark phase={scanning ? 'turning' : 'idle'} className="size-[15px]" />
        </TooltipTrigger>
        <TooltipContent className="max-w-80 flex-col items-start">
          <b>{t('page.sync')}</b>
          {state && <span>{state}</span>}
          {failed && !scanning && <span>{failed}</span>}
        </TooltipContent>
      </Tooltip>
      <span role="status" className="sr-only">
        {failed && !scanning ? t('page.syncFailed') : ''}
      </span>
    </span>
  )
}

/** A quiet toolbar picker button sized to its active choice with ellipsis for very long labels. */
function Picker<T extends string>({
  icon,
  label,
  value,
  choices,
  onChange,
}: {
  icon: Parameters<typeof Icon>[0]['icon']
  label: string
  value: T
  choices: readonly (Omit<MenuItem, 'checked' | 'onSelect'> & { value: T })[]
  onChange: (value: T) => void
}) {
  const current = choices.find((choice) => choice.value === value)
  return (
    <Dropdown
      align="start"
      items={choices.map(({ value: choice, ...item }) => ({
        ...item,
        checked: choice === value,
        onSelect: () => onChange(choice),
      }))}
      trigger={({ open, toggle }) => (
        <PickerTrigger
          open={open}
          toggle={toggle}
          icon={icon}
          ariaLabel={current ? `${label}: ${current.label}` : label}
          logo={current?.logo}
          text={current?.label ?? label}
        />
      )}
    />
  )
}

function PickerTrigger({
  open,
  toggle,
  icon,
  ariaLabel,
  logo,
  text,
}: {
  open: boolean
  toggle: () => void
  icon: Parameters<typeof Icon>[0]['icon']
  ariaLabel: string
  logo?: ReactNode
  text: string
}) {
  useOverlayPresence(open, { dismissible: true })
  return (
    <button
      type="button"
      className="k-u-qpick"
      aria-label={ariaLabel}
      aria-expanded={open}
      aria-haspopup="menu"
      data-open={open || undefined}
      onClick={toggle}
    >
      <Icon icon={icon} size={14} />
      <span aria-hidden className="k-u-qpick__value">
        {logo}
        <b className="k-u-qpick__label">{text}</b>
      </span>
      <span aria-hidden className="k-u-qpick__chev">
        <Icon icon={ArrowDown01Icon} size={13} />
      </span>
    </button>
  )
}

/**
 * Agent filter in the Usage toolbar: a plain picker when showing all agents, or an active account
 * / agent chip with a clear button when filtered to a single agent or plan account.
 */
function AgentFilterControl({ page }: { page: PageData | null }) {
  const { t } = useTranslation('usage')
  const agent = useUsageStore((s) => s.filters.agent)
  const accountChip = useUsageStore((s) => s.accountChip)
  const agents = page?.summary.agents ?? []

  // Keep any currently filtered agent(s) in the dropdown even if the current range has zero rows.
  const activeIds: AgentId[] =
    agent === 'all' ? [] : isSingleAgentFilter(agent) ? [agent] : [...agent]
  const choices: AgentId[] = [...agents]
  for (const id of activeIds) {
    if (!choices.includes(id)) choices.push(id)
  }

  const menuItems: MenuItem[] = [
    {
      label: t('page.allAgents'),
      checked: agent === 'all',
      onSelect: () => setUsageFilters({ agent: 'all' }),
    },
    ...choices.map((id, i) => ({
      label: usageAgentName(id, choices),
      logo: <AgentMark agent={id} size={16} />,
      divider: i === 0,
      checked: isSingleAgentFilter(agent) && agent === id,
      onSelect: () => setUsageFilters({ agent: id }),
    })),
  ]

  if (agent !== 'all') {
    const firstId = activeIds[0]
    const chipAgentId = accountChip?.agentId ?? firstId
    const chipHostId = accountChip?.hostId ?? null
    const chipName =
      accountChip?.name ??
      (isSingleAgentFilter(agent)
        ? usageAgentName(agent, choices)
        : activeIds.map((id) => usageAgentName(id, choices)).join(' · '))
    const chipTier = accountChip?.tier ?? null

    return (
      <span className="k-u-achip">
        <Dropdown
          align="start"
          items={menuItems}
          trigger={({ open, toggle }) => (
            <AgentChipTrigger
              open={open}
              toggle={toggle}
              agentId={chipAgentId}
              hostId={chipHostId}
              name={chipName}
              tier={chipTier}
              ariaLabel={`${t('page.agents')}: ${chipName}`}
            />
          )}
        />
        <button
          type="button"
          className="k-u-achip__x"
          aria-label={t('drill.clearAgent')}
          onClick={() => setUsageFilters({ agent: 'all' })}
        >
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      </span>
    )
  }

  if (choices.length <= 1) return null

  return (
    <Picker<string>
      icon={FilterIcon}
      label={t('page.agents')}
      value="all"
      choices={[
        { value: 'all', label: t('page.allAgents') },
        ...choices.map((id, i) => ({
          value: id,
          label: usageAgentName(id, choices),
          logo: <AgentMark agent={id} size={16} />,
          divider: i === 0,
        })),
      ]}
      onChange={(next) => setUsageFilters({ agent: next === 'all' ? 'all' : (next as AgentId) })}
    />
  )
}

function AgentChipTrigger({
  open,
  toggle,
  agentId,
  hostId,
  name,
  tier,
  ariaLabel,
}: {
  open: boolean
  toggle: () => void
  agentId: AgentId | undefined
  hostId: string | null
  name: string
  tier: string | null
  ariaLabel: string
}) {
  useOverlayPresence(open, { dismissible: true })
  return (
    <button
      type="button"
      className="k-u-achip__main"
      aria-label={ariaLabel}
      aria-expanded={open}
      aria-haspopup="menu"
      data-open={open || undefined}
      onClick={toggle}
    >
      {agentId && <AgentMark agent={agentId} hostId={hostId} size={14} />}
      <b className="k-u-achip__name">{name}</b>
      {tier && <span className="k-u-achip__tier">· {tier}</span>}
      <span aria-hidden className="k-u-qpick__chev">
        <Icon icon={ArrowDown01Icon} size={13} />
      </span>
    </button>
  )
}

/** Computer picker scoped to the Usage page; both tiles and both views follow it. */
function ComputerPicker() {
  const { t } = useTranslation('usage')
  const names = useNamesHosts()
  const hosts = useOtherHosts()
  const filter = useUsageStore((s) => s.hostFilter)
  const hostName = useHostName()
  if (!names || isWeb) return null
  const value =
    chosenHost(
      filter,
      hosts.map((host) => host.id),
    ) ?? ALL_HOSTS
  return (
    <Picker<string>
      icon={ComputerIcon}
      label={t('page.computer')}
      value={value}
      choices={[
        { value: THIS_COMPUTER, label: hostName(null) },
        ...hosts.map((host) => ({ value: host.id, label: host.name })),
        { value: ALL_HOSTS, label: t('page.allHosts'), icon: Layers01Icon, divider: true },
      ]}
      onChange={(next) => {
        setUsageHostFilter(next === ALL_HOSTS ? null : next)
      }}
    />
  )
}

/** The logs and Kettu's record, or Kettu's record alone; always shown so users can enable logs in one click. */
function SourcePicker() {
  const { t } = useTranslation('usage')
  const { hostId, useUsageStore: useStatusStore, useSettingsStore } = useHostScope()
  const fromComputer = useStatusStore((s) => s.status?.fromComputer ?? false)
  const settingsFromComputer = useSettingsStore((s) => s.settings.usage.fromComputer)
  const logsOn = fromComputer || settingsFromComputer
  const scope = useUsageStore((s) => s.filters.scope)
  const shownValue: UsageScope = logsOn ? scope : 'kettu'
  return (
    <Picker<UsageScope>
      icon={DatabaseIcon}
      label={t('page.scope')}
      value={shownValue}
      choices={[
        {
          value: 'computer',
          label: t('page.scopes.computer'),
          description: logsOn ? t('page.scopeNotes.computer') : t('page.scopeNotes.enableComputer'),
        },
        {
          value: 'kettu',
          label: t('page.scopes.kettu'),
          description: t('page.scopeNotes.kettu'),
        },
      ]}
      onChange={(next) => {
        if (next === 'computer' && !logsOn) {
          openHostSettingsRow(hostId, 'storage', null, 'from-computer')
          return
        }
        setUsageFilters({ scope: next })
      }}
    />
  )
}

/** The ranges by length, then a calendar for any other, which names the range it holds. */
function RangeChoice({ page, used }: { page: PageData | null; used: ReadonlySet<number> }) {
  const { t } = useTranslation('usage')
  const [calendarOpen, setCalendarOpen] = useState(false)
  const [pickerActivated, setPickerActivated] = useState(false)
  useOverlayPresence(calendarOpen, { dismissible: true })
  useBackLayer(calendarOpen, () => setCalendarOpen(false))
  const range = useUsageStore((s) => s.filters.range)
  const clockDay = useClock(dayOf)
  const today = page?.today ?? clockDay
  const firstDay = page?.firstDay ?? firstDayOfWeek(currentLocale())
  const first = page?.summary.first ?? null
  const custom = range.kind === 'custom' ? range : null
  const mountPicker = pickerActivated || calendarOpen || custom !== null
  const days = page && wholeDays(page.range)
  const shown = custom
    ? { start: new Date(custom.from), end: new Date(custom.to) }
    : days
      ? { start: new Date(days.from), end: new Date(Math.min(addDays(days.to, -1), today)) }
      : { start: new Date(today), end: new Date(today) }
  const choices = useMemo(
    () =>
      presets(today, firstDay).map((preset) => ({
        id: preset.id,
        label: t(`picker.presets.${preset.id}`),
        range: () => ({ start: new Date(preset.from), end: new Date(preset.to) }),
      })),
    [today, firstDay, t],
  )
  const calendarFallback = (
    <CalendarStubButton
      label={t('picker.label')}
      expanded={calendarOpen}
      onPrefetch={() => void LazyDateRangePicker.preload().catch(() => {})}
      onOpen={() => {
        void LazyDateRangePicker.preload().catch(() => {})
        setPickerActivated(true)
        setCalendarOpen(true)
      }}
    />
  )
  return (
    <span className="k-u-bar__range">
      <SegmentedControl<RangeKind>
        aria-label={t('page.range')}
        variant="tray"
        size="md"
        value={(custom || range.kind === 'window' ? '' : range.kind) as RangeKind}
        onChange={(kind) => setUsageFilters({ range: { kind } })}
        options={RANGE_KINDS.map((kind) => ({
          value: kind,
          label: (
            <>
              <span aria-hidden>{t(`page.rangesShort.${kind}`)}</span>
              <span className="sr-only">{t(`page.ranges.${kind}`)}</span>
            </>
          ),
        }))}
      />
      {mountPicker ? (
        <PartBoundary fallback={calendarFallback}>
          <LazyDateRangePicker
            className={custom ? 'k-u__cal k-u__cal--custom' : 'k-u__cal'}
            align="start"
            compare={false}
            open={calendarOpen}
            onOpenChange={setCalendarOpen}
            locale={currentLocale()}
            weekStartsOn={firstDay === 0 ? 0 : 1}
            today={new Date(today)}
            max={new Date(today)}
            min={first === null ? undefined : new Date(dayOf(first))}
            presets={choices}
            value={shown}
            marked={(day) => used.has(day.getTime())}
            labels={{
              choose: t('picker.label'),
              presets: t('picker.presetsLabel'),
              custom: t('picker.custom'),
              previousMonth: t('picker.previousMonth'),
              nextMonth: t('picker.nextMonth'),
              pickEnd: (start) => t('picker.pickEnd', { start }),
              days: (n) => t('picker.days', { count: n }),
              cancel: t('picker.cancel'),
              apply: t('picker.apply'),
            }}
            onChange={(chosen) =>
              setUsageFilters({
                range: {
                  kind: 'custom',
                  from: dayOf(chosen.start.getTime()),
                  to: dayOf(chosen.end.getTime()),
                },
              })
            }
          />
          <OverlayGeometryNotifier active={calendarOpen} />
        </PartBoundary>
      ) : (
        calendarFallback
      )}
    </span>
  )
}

/** More windows than this, as an account with several model pools has, are listed in a menu. */
const MAX_WINDOW_TABS = 2

/** The plan windows under way of the account shown, beside the ranges of days. */
function WindowPicker({ account }: { account: QuotaAccount }) {
  const { t } = useTranslation('usage')
  const range = useUsageStore((s) => s.filters.range)
  const value = range.kind === 'window' ? range.window : ''
  const choices = account.ranges.map(({ choice, limit }) => ({
    value: choice.window,
    label: quotaRangeName(limit, t),
    choice,
  }))
  const choose = (window: string) => {
    const chosen = choices.find((item) => item.value === window)
    if (chosen) setUsageFilters({ range: chosen.choice })
  }
  if (choices.length > MAX_WINDOW_TABS) {
    return (
      <Picker<string>
        icon={Clock01Icon}
        label={t('window.label')}
        value={value}
        choices={choices.map(({ value, label }) => ({ value, label }))}
        onChange={choose}
      />
    )
  }
  return (
    <SegmentedControl<string>
      aria-label={t('window.label')}
      variant="tray"
      size="md"
      value={value}
      onChange={choose}
      options={choices.map(({ value, label }) => ({ value, label }))}
    />
  )
}

/** A quota reading older than this says when it was read, as its card does. */
const STALE_READING = 60 * 60_000

/**
 * Under the toolbar, exactly when the chosen plan window runs and what its figures count; or that
 * it is over and which range stands in until the next one starts.
 */
function WindowNote({ account, now }: { account: QuotaAccount; now: number }) {
  const { t } = useTranslation('usage')
  const range = useUsageStore((s) => s.filters.range)
  const awaited = useUsageStore((s) => s.awaitedWindow)
  const { card, ranges } = account
  let notes: (string | null)[]
  if (range.kind === 'window') {
    const shown = ranges.find((item) => item.choice.window === range.window)
    if (!shown) return null
    notes = [windowSpanText(range, shown.estimated, t), countedText(range, t)]
    const pool = quotaPool(card, shown.limit)
    if (pool) notes.push(t('window.wholeAccount', { pool }))
    if (card.readAt !== null && now - card.readAt > STALE_READING) {
      notes.push(t('window.read', { ago: longAgo(card.readAt, now) }))
    }
  } else if (awaited && range.kind !== 'custom') {
    const limit = card.rings.find((ring) => ring.limit.window === awaited.window)?.limit
    const shown = t(`page.ranges.${range.kind}`)
    const window = limit ? quotaRangeName(limit, t) : t('window.label')
    // A window can restart before its time, as spending a reset credit does.
    const endedAt = limit ? limit.resetsAt : awaited.resetsAt
    notes = [
      endedAt !== null && endedAt <= now
        ? t('window.over', { window, time: momentText(endedAt), range: shown })
        : t('window.notStarted', { window, range: shown }),
    ]
  } else {
    return null
  }
  return (
    <p role="status" className="k-u-bar__note k-num">
      {notes.filter(Boolean).join(' · ')}
    </p>
  )
}

function windowSpanText(
  { startsAt, resetsAt }: WindowChoice,
  estimated: boolean,
  t: TFunction<'usage'>,
): string {
  return t(estimated ? 'window.spanEstimated' : 'window.span', {
    from: momentText(startsAt),
    to: momentText(resetsAt),
  })
}

/** That the quarter hour the window starts in counts whole; null when it starts with one. */
function countedText(choice: WindowChoice, t: TFunction<'usage'>): string | null {
  const { from } = countedSpan(choice)
  if (from === choice.startsAt) return null
  return t('window.counted', {
    time: clockTime(from),
    count: Math.ceil((choice.startsAt - from) / 60_000),
  })
}

/** Export dropdown in the Usage toolbar: downloads complete CSV details or full JSON summary. */
function ExportMenu({ page, waiting }: { page: PageData | null; waiting: boolean }) {
  const { t } = useTranslation('usage')
  const filters = useUsageStore((s) => s.filters)
  const hosts = useOtherHosts()
  const hostFilter = useUsageStore((s) => s.hostFilter)
  const places = useUsageStore((s) => s.accountChip?.places)
  const hostName = useHostName()
  const stale =
    !page ||
    page.filters.range !== filters.range ||
    page.filters.scope !== filters.scope ||
    page.filters.model !== filters.model ||
    page.filters.project !== filters.project
  const disabled = stale || waiting

  const hostLabel = useMemo(() => {
    if (isWeb || hosts.length === 0) return hostName(null)
    const chosen = chosenHost(
      hostFilter,
      hosts.map((host) => host.id),
    )
    if (chosen !== null) return hostName(chosen === THIS_COMPUTER ? null : chosen)
    // An account's figures come from its own computers alone.
    const own = [...new Set(places?.map((place) => place.hostId))]
    if (own.length === 0) return t('page.allHosts')
    return new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(own.map(hostName))
  }, [hosts, hostFilter, places, hostName, t])

  const runExport = (format: UsageExportFormat) => {
    if (disabled || !page) return
    void import('./export').then(({ exportUsageReport }) =>
      exportUsageReport(format, {
        page,
        filters,
        hostLabel,
        labels: {
          unknownModel: t('breakdown.unknownModel'),
          noProject: t('breakdown.noProject'),
          agentName: usageAgentName,
          hostName,
        },
      }),
    )
  }

  return (
    <Dropdown
      align="end"
      items={[
        {
          label: t('export.csv'),
          icon: GridTableIcon,
          disabled,
          onSelect: () => runExport('csv'),
        },
        {
          label: t('export.json'),
          icon: CodeIcon,
          disabled,
          onSelect: () => runExport('json'),
        },
      ]}
      trigger={({ open, toggle }) => (
        <ExportTrigger open={open} toggle={toggle} disabled={disabled} label={t('export.button')} />
      )}
    />
  )
}

function ExportTrigger({
  open,
  toggle,
  disabled,
  label,
}: {
  open: boolean
  toggle: () => void
  disabled: boolean
  label: string
}) {
  useOverlayPresence(open, { dismissible: true })
  return (
    <button
      type="button"
      className="k-u-qpick k-u-export"
      aria-label={label}
      aria-expanded={open}
      aria-haspopup="menu"
      data-open={open || undefined}
      disabled={disabled}
      onClick={toggle}
    >
      <Icon icon={Download04Icon} size={14} />
      <span className="k-u-qpick__label">{label}</span>
      <span aria-hidden className="k-u-qpick__chev">
        <Icon icon={ArrowDown01Icon} size={13} />
      </span>
    </button>
  )
}

/** Active breakdown drill-down tags under the Usage toolbar; clicking a tag clears that filter. */
function DrillFilterBar({ away }: { away: boolean }) {
  const { t } = useTranslation('usage')
  const model = useUsageStore((s) => s.filters.model)
  const project = useUsageStore((s) => s.filters.project)
  const plugin = useUsageStore(
    (s) => s.page?.summary.projects.find((row) => row.plugin && row.project === project)?.plugin,
  )
  if (model === null && project === null) return null

  const modelLabel = model === '' ? t('breakdown.unknownModel') : (model ?? '')
  const projectLabel =
    project === '' ? t('breakdown.noProject') : (plugin ?? (project ? basename(project) : ''))

  return (
    <div
      className="k-u__drill"
      role="region"
      aria-label={t('drill.label')}
      inert={away || undefined}
      data-away={away || undefined}
    >
      {model !== null && (
        <button
          type="button"
          className="k-u-chip"
          title={model || undefined}
          aria-label={t('drill.remove', { kind: t('drill.model'), name: modelLabel })}
          onClick={() => setUsageFilters({ model: null })}
        >
          <Icon icon={CpuIcon} size={12} />
          <span className="k-u-chip__kind">{t('drill.model')}</span>
          <span className="k-u-chip__value" data-mono={model !== '' || undefined}>
            {modelLabel}
          </span>
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      )}
      {project !== null && (
        <button
          type="button"
          className="k-u-chip"
          title={plugin ?? (project || undefined)}
          aria-label={t('drill.remove', { kind: t('drill.project'), name: projectLabel })}
          onClick={() => setUsageFilters({ project: null })}
        >
          <Icon icon={Folder01Icon} size={12} />
          <span className="k-u-chip__kind">{t('drill.project')}</span>
          <span className="k-u-chip__value">{projectLabel}</span>
          <Icon icon={Cancel01Icon} size={12} />
        </button>
      )}
      {model !== null && project !== null && (
        <button
          type="button"
          className="k-u-drill__clear"
          onClick={() => setUsageFilters({ model: null, project: null })}
        >
          {t('drill.clearAll')}
        </button>
      )}
    </div>
  )
}

/** Dismissible banner explaining why external CLI/IDE usage is excluded when local log scanning is off. */
function ExternalLogsBanner() {
  const { t } = useTranslation('usage')
  const onHost = useHostContext()
  const { hostId, useUsageStore: useStatusStore, useSettingsStore } = useHostScope()
  const host = useUsageHost()
  const hosts = useOtherHosts()
  const hostName = useHostName()
  const scope = useUsageStore((s) => s.filters.scope)
  const fromComputer = useStatusStore((s) => s.status?.fromComputer ?? false)
  const settingsFromComputer = useSettingsStore((s) => s.settings.usage.fromComputer)
  const logsOn = fromComputer || settingsFromComputer
  const [dismissed, setDismissed] = useState(false)

  if (dismissed) return null

  if (host.kind === 'all' && scope === 'computer') {
    const missing: string[] = []
    if (!LOCAL_SCOPE.useSettingsStore.getState().settings.usage.fromComputer) {
      missing.push(hostName(null))
    }
    for (const remote of hosts) {
      if (remote.connection.state !== 'online') continue
      const remoteScope = hostScope(remote.id)
      const remoteOn =
        remoteScope.useUsageStore.getState().status?.fromComputer ??
        remoteScope.useSettingsStore.getState().settings.usage.fromComputer
      if (!remoteOn) missing.push(remote.name)
    }
    if (missing.length === 0) return null
    const names = new Intl.ListFormat(currentLocale(), { type: 'conjunction' }).format(missing)
    return (
      <Notice
        tone="amber"
        mark={<Icon icon={InformationCircleIcon} size={16} />}
        title={t('banner.partialHosts.title')}
        action={
          <Button size="sm" variant="ghost" onClick={() => setDismissed(true)}>
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        }
      >
        {t('banner.partialHosts.description', { hosts: names })}
      </Notice>
    )
  }

  if (logsOn) return null

  return (
    <Notice
      tone="amber"
      mark={<Icon icon={InformationCircleIcon} size={16} />}
      title={t('banner.externalOff.title')}
      action={
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => openHostSettingsRow(hostId, 'storage', null, 'from-computer')}
          >
            {t('empty.openSettings')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('banner.dismiss')}
            onClick={() => setDismissed(true)}
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      }
    >
      {t('banner.externalOff.description', onHost)}
    </Notice>
  )
}

/** A read that failed: what failed, that the figures below stay, and Retry. */
function ReadFailed({ error, kept }: { error: string; kept: boolean }) {
  const { t } = useTranslation('usage')
  return (
    <Notice
      tone="red"
      mark={<Icon icon={Alert02Icon} size={16} />}
      title={t('error.title')}
      action={
        <Button size="md" variant="secondary" onClick={() => void loadUsagePage()}>
          {t('error.retry')}
        </Button>
      }
    >
      {kept ? t('error.kept') : error}
    </Notice>
  )
}

/** The database cannot be read, even after its worker was started again. */
function Unavailable() {
  const { t } = useTranslation('usage')
  return (
    <Notice
      tone="red"
      mark={<Icon icon={Alert02Icon} size={16} />}
      title={t('error.title')}
      action={
        <Button
          size="md"
          variant="secondary"
          onClick={() =>
            void openReport({
              origin: 'usage',
              context: { sessionId: null, agentId: null, error: t('error.unavailable') },
            })
          }
        >
          {t('error.report')}
        </Button>
      }
    >
      {t('error.unavailable')}
    </Notice>
  )
}

/** A scan's progress: in place of the page on its first import, else above the figures. */
function ImportProgress({ alone }: { alone: boolean }) {
  const { t } = useTranslation('usage')
  const { useUsageStore: useStatusStore } = useHostScope()
  const scanning = useStatusStore((s) => s.status?.scanning ?? null)
  const logs = useStatusStore((s) => s.status?.logs ?? null)
  if (!scanning) return null
  const share = scanning.bytes > 0 ? scanning.doneBytes / scanning.bytes : 0
  const found = (logs ?? []).filter((log) => log.found === true || log.rows > 0)
  const since = found.reduce<number | null>(
    (first, log) =>
      log.first !== null && (first === null || log.first < first) ? log.first : first,
    null,
  )
  const agents =
    found.length > 0
      ? new Intl.ListFormat(currentLocale()).format(found.map((log) => usageAgentName(log.agentId)))
      : null
  return (
    <div role="status" className="k-u-card k-u-import" data-alone={alone || undefined}>
      <b className="k-num">
        {t('page.importing', { done: bytes(scanning.doneBytes), total: bytes(scanning.bytes) })}
      </b>
      <Bar className="k-u-import__bar" value={share * 100} label={t('page.syncing')} />
      {alone && (
        <p>
          {agents === null
            ? t('page.importingNote')
            : since === null
              ? t('page.importingAgents', { agents })
              : t('page.importingFrom', {
                  agents,
                  date: new Intl.DateTimeFormat(currentLocale(), { dateStyle: 'medium' }).format(
                    since,
                  ),
                })}
        </p>
      )}
    </div>
  )
}

/** The grid's wells, empty, while the first figures are read. */
function LoadingState() {
  const { t } = useTranslation('usage')
  const well = (span: number, height: number) => (
    <div className={`k-u-card k-u-span-${span} k-u-bones`} style={{ height }}>
      <span className="k-u-bone" style={{ width: 96 }} />
      <span className="k-u-bone" style={{ width: '40%' }} />
    </div>
  )
  return (
    <div aria-busy className="k-u__body">
      <span role="status" className="sr-only">
        {t('page.loading')}
      </span>
      {well(12, 118)}
      {well(8, 300)}
      {well(4, 300)}
      {well(8, 236)}
      {well(4, 236)}
    </div>
  )
}

/** Nothing recorded yet: what will appear, and the offer to read the logs already there. */
function FirstRun() {
  const { t } = useTranslation('usage')
  const onHost = useHostContext()
  const { hostId, useSettingsStore } = useHostScope()
  const fromComputer = useSettingsStore((s) => s.settings.usage.fromComputer)
  return (
    <EmptyNote
      tall
      icon={<Icon icon={ChartLineData01Icon} size={18} />}
      title={t('empty.title')}
      text={fromComputer ? t('empty.waiting') : t('empty.description', onHost)}
    >
      {!fromComputer && (
        <Button
          size="md"
          onClick={() => openHostSettingsRow(hostId, 'storage', null, 'from-computer')}
        >
          {t('empty.openSettings')}
        </Button>
      )}
    </EmptyNote>
  )
}

/**
 * Whether the figures shown were read for another range or source than the one chosen, once the
 * read for it has taken a moment; a failed read says so itself.
 */
function useWaiting(page: PageData | null): boolean {
  const filters = useUsageStore((s) => s.filters)
  const failed = useUsageStore((s) => s.error !== null)
  const other =
    !!page &&
    !failed &&
    (page.filters.range !== filters.range ||
      page.filters.scope !== filters.scope ||
      page.filters.model !== filters.model ||
      page.filters.project !== filters.project)
  const [late, setLate] = useState<object | null>(null)
  useEffect(() => {
    if (!other) return
    const timer = setTimeout(() => setLate(filters), LOADING_AFTER_MS)
    return () => clearTimeout(timer)
  }, [other, filters])
  return other && late === filters
}

const MemoFigureCards = memo(FigureCards)
const MemoTrendCard = memo(TrendCard)
const MemoBreakdownCard = memo(BreakdownCard)
const MemoActivity = memo(Activity)
const MemoTimeOfDay = memo(TimeOfDay)

const handleMetricChange = (metric: Metric) => setUsageFilters({ metric })
const handleTrendLegendChange = (trendLegend: UsageTrendLegendState) => setUsageUi({ trendLegend })
const handleBreakdownGroupingChange = (breakdownGrouping: UsageBreakdownGrouping) =>
  setUsageUi({ breakdownGrouping })
const handleBreakdownExpandedChange = (breakdownExpanded: boolean) =>
  setUsageUi({ breakdownExpanded })
const handleDrillModel = (model: string | null) => setUsageFilters({ model })
const handleDrillProject = (project: string | null) => setUsageFilters({ project })
const handleDrillAgent = (agent: AgentFilter) => setUsageFilters({ agent })

/** The figures and charts on the grid, dimmed while those of a newly chosen range are read. */
function Body({
  page,
  allDays,
  waiting,
  account,
}: {
  page: PageData
  allDays: DayTotal[]
  waiting: boolean
  /** The account the figures were opened for from its card. */
  account: QuotaAccount | null
}) {
  const agent = useUsageStore((s) => s.filters.agent)
  const metric = useUsageStore((s) => s.filters.metric)
  const scope = useUsageStore((s) => s.filters.scope)
  const selectedModel = useUsageStore((s) => s.filters.model)
  const selectedProject = useUsageStore((s) => s.filters.project)
  const trendLegend = useUsageStore((s) => s.ui.trendLegend)
  const breakdownGrouping = useUsageStore((s) => s.ui.breakdownGrouping)
  const breakdownExpanded = useUsageStore((s) => s.ui.breakdownExpanded)
  const { summary, starts, range } = page
  const kind = metricKind(metric, scope)

  const days = useMemo(
    () => (agent === 'all' ? allDays : dayTotals(summary, starts, agent)),
    [agent, allDays, summary, starts],
  )
  const hours = useMemo<HourTotals | null>(
    () =>
      page.hours && {
        unit: page.hours.unit,
        totals: dayTotals(page.hours.summary, page.hours.starts, agent),
        starts: page.hours.starts,
        zoned: clocksChange(page.hours.starts),
      },
    [page.hours, agent],
  )
  // A plan window starts and ends within a day, so its figures come from its own periods.
  const windowed = page.filters.range.kind === 'window'
  const counted = windowed && hours ? hours.totals : days
  const facts = useMemo(() => figures(counted, range), [counted, range])
  const begun = useClock((now) => (hours ? hoursSoFar(hours.starts, now).to : 0))
  const main = useMemo(
    () => periods(hours, days, range, page.firstDay, metric, scope),
    [hours, days, range, page.firstDay, metric, scope],
  )
  const hourAverage = useMemo(() => {
    if (hours?.unit !== 'hour') return null
    const spanDays = Math.max(1, Math.round((page.clock.to - page.clock.from) / DAY_MS))
    return hourValues(summary.clock, agent, metric, scope).map((value) => value / spanDays)
  }, [hours?.unit, page.clock, summary.clock, agent, metric, scope])
  const rangeText = useRangeText()
  const shownDays = wholeDays(range)

  return (
    <div className="k-u__body" aria-busy={waiting || undefined} data-busy={waiting || undefined}>
      {account && account.sharedWith.length > 0 && <SharedNote account={account} />}
      <MemoFigureCards
        page={page}
        days={counted}
        hours={hours}
        begun={begun}
        agent={agent}
        scope={scope}
        metric={metric}
        onMetricChange={handleMetricChange}
      />
      <MemoTrendCard
        className="k-u-span-8"
        unit={main.unit}
        bars={main.bars}
        begun={hours ? begun : null}
        zoned={hours?.zoned ?? false}
        kind={kind}
        hourAverage={hourAverage}
        tokensUsed={facts.tokens > 0}
        today={page.today}
        firstDay={page.firstDay}
        legend={trendLegend}
        onLegendChange={handleTrendLegendChange}
      />
      <MemoBreakdownCard
        className="k-u-span-4"
        summary={summary}
        facts={facts}
        agent={agent}
        metric={metric}
        scope={scope}
        kind={kind}
        grouping={breakdownGrouping}
        onGroupingChange={handleBreakdownGroupingChange}
        expanded={breakdownExpanded}
        onExpandedChange={handleBreakdownExpandedChange}
        selectedModel={selectedModel}
        selectedProject={selectedProject}
        onDrillModel={handleDrillModel}
        onDrillProject={handleDrillProject}
        onDrillAgent={handleDrillAgent}
      />
      <MemoActivity className="k-u-span-8" days={days} page={page} metric={metric} scope={scope} />
      <MemoTimeOfDay
        className="k-u-span-4"
        page={page}
        agent={agent}
        metric={metric}
        scope={scope}
        rangeLabel={rangeText(shownDays.from, shownDays.to)}
      />
      <CardSlot slot="usage.card" card="k-u-card" />
      <Footnote page={page} agent={agent} unpriced={facts.parts.unpricedTokens} />
    </div>
  )
}

/** Over the figures of an account whose agent others use too, that they are for all of them. */
function SharedNote({ account }: { account: QuotaAccount }) {
  const { t, i18n } = useTranslation('usage')
  const list = new Intl.ListFormat(i18n.language, { type: 'conjunction' })
  return (
    <p role="note" className="k-u-note k-u-span-12">
      <Icon icon={InformationCircleIcon} size={13} />
      <span>
        {t('figures.shared', { accounts: list.format([account.card.name, ...account.sharedWith]) })}
      </span>
    </p>
  )
}

/** The range's periods in a metric: as `hours` cuts it when it does, else by day, week or month. */
function periods(
  hours: HourTotals | null,
  days: readonly DayTotal[],
  range: PageData['range'],
  firstDay: number,
  metric: Metric,
  scope: UsageScope,
): { unit: TrendUnit; bars: TrendBar[] } {
  return hours
    ? { unit: hours.unit, bars: hourBars(hours.totals, hours.starts, metric, scope) }
    : trend(days, range, firstDay, metric, scope)
}

/** The day the prices are from, "Nov 1, 2026". */
function priceDate(asOf: string, language: string): string {
  const [year, month, day] = asOf.split('-').map(Number)
  return new Intl.DateTimeFormat(language, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(year!, month! - 1, day!))
}

/** This computer's offset from UTC as the locale writes it, "GMT-8". */
function zoneName(language: string, at: number): string {
  const parts = new Intl.DateTimeFormat(language, { timeZoneName: 'shortOffset' }).formatToParts(at)
  return parts.find((part) => part.type === 'timeZoneName')?.value ?? ''
}

/**
 * What the numbers rest on: the price list and the tokens it has no price for, then where each
 * agent's usage is counted from and the time zone the days and hours are in.
 */
function Footnote({
  page,
  agent,
  unpriced,
}: {
  page: PageData
  agent: AgentFilter
  unpriced: number
}) {
  const { t, i18n } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const list = new Intl.ListFormat(i18n.language, { type: 'conjunction' })
  const bySource = new Map<UsageSource, AgentId[]>()
  for (const [id, source] of Object.entries(page.summary.sources) as [AgentId, UsageSource][]) {
    if (!matchesAgentFilter(id, agent)) continue
    bySource.set(source, [...(bySource.get(source) ?? []), id])
  }
  const sources = (['log', 'kettu'] as const).flatMap((source) => {
    const ids = bySource.get(source)
    if (!ids) return []
    const agents = list.format(ids.map((id) => usageAgentName(id, page.summary.agents)))
    return [t(source === 'log' ? 'foot.logs' : 'foot.kettu', { agents, count: ids.length })]
  })
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return (
    <footer className="k-u-note k-u-span-12">
      <Icon icon={InformationCircleIcon} size={13} />
      <span>
        {t('foot.prices', { date: priceDate(page.summary.pricesAsOf, i18n.language) })}
        {unpriced > 0 && ` · ${t('foot.unpriced', { tokens: tokens(unpriced, tokenUnit) })}`}
      </span>
      <span className="k-u-note__end" title={zone}>
        {[...sources, t('foot.zone', { zone: zoneName(i18n.language, page.today) })].join(' · ')}
      </span>
    </footer>
  )
}
