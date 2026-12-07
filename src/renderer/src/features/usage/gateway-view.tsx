// Kettu gateway usage view: status header, stopped notice, 4 gateway figures, provider-stacked
// trend, source/model breakdown, 8-column provider table, and expandable request metadata log.

import { useEffect, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react'
import {
  Activity01Icon,
  Alert02Icon,
  ArrowUpRight01Icon,
  Coins01Icon,
  InformationCircleIcon,
  Key01Icon,
  Settings01Icon,
} from '@hugeicons/core-free-icons'
import { Trans, useTranslation } from 'react-i18next'
import { SETTINGS_SECTIONS, type SettingsSection } from '@shared/settings-catalog'
import type { AgentId } from '@shared/thread'
import {
  addCurrencyAmounts,
  type CurrencyAmounts,
  type GatewayUsageErrorKind,
  type GatewayUsageSummary,
} from '@shared/usage'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Notice } from '@renderer/features/routines/kit'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { clockTime, exactCount, percent, tokens } from '@renderer/lib/format'
import { useClock } from '@renderer/lib/use-now'
import {
  loadGatewayPage,
  loadGatewayRequests,
  setGatewayErrorsOnly,
  setUsageFilters,
  useUsageStore,
  type GatewayPage,
} from '@renderer/stores/usage'
import { openSettings } from '@renderer/stores/view'
import { ChartTip, TipRow } from './chart'
import { Count } from './count'
import {
  formatCurrencyAmount,
  formatCurrencyList,
  formatCurrencyNames,
  formatLatency,
} from './currency'
import { GatewayLogCard } from './gateway-log'
import {
  activeAverage,
  change,
  hoursSoFar,
  legendHidden,
  shownSeries,
  type Metric,
  type TokenPart,
  type TrendUnit,
} from './model'
import { COMPOSITION, niceStep, PART_COLOR, rectIn, topRounded, useSize } from './plot'
import { ProviderMark } from './provider-mark'
import {
  providerSeriesColor,
  resolveProviderMeta,
  useGatewayKeyNames,
  useGatewayRuntime,
  type ProviderMeta,
} from './provider-meta'
import { usageAgentName } from './series'
import {
  changePercent,
  dayText,
  sharePercent,
  shareWhole,
  usePeriodText,
  useRangeText,
} from './text'

const ERROR_KIND_ORDER: readonly GatewayUsageErrorKind[] = [
  'rate_limit',
  'timeout',
  'balance',
  'auth',
  'upstream',
  'cancelled',
]

const BARS_WIDTH = 96
const BARS_HEIGHT = 30
const PAD_LEFT = 40
const PAD_TOP = 22
const PAD_BOTTOM = 20
const LABEL_GAP = 52
const SEGMENT_GAP = 1.5
const DONUT = 92
const DONUT_STROKE = 13
const DONUT_GAP = 1.5

function sumCostValues(costs: CurrencyAmounts): number {
  let sum = 0
  for (const value of Object.values(costs)) {
    if (typeof value === 'number' && Number.isFinite(value)) sum += value
  }
  return sum
}

function openGatewaySettings(): void {
  const sections = SETTINGS_SECTIONS as readonly string[]
  if (sections.includes('gateway')) {
    openSettings('gateway' as SettingsSection)
  } else if (sections.includes('providers')) {
    openSettings('providers' as SettingsSection)
  } else {
    openSettings('agents')
  }
}

export function GatewayView({
  catalog,
  away = false,
}: {
  catalog: ReadonlyMap<string, ProviderMeta>
  away?: boolean
}) {
  const { t, i18n } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const gatewayPage = useUsageStore((s) => s.gatewayPage)
  const gatewayLoading = useUsageStore((s) => s.gatewayLoading)
  const gatewayError = useUsageStore((s) => s.gatewayError)
  const gatewayLog = useUsageStore((s) => s.gatewayLog)
  const metric = useUsageStore((s) => s.filters.gatewayMetric)
  const selectedProvider = useUsageStore((s) => s.filters.provider)
  const selectedSource = useUsageStore((s) => s.filters.gatewaySource)
  const runtime = useGatewayRuntime()
  const keyNames = useGatewayKeyNames()
  const [retrying, setRetrying] = useState(false)

  // Refresh in-flight / completed rows live when the local gateway emits request events.
  useEffect(() => {
    if (away || !window.kettu?.gateway) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        void loadGatewayRequests(true)
      }, 250)
    }
    const unsubStart = window.kettu.gateway.onRequestStart(schedule)
    const unsubEnd = window.kettu.gateway.onRequestEnd(() => {
      schedule()
      void loadGatewayPage()
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsubStart()
      unsubEnd()
    }
  }, [away])

  const stoppedWithError =
    runtime.status === 'error' ||
    (runtime.status === 'stopped' && (runtime.error !== null || runtime.restarts > 0))
  const badgeTone: 'ok' | 'danger' | 'warn' =
    runtime.status === 'error' || runtime.status === 'stopped'
      ? 'danger'
      : runtime.status === 'starting'
        ? 'warn'
        : 'ok'
  const badgeText =
    runtime.status === 'error' || runtime.status === 'stopped'
      ? t('gateway.status.stopped')
      : runtime.status === 'starting'
        ? t('gateway.status.starting')
        : t('gateway.status.running')

  const handleRetry = async () => {
    setRetrying(true)
    try {
      await runtime.retry()
      await loadGatewayPage()
    } finally {
      setRetrying(false)
    }
  }

  const summary = gatewayPage?.summary ?? null
  const providerOrder = useMemo(() => {
    if (!summary) return []
    return summary.byProvider.length > 0
      ? summary.byProvider.map((p) => p.provider)
      : summary.providers
  }, [summary])

  return (
    <div className="k-u__body kp-gw" aria-busy={gatewayLoading || undefined}>
      <header className="k-u-sec__head k-u-span-12 kp-gw-head">
        <h2>{t('gateway.title')}</h2>
        <span className="kp-badge" data-tone={badgeTone}>
          <i aria-hidden />
          {badgeText}
        </span>
        {runtime.listenAddr && <span className="k-u-meta kr-mono">{runtime.listenAddr}</span>}
        <span className="k-u-meta">
          {stoppedWithError ? t('gateway.stoppedHint') : t('gateway.runningHint')}
        </span>
        <Button size="sm" variant="secondary" className="ml-auto" onClick={openGatewaySettings}>
          <Icon icon={Settings01Icon} size={14} />
          <span>{t('gateway.settings')}</span>
        </Button>
      </header>

      {stoppedWithError && (
        <div className="k-u-span-12">
          <Notice
            tone="red"
            mark={<Icon icon={Alert02Icon} size={16} />}
            title={t('gateway.stoppedNoticeTitle')}
            action={
              <Button
                size="md"
                variant="secondary"
                disabled={retrying}
                onClick={() => void handleRetry()}
              >
                {t('error.retry')}
              </Button>
            }
          >
            {runtime.error
              ? t('gateway.stoppedNoticeBodyWithReason', { reason: runtime.error })
              : t('gateway.stoppedNoticeBody')}
          </Notice>
        </div>
      )}

      {gatewayError && !summary ? (
        <div className="k-u-span-12">
          <Notice
            tone="red"
            mark={<Icon icon={Alert02Icon} size={16} />}
            title={t('error.title')}
            action={
              <Button size="md" variant="secondary" onClick={() => void loadGatewayPage()}>
                {t('error.retry')}
              </Button>
            }
          >
            {gatewayError}
          </Notice>
        </div>
      ) : !gatewayPage || !summary ? (
        <GatewayLoading />
      ) : (
        <>
          <GatewayFigureCards
            page={gatewayPage}
            catalog={catalog}
            stoppedWithError={stoppedWithError}
          />
          <GatewayTrendCard
            className="k-u-span-8"
            page={gatewayPage}
            metric={metric}
            providerOrder={providerOrder}
            catalog={catalog}
            keyNames={keyNames}
          />
          <GatewayBreakdownCard
            className="k-u-span-4"
            summary={summary}
            metric={metric}
            keyNames={keyNames}
            selectedSource={selectedSource}
            onSelectSource={(next) => setUsageFilters({ gatewaySource: next })}
          />
          <GatewayProviderTable
            className="k-u-span-12"
            summary={summary}
            catalog={catalog}
            selectedProvider={selectedProvider}
            onSelectProvider={(next) => setUsageFilters({ provider: next })}
          />
          {!stoppedWithError && (
            <GatewayLogCard
              className="k-u-span-12"
              log={gatewayLog}
              errorsByKind={summary.totals.errorsByKind}
              catalog={catalog}
              keyNames={keyNames}
              onErrorsOnlyChange={setGatewayErrorsOnly}
              onLoadMore={() => void loadGatewayRequests(false)}
            />
          )}
          <footer className="k-u-note k-u-span-12">
            <Icon icon={InformationCircleIcon} size={13} />
            <span>
              {t('gateway.foot.pricing', { date: priceDate(summary.pricesAsOf, i18n.language) })}
              {summary.totals.unpricedTokens > 0 &&
                ` · ${t('foot.unpriced', { tokens: tokens(summary.totals.unpricedTokens, tokenUnit) })}`}
            </span>
            <span className="k-u-note__end">
              {t('gateway.foot.retention')} ·{' '}
              {t('foot.zone', { zone: zoneName(i18n.language, gatewayPage.today) })}
            </span>
          </footer>
        </>
      )}
    </div>
  )
}

function GatewayLoading() {
  const { t } = useTranslation('usage')
  const well = (span: number, height: number) => (
    <div className={`k-u-card k-u-span-${span} k-u-bones`} style={{ height }}>
      <span className="k-u-bone" style={{ width: 96 }} />
      <span className="k-u-bone" style={{ width: '40%' }} />
    </div>
  )
  return (
    <>
      <span role="status" className="sr-only">
        {t('page.loading')}
      </span>
      {well(3, 112)}
      {well(3, 112)}
      {well(3, 112)}
      {well(3, 112)}
      {well(8, 300)}
      {well(4, 300)}
      {well(12, 200)}
    </>
  )
}

function GatewayFigureCards({
  page,
  catalog,
  stoppedWithError,
}: {
  page: GatewayPage
  catalog: ReadonlyMap<string, ProviderMeta>
  stoppedWithError: boolean
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const rangeText = useRangeText()
  const formatCount = (value: number) => tokens(value, tokenUnit)
  const { summary, compare, hourly } = page
  const { totals } = summary

  const miniUnit: TrendUnit = 'day'
  const miniPeriods = useMemo(
    () => summary.miniBars.map((b) => ({ from: b.from, to: b.to, total: b.requests })),
    [summary.miniBars],
  )
  const miniLabels = usePeriodText(miniUnit, miniPeriods).long
  const miniCaption = stoppedWithError
    ? t('gateway.readAt', { time: clockTime(summary.readAt) })
    : t('figures.bars.day', { count: Math.max(1, miniPeriods.length) })

  const activePeriods = useMemo(() => {
    const set = new Set<number>()
    for (const p of summary.periods) {
      if (p.requests > 0) set.add(p.period)
    }
    return set.size
  }, [summary.periods])
  const per = hourly ? 'hour' : 'day'
  const reqAverage = activePeriods > 0 ? totals.requests / activePeriods : null

  const versus = (current: number, previous: number | null) => {
    if (compare.kind === 'since') {
      return { line: t('figures.since', { date: dayText(compare.from) }), when: null }
    }
    if (previous === null) return null
    const shift = change(current, previous)
    const sameTime = compare.kind === 'sameTime'
    const days = Math.max(1, Math.round((compare.range.to - compare.range.from) / 86_400_000))
    return {
      line:
        shift === null ? (
          t(sameTime ? 'figures.noneYesterday' : 'figures.noneBefore', { count: days })
        ) : (
          <Trans
            t={t}
            i18nKey={sameTime ? 'figures.vsYesterday' : 'figures.vsBefore'}
            values={{ change: changePercent(shift), count: days }}
            components={{ b: <b /> }}
          />
        ),
      when: sameTime
        ? t('figures.yesterdayUntil', { time: clockTime(compare.range.to) })
        : rangeText(compare.range.from, compare.range.to),
    }
  }

  const reqChange = versus(totals.requests, summary.compare?.requests ?? null)
  const costSummary = formatCurrencyList(totals.costs, null)
  const singleCurrency = costSummary.currencies.length === 1 ? costSummary.currencies[0]! : null
  const costChange =
    singleCurrency && summary.compare
      ? versus(totals.costs[singleCurrency] ?? 0, summary.compare.costs[singleCurrency] ?? 0)
      : null

  const unpricedTop = useMemo(() => {
    const entries = Object.entries(totals.unpricedByProvider)
      .filter(([, tok]) => tok > 0)
      .sort((a, b) => b[1] - a[1])
    if (entries.length === 0) return null
    const [id, tok] = entries[0]!
    return { name: resolveProviderMeta(id, catalog).name, tokens: tok }
  }, [totals.unpricedByProvider, catalog])

  const errorBreakdown = ERROR_KIND_ORDER.flatMap((kind) => {
    const count = totals.errorsByKind[kind] ?? 0
    return count > 0 ? [`${t(`gateway.errorKinds.${kind}`)} ${count}`] : []
  })

  const tokenPartsObj = {
    input: totals.input,
    output: totals.output,
    reasoning: totals.reasoning,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
  }

  return (
    <section className="k-u-figs k-u-span-12" aria-label={t('figures.label')}>
      <div className="k-u-card k-u-fig">
        <span className="k-u-fig__top">
          <span className="k-u-fig__name">
            <Icon icon={ArrowUpRight01Icon} size={13} />
            {t('metrics.requests')}
          </span>
          <span className="k-u-fig__cap">{miniCaption}</span>
        </span>
        <span className="k-u-fig__mid">
          <strong className="k-num" data-none={totals.requests <= 0 || undefined}>
            {totals.requests > 0 ? <Count value={totals.requests} /> : '—'}
          </strong>
          <GatewayMiniBars
            values={summary.miniBars.map((b) => b.requests)}
            labels={miniLabels}
            format={formatCount}
          />
        </span>
        <span className="k-u-fig__line">
          {reqChange?.when ? (
            <Tooltip>
              <TooltipTrigger render={<span />}>{reqChange.line}</TooltipTrigger>
              <TooltipContent>{reqChange.when}</TooltipContent>
            </Tooltip>
          ) : (
            (reqChange?.line ?? t('figures.none'))
          )}
        </span>
        <span className="k-u-fig__line">
          {reqAverage === null || totals.requests <= 0 ? (
            t('figures.none')
          ) : (
            <Trans
              t={t}
              i18nKey={`figures.requestsPer.requests.${per}`}
              values={{
                value: formatCount(reqAverage),
                tokens: formatCount(totals.tokens / totals.requests),
              }}
              components={{ b: <b /> }}
            />
          )}
        </span>
      </div>

      <div className="k-u-card k-u-fig">
        <span className="k-u-fig__top">
          <span className="k-u-fig__name">
            <Icon icon={Activity01Icon} size={13} />
            {t('figures.tokens')}
          </span>
          <span className="k-u-fig__cap">
            {stoppedWithError
              ? t('gateway.readAt', { time: clockTime(summary.readAt) })
              : t('figures.mix')}
          </span>
        </span>
        <span className="k-u-fig__mid">
          <strong className="k-num" data-none={totals.tokens <= 0 || undefined}>
            {totals.tokens > 0 ? <Count value={totals.tokens} /> : '—'}
          </strong>
          <GatewayComposition parts={tokenPartsObj} />
        </span>
        <span className="k-u-fig__line">
          {totals.cacheHitRate !== null ? (
            <Trans
              t={t}
              i18nKey="gateway.figures.cacheHit"
              values={{ rate: percent(totals.cacheHitRate) }}
              components={{ b: <b /> }}
            />
          ) : (
            t('figures.cacheNone')
          )}
        </span>
        <span className="k-u-fig__line">
          {totals.tokens > 0 ? (
            <Trans
              t={t}
              i18nKey="gateway.figures.ioSplit"
              values={{
                input: formatCount(totals.input + totals.cacheRead + totals.cacheWrite),
                output: formatCount(totals.output),
              }}
              components={{ b: <b /> }}
            />
          ) : (
            t('figures.none')
          )}
        </span>
      </div>

      <div className="k-u-card k-u-fig">
        <span className="k-u-fig__top">
          <span className="k-u-fig__name">
            <Icon icon={Coins01Icon} size={13} />
            {t('figures.cost')}
          </span>
          <span className="k-u-fig__cap">
            {costSummary.currencies.length > 1
              ? t('gateway.figures.currenciesCount', { count: costSummary.currencies.length })
              : miniCaption}
          </span>
        </span>
        <span className="k-u-fig__mid">
          <strong className="k-num" data-none={costSummary.text === null || undefined}>
            {costSummary.text ?? '—'}
          </strong>
          <span className="k-u-minibars" />
        </span>
        <span className="k-u-fig__line">
          {costSummary.currencies.length > 1 ? (
            t('gateway.figures.noFxCurrencies', {
              currencies: formatCurrencyNames(costSummary.currencies),
            })
          ) : costChange?.when ? (
            <Tooltip>
              <TooltipTrigger render={<span />}>{costChange.line}</TooltipTrigger>
              <TooltipContent>{costChange.when}</TooltipContent>
            </Tooltip>
          ) : costChange ? (
            costChange.line
          ) : costSummary.text ? (
            t('gateway.figures.providerPrices')
          ) : (
            t('figures.noPrice')
          )}
        </span>
        <span className="k-u-fig__line">
          {unpricedTop ? (
            t('figures.unpricedProvider', {
              provider: unpricedTop.name,
              tokens: formatCount(unpricedTop.tokens),
            })
          ) : singleCurrency && totals.requests > 0 ? (
            <Trans
              t={t}
              i18nKey="figures.costPer.requests"
              values={{
                value: formatCurrencyAmount(
                  (totals.costs[singleCurrency] ?? 0) / totals.requests,
                  singleCurrency,
                  'request',
                ),
              }}
              components={{ b: <b /> }}
            />
          ) : (
            t('figures.none')
          )}
        </span>
      </div>

      <div className="k-u-card k-u-fig">
        <span className="k-u-fig__top">
          <span className="k-u-fig__name">
            <Icon icon={Alert02Icon} size={13} />
            {t('gateway.figures.errors')}
          </span>
          <span className="k-u-fig__cap">
            {totals.requests > 0 ? percent(totals.errorRate) : t('gateway.figures.errorRate')}
          </span>
        </span>
        <span className="k-u-fig__mid">
          <strong
            className="k-num"
            data-none={totals.requests <= 0 || undefined}
            data-bad={totals.errorRate >= 0.02 || undefined}
          >
            {totals.requests > 0 ? exactCount(totals.errors) : '—'}
          </strong>
          <span className="k-num kp-gw-err-rate" data-warn={totals.errorRate >= 0.02 || undefined}>
            {totals.requests > 0 ? percent(totals.errorRate) : ''}
          </span>
        </span>
        <span className="k-u-fig__line">
          {errorBreakdown.length > 0 ? errorBreakdown.join(' · ') : t('gateway.figures.noErrors')}
        </span>
        <span className="k-u-fig__line">
          <Trans
            t={t}
            i18nKey="gateway.figures.ttftSummary"
            values={{
              p50: formatLatency(totals.ttftP50Ms),
              p95: formatLatency(totals.ttftP95Ms),
            }}
            components={{ b: <b /> }}
          />
        </span>
      </div>
    </section>
  )
}

function GatewayMiniBars({
  values,
  labels,
  format,
}: {
  values: readonly number[]
  labels: readonly string[]
  format: (value: number) => string
}) {
  const { t } = useTranslation('usage')
  const [tip, setTip] = useState<{ index: number; at: DOMRect } | null>(null)
  const n = values.length
  if (n === 0) return <span className="k-u-minibars" />
  const max = Math.max(...values)
  const slot = BARS_WIDTH / n
  const gap = n > 40 ? 0.5 : n > 14 ? 1 : 3
  const width = Math.max(1.5, Math.min(slot - gap, 10))
  const bar = (i: number) => {
    const h = values[i]! > 0 && max > 0 ? Math.max(2, (values[i]! / max) * (BARS_HEIGHT - 2)) : 0
    return { x: i * slot + (slot - width) / 2, y: BARS_HEIGHT - h, h }
  }
  const point = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const index = Math.min(
      n - 1,
      Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * n)),
    )
    const { x, y } = bar(index)
    setTip({ index, at: rectIn(event.currentTarget, x, Math.min(y, BARS_HEIGHT - 2), width, 0) })
  }
  return (
    <>
      <svg
        aria-hidden
        className="k-u-minibars"
        width={BARS_WIDTH}
        height={BARS_HEIGHT}
        viewBox={`0 0 ${BARS_WIDTH} ${BARS_HEIGHT}`}
        onPointerMove={point}
        onPointerLeave={() => setTip(null)}
      >
        {values.map((_, i) => {
          const { x, y, h } = bar(i)
          return h > 0 ? (
            <path
              key={i}
              d={topRounded(x, y, width, h, Math.min(2, width / 2))}
              data-last={i === n - 1 || undefined}
              data-on={tip?.index === i || undefined}
            />
          ) : null
        })}
      </svg>
      <ChartTip at={tip?.at ?? null}>
        {tip && (
          <TipRow
            label={labels[tip.index]}
            value={values[tip.index]! > 0 ? format(values[tip.index]!) : t('figures.none')}
          />
        )}
      </ChartTip>
    </>
  )
}

function GatewayComposition({ parts }: { parts: Record<TokenPart, number> }) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const [tip, setTip] = useState<{ part: TokenPart; at: DOMRect } | null>(null)
  const total = COMPOSITION.reduce((sum, part) => sum + parts[part], 0)
  if (total <= 0) return <span className="k-u-mix" />
  const shown = COMPOSITION.filter((part) => parts[part] > 0)
  return (
    <>
      <span aria-hidden className="k-u-mix" onPointerLeave={() => setTip(null)}>
        {shown.map((part) => (
          <i
            key={part}
            style={{ flexGrow: parts[part] / total, background: PART_COLOR[part] }}
            onPointerEnter={(event) =>
              setTip({ part, at: event.currentTarget.getBoundingClientRect() })
            }
          />
        ))}
      </span>
      <ChartTip at={tip?.at ?? null}>
        {tip && (
          <TipRow
            color={PART_COLOR[tip.part]}
            label={t(`parts.${tip.part}`)}
            value={`${tokens(parts[tip.part], tokenUnit)} · ${sharePercent(parts[tip.part] / total)}`}
          />
        )}
      </ChartTip>
    </>
  )
}

interface GatewayTrendBar {
  from: number
  to: number
  total: number
  byProvider: Record<string, number>
  costsByProvider: Record<string, CurrencyAmounts>
  dominantKey: { keyId: string; keyName: string | null } | null
}

function GatewayTrendCard({
  page,
  metric,
  providerOrder,
  catalog,
  keyNames,
  className,
}: {
  page: GatewayPage
  metric: Metric
  providerOrder: readonly string[]
  catalog: ReadonlyMap<string, ProviderMeta>
  keyNames: ReadonlyMap<string, string>
  className?: string
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const [plot, size] = useSize<HTMLDivElement>()
  const unit: TrendUnit = page.hourly ? 'hour' : 'day'
  const now = useClock((at) => Math.floor(at / 300_000) * 300_000)
  const begun = page.hourly ? hoursSoFar(page.starts, now).to : null

  const { bars, series, providerTotals, providerCosts, singleCurrency } = useMemo(() => {
    const primaryCur = formatCurrencyList(page.summary.totals.costs, null).currencies[0] ?? 'USD'
    const allCurs = formatCurrencyList(page.summary.totals.costs, null).currencies
    const singleCur = allCurs.length === 1 ? primaryCur : null

    const list: GatewayTrendBar[] = page.starts.slice(0, -1).map((from, i) => ({
      from,
      to: page.starts[i + 1]!,
      total: 0,
      byProvider: {},
      costsByProvider: {},
      dominantKey: null,
    }))
    const totalsByProvider: Record<string, number> = {}
    const costsMap: Record<string, CurrencyAmounts> = {}

    for (const row of page.summary.periods) {
      const bar = list[row.period]
      if (!bar) continue
      const costVal = singleCur !== null ? (row.costs[singleCur] ?? 0) : sumCostValues(row.costs)
      const val = metric === 'requests' ? row.requests : metric === 'tokens' ? row.tokens : costVal
      bar.byProvider[row.provider] = (bar.byProvider[row.provider] ?? 0) + val
      bar.total += val
      bar.costsByProvider[row.provider] ??= {}
      addCurrencyAmounts(bar.costsByProvider[row.provider]!, row.costs)
      totalsByProvider[row.provider] = (totalsByProvider[row.provider] ?? 0) + val
      costsMap[row.provider] ??= {}
      addCurrencyAmounts(costsMap[row.provider]!, row.costs)
      if (!bar.dominantKey && row.dominantKey) bar.dominantKey = row.dominantKey
    }

    const activeSeries = providerOrder.filter((id) => (totalsByProvider[id] ?? 0) > 0)
    return {
      bars: list,
      series: activeSeries,
      providerTotals: totalsByProvider,
      providerCosts: costsMap,
      singleCurrency: singleCur,
    }
  }, [page.starts, page.summary.periods, page.summary.totals.costs, metric, providerOrder])

  const drawn = series.join(' ')
  const [legend, setLegend] = useState<{ drawn: string; hidden: readonly string[] }>({
    drawn,
    hidden: [],
  })
  const hidden = legend.drawn === drawn ? legend.hidden : []
  const shown = shownSeries(series, hidden)
  const [chosen, setChosen] = useState<number | null>(null)
  const [tip, setTip] = useState<DOMRect | null>(null)

  const formatVal = (value: number) =>
    metric === 'cost'
      ? formatCurrencyAmount(value, singleCurrency ?? 'USD')
      : tokens(value, tokenUnit)

  const labels = usePeriodText(unit, bars)
  const later = (bar: GatewayTrendBar) => begun !== null && bar.from >= begun
  const past = bars.filter((bar) => !later(bar))
  const average = activeAverage(past.map((bar) => bar.total))
  const busiest = past.reduce<GatewayTrendBar | null>(
    (best, bar) => (bar.total > 0 && (!best || bar.total > best.total) ? bar : best),
    null,
  )
  const active = past.filter((bar) => bar.total > 0).length
  const empty = !past.some((bar) => bar.total > 0)

  const dominantNote = (() => {
    let bestBar: GatewayTrendBar | null = null
    for (const bar of past) {
      if (bar.dominantKey && (!bestBar || bar.total > bestBar.total)) bestBar = bar
    }
    if (!bestBar?.dominantKey) return null
    const idx = bars.indexOf(bestBar)
    const when = unit === 'hour' ? labels.short[idx] : labels.long[idx]
    const name =
      keyNames.get(bestBar.dominantKey.keyId) ??
      bestBar.dominantKey.keyName ??
      bestBar.dominantKey.keyId
    return { when, name }
  })()

  const width = size.width
  const height = size.height
  const plotW = Math.max(0, width - PAD_LEFT)
  const plotH = Math.max(0, height - PAD_TOP - PAD_BOTTOM)
  const top = Math.max(...bars.map((bar) => bar.total), average ?? 0, 0)
  const step = niceStep(top / 2)
  const yMax = top > 0 ? Math.ceil(top / step) * step : 1
  const y = (value: number) => PAD_TOP + plotH - (value / yMax) * plotH
  const n = bars.length
  const slot = n > 0 ? plotW / n : 0
  const barW = Math.max(1, Math.min(22, slot * (unit === 'hour' ? 0.64 : 0.7)))
  const xOf = (i: number) => PAD_LEFT + slot * i
  const stackTop = (bar: GatewayTrendBar) =>
    shown.reduce((sum, id) => sum + (bar.byProvider[id] ?? 0), 0)

  const point = (index: number, target: SVGSVGElement | null) => {
    setChosen(index)
    if (!target || index < 0) return setTip(null)
    const bar = bars[index]!
    const value = later(bar) ? 0 : stackTop(bar)
    setTip(rectIn(target, xOf(index) + slot / 2, y(value) - 2, 0, 0))
  }
  const svgOf = () => plot.current?.querySelector('svg') ?? null
  const onPointer = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    const index = Math.floor((event.clientX - box.left - PAD_LEFT) / slot)
    if (index < 0 || index >= n) {
      setChosen(null)
      return setTip(null)
    }
    if (index !== chosen) point(index, event.currentTarget)
  }
  const onKey = (event: KeyboardEvent) => {
    if (n === 0) return
    const from = chosen ?? n - 1
    const next =
      event.key === 'ArrowLeft'
        ? from - 1
        : event.key === 'ArrowRight'
          ? from + 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? n - 1
              : null
    if (next === null) return
    event.preventDefault()
    point(Math.min(n - 1, Math.max(0, next)), svgOf())
  }

  const ticks: number[] = []
  for (let value = 0; value <= yMax + step / 1000; value += step) ticks.push(value)

  const axis: { index: number; text: string; end: boolean }[] = []
  let lastX = -Infinity
  const lastDayIdx = unit === 'day' && n > 1 && bars[n - 1]!.from === page.today ? n - 1 : -1
  const endAt = lastDayIdx >= 0 ? lastDayIdx * slot + slot : Infinity
  for (let i = 0; i < n; i++) {
    const at = new Date(bars[i]!.from)
    const eligible =
      unit === 'hour'
        ? at.getHours() % (slot * 3 >= LABEL_GAP ? 3 : 6) === 0 && at.getMinutes() === 0
        : slot >= LABEL_GAP || at.getDay() === page.firstDay || i === 0
    if (!eligible || i === lastDayIdx) continue
    const x = i * slot + slot / 2
    if (x - lastX < LABEL_GAP || endAt - x < LABEL_GAP) continue
    axis.push({ index: i, text: labels.short[i]!, end: false })
    lastX = x
  }
  if (lastDayIdx >= 0) axis.push({ index: lastDayIdx, text: labels.short[lastDayIdx]!, end: true })

  const nowIndex = begun === null ? -1 : bars.findIndex((bar) => bar.from <= now && now < bar.to)
  const nowX =
    nowIndex < 0
      ? null
      : xOf(nowIndex) +
        slot *
          ((now - bars[nowIndex]!.from) / Math.max(1, bars[nowIndex]!.to - bars[nowIndex]!.from))
  const peak = busiest && !later(busiest) ? bars.indexOf(busiest) : -1
  const chosenBar = chosen === null ? null : bars[chosen]

  const titleKey =
    metric === 'requests'
      ? unit === 'hour'
        ? 'trend.requestsHourly'
        : 'trend.requestsDaily'
      : metric === 'cost'
        ? unit === 'hour'
          ? 'trend.costHourly'
          : 'trend.costDaily'
        : unit === 'hour'
          ? 'trend.hourly'
          : 'trend.daily'
  const title = t(titleKey)

  return (
    <section className={`k-u-card k-u-trend ${className ?? ''}`} aria-label={title}>
      <header className="k-u-card__head">
        <h3>{title}</h3>
        <span role="group" aria-label={t('gateway.trend.legend')} className="k-u-legend">
          {series.map((id) => {
            const on = shown.includes(id)
            const last = on && shown.length === 1
            const meta = resolveProviderMeta(id, catalog)
            const legendValue =
              metric === 'cost'
                ? (formatCurrencyList(providerCosts[id], null).text ?? t('noPrice'))
                : tokens(providerTotals[id] ?? 0, tokenUnit)
            const item = (
              <>
                <i style={{ background: providerSeriesColor(id, providerOrder) }} />
                {meta.name}
                <b className="k-num">{legendValue}</b>
              </>
            )
            return series.length > 1 ? (
              <button
                key={id}
                type="button"
                aria-pressed={on}
                title={last ? t('gateway.trend.keepOne') : undefined}
                className="k-u-legend__item"
                onClick={() =>
                  setLegend({
                    drawn,
                    hidden: legendHidden(
                      series,
                      on ? shown.filter((other) => other !== id) : [...shown, id],
                      hidden,
                    ),
                  })
                }
              >
                {item}
              </button>
            ) : (
              <span key={id} className="k-u-legend__item">
                {item}
              </span>
            )
          })}
        </span>
      </header>

      <div
        ref={plot}
        className="k-u-plot"
        tabIndex={empty ? undefined : 0}
        aria-label={empty ? undefined : t('trend.plot', { title })}
        onKeyDown={onKey}
        onFocus={(event) => {
          if (event.target.matches(':focus-visible') && n > 0)
            point(peak >= 0 ? peak : n - 1, svgOf())
        }}
        onBlur={() => {
          setChosen(null)
          setTip(null)
        }}
      >
        {empty ? (
          <p className="k-u-plot__empty">
            {metric === 'cost' && page.summary.totals.tokens > 0 ? t('noCost') : t('noUsage')}
          </p>
        ) : (
          width > 0 &&
          height > 0 && (
            <svg
              aria-hidden
              width={width}
              height={height}
              onPointerMove={onPointer}
              onPointerLeave={() => {
                setChosen(null)
                setTip(null)
              }}
            >
              {unit === 'day' &&
                bars.map((bar, i) => {
                  const weekday = new Date(bar.from).getDay()
                  return weekday === 0 || weekday === 6 ? (
                    <rect
                      key={`w${i}`}
                      className="k-u-plot__weekend"
                      x={xOf(i)}
                      y={PAD_TOP - 4}
                      width={slot}
                      height={plotH + 4}
                    />
                  ) : null
                })}
              {ticks.map((value) => (
                <g key={value}>
                  <line
                    className={value === 0 ? 'k-u-plot__base' : 'k-u-plot__grid'}
                    x1={PAD_LEFT}
                    x2={width}
                    y1={y(value)}
                    y2={y(value)}
                  />
                  <text
                    className="k-u-plot__label"
                    x={PAD_LEFT - 8}
                    y={y(value) + 3.5}
                    textAnchor="end"
                  >
                    {value === 0 ? '0' : formatVal(value)}
                  </text>
                </g>
              ))}
              {chosen !== null && (
                <rect
                  className="k-u-plot__hover"
                  x={xOf(chosen)}
                  y={PAD_TOP - 4}
                  width={slot}
                  height={plotH + 4}
                />
              )}
              {bars.map((bar, i) => {
                if (later(bar)) return null
                const x = xOf(i) + (slot - barW) / 2
                const parts = shown
                  .map((id) => ({ id, value: bar.byProvider[id] ?? 0 }))
                  .filter((part) => part.value > 0)
                let sum = 0
                return parts.map((part, k) => {
                  const y0 = y(sum)
                  sum += part.value
                  const y1 = y(sum)
                  const h = Math.max(y0 - y1 - (k > 0 ? SEGMENT_GAP : 0), 0.8)
                  const fill = providerSeriesColor(part.id, providerOrder)
                  return k === parts.length - 1 ? (
                    <path
                      key={`${i}-${part.id}`}
                      d={topRounded(x, y1, barW, h, Math.min(3, barW / 2))}
                      fill={fill}
                    />
                  ) : (
                    <rect
                      key={`${i}-${part.id}`}
                      x={x}
                      y={y1}
                      width={barW}
                      height={h}
                      fill={fill}
                    />
                  )
                })
              })}
              {average !== null && (
                <line
                  className="k-u-plot__avg"
                  data-dashed=""
                  x1={PAD_LEFT}
                  x2={width}
                  y1={y(average)}
                  y2={y(average)}
                />
              )}
              {nowX !== null && (
                <g className="k-u-plot__now">
                  <line x1={nowX} x2={nowX} y1={PAD_TOP - 4} y2={y(0)} />
                  <text x={nowX - 5} y={PAD_TOP + 2} textAnchor="end">
                    {t('trend.now')}
                  </text>
                </g>
              )}
              {peak >= 0 && (
                <text
                  className="k-u-plot__peak"
                  x={xOf(peak) + slot / 2}
                  y={y(stackTop(bars[peak]!)) - 7}
                  textAnchor="middle"
                >
                  {formatVal(stackTop(bars[peak]!))}
                </text>
              )}
              {axis.map(({ index, text: label, end }) => (
                <text
                  key={index}
                  className="k-u-plot__label"
                  data-today={end || undefined}
                  x={end ? width : xOf(index) + slot / 2}
                  y={height - 5}
                  textAnchor={end ? 'end' : 'middle'}
                >
                  {end ? t('trend.today') : label}
                </text>
              ))}
            </svg>
          )
        )}

        <ChartTip at={tip}>
          {chosenBar && (
            <>
              <span className="k-u-tip__title">{labels.long[chosen!]}</span>
              {later(chosenBar) ? (
                <TipRow label={t('trend.toCome')} value="" />
              ) : (
                <>
                  {shown
                    .filter((id) => (chosenBar.byProvider[id] ?? 0) > 0)
                    .map((id) => (
                      <TipRow
                        key={id}
                        color={providerSeriesColor(id, providerOrder)}
                        label={resolveProviderMeta(id, catalog).name}
                        value={
                          metric === 'cost'
                            ? (formatCurrencyList(chosenBar.costsByProvider[id], null).text ??
                              t('noPrice'))
                            : formatVal(chosenBar.byProvider[id]!)
                        }
                      />
                    ))}
                  {stackTop(chosenBar) > 0 ? (
                    shown.filter((id) => (chosenBar.byProvider[id] ?? 0) > 0).length > 1 && (
                      <TipRow
                        label={t('trend.total')}
                        value={formatVal(stackTop(chosenBar))}
                        strong
                      />
                    )
                  ) : (
                    <TipRow label={t('figures.none')} value="" />
                  )}
                </>
              )}
            </>
          )}
        </ChartTip>
      </div>

      {!empty && (
        <footer className="k-u-foot">
          {busiest && (
            <span>
              <Trans
                t={t}
                i18nKey="trend.busiest"
                values={{
                  when:
                    unit === 'hour'
                      ? labels.short[bars.indexOf(busiest)]
                      : labels.long[bars.indexOf(busiest)],
                  value: formatVal(busiest.total),
                }}
                components={{ b: <b /> }}
              />
            </span>
          )}
          <span>
            <Trans
              t={t}
              i18nKey={`trend.active.${unit}`}
              values={{ active, count: past.length }}
              components={{ b: <b /> }}
            />
          </span>
          {dominantNote && (
            <span className="k-u-foot__end">
              <Trans
                t={t}
                i18nKey="gateway.trend.dominantKey"
                values={{ when: dominantNote.when, key: dominantNote.name }}
                components={{ b: <b /> }}
              />
            </span>
          )}
        </footer>
      )}
    </section>
  )
}

const SERIES_COLORS = [
  'var(--series-1)',
  'var(--series-2)',
  'var(--series-3)',
  'var(--series-4)',
  'var(--series-5)',
  'var(--series-6)',
] as const

function GatewayBreakdownCard({
  summary,
  metric,
  keyNames,
  selectedSource,
  onSelectSource,
  className,
}: {
  summary: GatewayUsageSummary
  metric: Metric
  keyNames: ReadonlyMap<string, string>
  selectedSource: string | 'all'
  onSelectSource: (next: string | 'all') => void
  className?: string
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const [group, setGroup] = useState<'source' | 'model'>('source')
  const [hover, setHover] = useState<{ key: string; at: DOMRect | null } | null>(null)

  const lines = useMemo(() => {
    if (group === 'source') {
      return summary.bySource.map((row, idx) => {
        const label =
          row.kind === 'session'
            ? row.agentId
              ? usageAgentName(row.agentId)
              : t('gateway.log.sessionFallback')
            : ((row.keyId ? keyNames.get(row.keyId) : null) ??
              row.keyName ??
              row.keyId ??
              t('gateway.keysGroup'))
        const sub =
          row.kind === 'session' && row.sessionCount > 0
            ? t('gateway.breakdown.sessions', { count: row.sessionCount })
            : row.kind === 'key'
              ? t('gateway.breakdown.keyTag')
              : null
        const costSum = sumCostValues(row.costs)
        return {
          key: row.key,
          label,
          sub,
          kind: row.kind,
          agentId: row.agentId,
          mono: false,
          color: SERIES_COLORS[idx % SERIES_COLORS.length]!,
          value: metric === 'requests' ? row.requests : metric === 'tokens' ? row.tokens : costSum,
          requests: row.requests,
          tokens: row.tokens,
          costs: row.costs,
        }
      })
    }
    return summary.byModel.map((row, idx) => {
      const costSum = sumCostValues(row.costs)
      return {
        key: `${row.provider}\n${row.model}`,
        label: row.model || t('breakdown.unknownModel'),
        sub: null as string | null,
        kind: 'model' as const,
        agentId: '' as const,
        mono: Boolean(row.model),
        color: SERIES_COLORS[idx % SERIES_COLORS.length]!,
        value: metric === 'requests' ? row.requests : metric === 'tokens' ? row.tokens : costSum,
        requests: row.requests,
        tokens: row.tokens,
        costs: row.costs,
      }
    })
  }, [group, summary.bySource, summary.byModel, metric, keyNames, t])

  const total = useMemo(() => lines.reduce((sum, l) => sum + l.value, 0), [lines])
  const costText = formatCurrencyList(summary.totals.costs, null).text

  const r = DONUT / 2 - DONUT_STROKE / 2
  const circ = 2 * Math.PI * r
  const parts = lines.map((line) => (total > 0 ? (line.value / total) * circ : 0))
  const starts = parts.map((_, i) => parts.slice(0, i).reduce((sum, p) => sum + p, 0))

  return (
    <section className={`k-u-card k-u-bd ${className ?? ''}`} aria-labelledby="gw-breakdown-title">
      <header className="k-u-card__head">
        <h3 id="gw-breakdown-title">{t('breakdown.title')}</h3>
        <SegmentedControl<'source' | 'model'>
          aria-label={t('breakdown.groupBy')}
          variant="tray"
          size="sm"
          className="ml-auto"
          value={group}
          onChange={(next) => {
            setGroup(next)
            setHover(null)
          }}
          options={[
            { value: 'source', label: t('gateway.breakdown.source') },
            { value: 'model', label: t('breakdown.groups.model') },
          ]}
        />
      </header>
      {total <= 0 ? (
        <p className="k-u-bd__none">{t('noUsage')}</p>
      ) : (
        <div className="k-u-bd__body" onPointerLeave={() => setHover(null)}>
          <div className="k-u-bd__top">
            <svg
              aria-hidden
              className="k-u-donut"
              width={DONUT}
              height={DONUT}
              viewBox={`0 0 ${DONUT} ${DONUT}`}
              onPointerLeave={() => setHover(null)}
            >
              {lines.map((line, i) => {
                const part = parts[i]!
                if (part <= 0) return null
                const gap = lines.length > 1 && part > 3 ? DONUT_GAP : 0
                return (
                  <circle
                    key={line.key}
                    cx={DONUT / 2}
                    cy={DONUT / 2}
                    r={r}
                    fill="none"
                    stroke={line.color}
                    strokeWidth={DONUT_STROKE}
                    strokeDasharray={`${Math.max(part - gap, 0.6)} ${circ}`}
                    strokeDashoffset={-starts[i]!}
                    transform={`rotate(-90 ${DONUT / 2} ${DONUT / 2})`}
                    data-dim={(hover !== null && hover.key !== line.key) || undefined}
                    onPointerMove={(event) =>
                      setHover({
                        key: line.key,
                        at: new DOMRect(event.clientX, event.clientY - 4, 0, 0),
                      })
                    }
                  />
                )
              })}
            </svg>
            <div className="k-u-bd__sum">
              <strong className="k-num">
                {metric === 'cost'
                  ? (costText ?? t('noPrice'))
                  : tokens(
                      metric === 'requests' ? summary.totals.requests : summary.totals.tokens,
                      tokenUnit,
                    )}
              </strong>
              <span>
                {t(
                  group === 'source' ? 'gateway.breakdown.acrossSource' : 'breakdown.across.model',
                  { count: lines.length },
                )}
              </span>
              <span>
                {metric === 'cost' ? (
                  <Trans
                    t={t}
                    i18nKey="breakdown.tokens"
                    values={{ tokens: tokens(summary.totals.tokens, tokenUnit) }}
                    components={{ b: <b /> }}
                  />
                ) : costText ? (
                  <b>{costText}</b>
                ) : (
                  t('noPrice')
                )}
              </span>
            </div>
          </div>
          <div className="k-u-bd__scroll">
            <table className="k-u-bd__table" data-cols={4}>
              <thead>
                <tr>
                  <th scope="col">
                    {t(group === 'source' ? 'gateway.breakdown.source' : 'breakdown.groups.model')}
                  </th>
                  <th scope="col">{t(`metrics.${metric}`)}</th>
                  <th scope="col">{t(metric === 'cost' ? 'metrics.tokens' : 'metrics.cost')}</th>
                  <th scope="col">{t('breakdown.share')}</th>
                </tr>
              </thead>
              <tbody>
                {lines.slice(0, 8).map((line) => {
                  const clickable = group === 'source'
                  const selected = clickable && selectedSource === line.key
                  const lineCost = formatCurrencyList(line.costs, null).text
                  return (
                    <tr
                      key={line.key}
                      data-clickable={clickable || undefined}
                      data-selected={selected || undefined}
                      onPointerEnter={() => setHover({ key: line.key, at: null })}
                      onClick={
                        clickable ? () => onSelectSource(selected ? 'all' : line.key) : undefined
                      }
                    >
                      <th scope="row" title={line.label}>
                        <i style={{ background: line.color }} />
                        {line.kind === 'session' && line.agentId ? (
                          <AgentMark agent={line.agentId as AgentId} size={13} />
                        ) : line.kind === 'key' ? (
                          <Icon icon={Key01Icon} size={13} />
                        ) : null}
                        <span className="k-u-bd__label" data-mono={line.mono || undefined}>
                          {line.label}
                        </span>
                        {line.sub && <span className="k-u-meta kp-gw-sub">{line.sub}</span>}
                      </th>
                      <td className="k-num">
                        {metric === 'cost'
                          ? (lineCost ?? t('noPrice'))
                          : tokens(metric === 'requests' ? line.requests : line.tokens, tokenUnit)}
                      </td>
                      <td className="k-num" data-faint="">
                        {metric === 'cost'
                          ? tokens(line.tokens, tokenUnit)
                          : (lineCost ?? t('noPrice'))}
                      </td>
                      <td className="k-num" data-faint="">
                        {total > 0 ? shareWhole(line.value / total) : '—'}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <ChartTip at={hover?.at ?? null}>
        {hover?.at &&
          (() => {
            const line = lines.find((l) => l.key === hover.key)
            if (!line) return null
            return (
              <TipRow
                color={line.color}
                label={line.label}
                value={
                  metric === 'cost'
                    ? (formatCurrencyList(line.costs, null).text ?? t('noPrice'))
                    : exactCount(metric === 'requests' ? line.requests : line.tokens)
                }
              />
            )
          })()}
      </ChartTip>
    </section>
  )
}

function GatewayProviderTable({
  summary,
  catalog,
  selectedProvider,
  onSelectProvider,
  className,
}: {
  summary: GatewayUsageSummary
  catalog: ReadonlyMap<string, ProviderMeta>
  selectedProvider: string | 'all'
  onSelectProvider: (next: string | 'all') => void
  className?: string
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const rows = summary.byProvider

  return (
    <section
      className={`k-u-card kp-gw-providers ${className ?? ''}`}
      aria-labelledby="gw-providers-title"
    >
      <header className="k-u-card__head">
        <h3 id="gw-providers-title">{t('providers.title')}</h3>
        <span className="k-u-meta">{t('providers.count', { count: rows.length })}</span>
      </header>
      {rows.length === 0 ? (
        <p className="k-u-bd__none">{t('noUsage')}</p>
      ) : (
        <div className="kp-gw-table-wrap">
          <table className="k-u-bd__table" data-cols="8">
            <thead>
              <tr>
                <th scope="col">{t('gateway.providerTable.provider')}</th>
                <th scope="col">{t('gateway.providerTable.requests')}</th>
                <th scope="col">{t('gateway.providerTable.tokens')}</th>
                <th scope="col">{t('gateway.providerTable.cacheHit')}</th>
                <th scope="col">{t('gateway.providerTable.cost')}</th>
                <th scope="col">{t('gateway.providerTable.errors')}</th>
                <th scope="col">{t('gateway.providerTable.ttft')}</th>
                <th scope="col">{t('gateway.providerTable.balance')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const meta = resolveProviderMeta(row.provider, catalog)
                const selected = selectedProvider === meta.id
                const costText = formatCurrencyList(row.costs, null).text
                const highError = row.errorRate >= 0.02 || row.errors >= 3
                const balanceText = meta.balance
                  ? formatCurrencyAmount(meta.balance.amount, meta.balance.currency)
                  : '—'
                return (
                  <tr
                    key={meta.id}
                    data-clickable=""
                    data-selected={selected || undefined}
                    onClick={() => onSelectProvider(selected ? 'all' : meta.id)}
                  >
                    <th scope="row">
                      <ProviderMark
                        provider={meta.id}
                        icon={meta.icon}
                        local={meta.local}
                        size={15}
                        boxSize={18}
                      />
                      <span className="k-u-bd__label">{meta.name}</span>
                      {meta.local && <span className="k-u-meta">· {t('providers.localTier')}</span>}
                    </th>
                    <td className="k-num" title={exactCount(row.requests)}>
                      {tokens(row.requests, tokenUnit)}
                    </td>
                    <td className="k-num" title={exactCount(row.tokens)}>
                      {tokens(row.tokens, tokenUnit)}
                    </td>
                    <td className="k-num" data-faint="">
                      {row.cacheHitRate !== null ? percent(row.cacheHitRate) : '—'}
                    </td>
                    <td className="k-num" data-faint={costText === null || undefined}>
                      {costText ?? t('noPrice')}
                    </td>
                    <td
                      className={`k-num ${highError ? 'kp-warn' : ''}`}
                      data-faint={row.errors === 0 || undefined}
                    >
                      {row.errors > 0
                        ? `${exactCount(row.errors)} (${percent(row.errorRate)})`
                        : '0'}
                    </td>
                    <td className="k-num" data-faint="">
                      {formatLatency(row.ttftP50Ms)}
                    </td>
                    <td className="k-num" data-faint={balanceText === '—' || undefined}>
                      {balanceText}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

function priceDate(asOf: string, language: string): string {
  const [year, month, day] = asOf.split('-').map(Number)
  return new Intl.DateTimeFormat(language, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(year!, month! - 1, day!))
}

function zoneName(language: string, at: number): string {
  const parts = new Intl.DateTimeFormat(language, { timeZoneName: 'shortOffset' }).formatToParts(at)
  return parts.find((part) => part.type === 'timeZoneName')?.value ?? ''
}
