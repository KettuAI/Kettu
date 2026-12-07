// The four figures under the plan limits: tokens, requests, the estimated cost and what came from
// the prompt cache, whatever the metric, each set against the period before.

import { useMemo, useState, type PointerEvent, type ReactNode } from 'react'
import {
  Activity01Icon,
  ArrowUpRight01Icon,
  Coins01Icon,
  DatabaseIcon,
} from '@hugeicons/core-free-icons'
import { Trans, useTranslation } from 'react-i18next'
import { hasCurrencyAmounts, type CurrencyAmounts, type UsageScope } from '@shared/usage'
import { Icon } from '@renderer/components/affect/app-shell'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { clockTime, percent, tokens, usd } from '@renderer/lib/format'
import type { UsagePage as PageData } from '@renderer/stores/usage'
import { ChartTip, TipRow } from './chart'
import { Count } from './count'
import { formatCurrencyAmount, formatCurrencyList } from './currency'
import {
  addDays,
  change,
  dayTotals,
  figures,
  fromCache,
  metricKind,
  metricValue,
  tokenParts,
  trend,
  type AgentFilter,
  type DayTotal,
  type Metric,
  type TokenPart,
} from './model'
import { resolveProviderMeta, type ProviderMeta } from './provider-meta'
import { COMPOSITION, PART_COLOR, rectIn, topRounded } from './plot'
import { changePercent, dayText, sharePercent, usePeriodText, useRangeText } from './text'

/** The days the small bars show for a one-day range, whose trend is by hour: the week to it. */
const WEEK = 7
const BARS_WIDTH = 96
const BARS_HEIGHT = 30

function currencyAmountFor(
  currency: string,
  amounts: CurrencyAmounts | undefined,
  fallbackUsd: number | null,
): number {
  if (amounts && currency in amounts) return amounts[currency] ?? 0
  return currency === 'USD' ? (fallbackUsd ?? 0) : 0
}

/** One day's totals per hour, the hour starts they were summed over, and whether clocks change. */
export interface HourTotals {
  totals: DayTotal[]
  starts: number[]
  zoned: boolean
}

export function FigureCards({
  page,
  days,
  hours,
  begun,
  agent,
  scope,
  providers,
}: {
  page: PageData
  /** The page's days for the agents the filter keeps. */
  days: DayTotal[]
  hours: HourTotals | null
  /** The end of the hour under way, for a one-day range. */
  begun: number
  agent: AgentFilter
  scope: UsageScope
  providers?: ReadonlyMap<string, ProviderMeta>
}) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const formatCount = (value: number) => tokens(value, tokenUnit)
  const rangeText = useRangeText()
  const { range, compare } = page
  const requestKind = metricKind('requests', scope) as 'requests' | 'turns'
  const facts = useMemo(() => figures(days, range), [days, range])
  // A day so far is counted by its hours, any other range by its days.
  const span = useMemo(
    () => (hours ? figures(hours.totals, { from: hours.starts[0]!, to: begun }) : facts),
    [hours, begun, facts],
  )
  const before = useMemo(() => {
    if (compare.kind === 'before') return figures(days, compare.range)
    if (compare.kind === 'sameTime' && page.sameTime) {
      const starts = [compare.range.from, compare.range.to]
      return figures(dayTotals(page.sameTime, starts, agent), compare.range)
    }
    return null
  }, [compare, days, page.sameTime, agent])

  // The small bars: the week up to a one-day range, else the trend's periods.
  const week = useMemo(
    () =>
      hours
        ? days.filter((d) => d.day >= addDays(range.from, 1 - WEEK) && d.day <= range.from)
        : null,
    [hours, days, range.from],
  )
  const periods = useMemo(() => {
    const of = (metric: Metric) =>
      week
        ? week.map((d) => ({
            from: d.day,
            to: addDays(d.day, 1),
            total: metricValue(d.parts, metric, scope) ?? 0,
          }))
        : trend(days, range, page.firstDay, metric, scope).bars
    return { tokens: of('tokens'), requests: of('requests'), cost: of('cost') }
  }, [week, days, range, page.firstDay, scope])
  const unit = week ? 'day' : trend(days, range, page.firstDay).unit
  const labels = usePeriodText(unit, periods.tokens).long
  const caption = t(`figures.bars.${unit}`, {
    count: periods.tokens.length,
  })

  const used = facts.activeDays > 0
  const requests = metricValue(facts.parts, 'requests', scope) ?? 0
  const cost = facts.parts.cost
  const costSummary = formatCurrencyList(facts.parts.costs, cost)
  const hasGatewayCosts = hasCurrencyAmounts(facts.parts.gatewayCosts)
  const hasSubscriptionCosts = hasCurrencyAmounts(facts.parts.subscriptionCosts)
  const gatewayCostSummary = hasGatewayCosts
    ? formatCurrencyList(facts.parts.gatewayCosts, null)
    : null
  const subscriptionCostSummary = hasSubscriptionCosts
    ? formatCurrencyList(facts.parts.subscriptionCosts, null)
    : null
  const savedSummary = formatCurrencyList(
    facts.parts.cacheSavedByCurrency,
    facts.parts.cacheSaved > 0 ? facts.parts.cacheSaved : null,
  )
  const primaryCurrency = costSummary.currencies[0] ?? 'USD'
  const singleCurrency = costSummary.currencies.length === 1 ? primaryCurrency : null
  const costMiniValues = useMemo(() => {
    if (singleCurrency && singleCurrency !== 'USD' && week) {
      return week.map((d) => currencyAmountFor(primaryCurrency, d.parts.costs, d.parts.cost))
    }
    return periods.cost.map((p) => p.total)
  }, [singleCurrency, week, periods.cost, primaryCurrency])
  const costMiniFormat = (value: number) =>
    singleCurrency ? formatCurrencyAmount(value, singleCurrency) : usd(value)
  const unpricedProviders = useMemo(() => {
    const map = page.summary.unpricedByProvider
    if (!map) return []
    return Object.entries(map)
      .filter(([, tok]) => tok > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([id, tok]) => ({
        id,
        name: id ? resolveProviderMeta(id, providers ?? new Map()).name : '',
        tokens: tok,
      }))
  }, [page.summary.unpricedByProvider, providers])
  const per = hours ? 'hour' : 'day'
  const perPeriod = (value: number) => (span.activeDays > 0 ? value / span.activeDays : null)
  const unpriced = facts.parts.unpricedTokens
  const cache = fromCache(facts.parts)

  /** The line that sets a figure against the period before, or says since when it counts. */
  const versus = (current: number, previous: number | null): Versus | null => {
    if (compare.kind === 'since') {
      return { line: t('figures.since', { date: dayText(compare.from) }), when: null }
    }
    if (previous === null) return null
    const shift = change(current, previous)
    const sameTime = compare.kind === 'sameTime'
    const days = Math.round((compare.range.to - compare.range.from) / 86_400_000)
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
  const tokenChange = versus(facts.tokens, before?.tokens ?? null)
  const requestChange = versus(
    requests,
    before ? (metricValue(before.parts, 'requests', scope) ?? 0) : null,
  )
  const singleCostTotal =
    singleCurrency !== null ? currencyAmountFor(primaryCurrency, facts.parts.costs, cost) : null
  const singleCostBefore =
    singleCurrency !== null && before
      ? currencyAmountFor(primaryCurrency, before.parts.costs, before.parts.cost)
      : null
  const costChange =
    hasGatewayCosts && hasSubscriptionCosts
      ? null
      : singleCostTotal === null
        ? null
        : versus(singleCostTotal, singleCostBefore)

  const average = perPeriod(facts.tokens)
  const requestAverage = perPeriod(requests)
  return (
    <section className="k-u-figs k-u-span-12" aria-label={t('figures.label')}>
      <Figure
        icon={Activity01Icon}
        label={t('figures.tokens')}
        caption={caption}
        value={used ? <Count value={facts.tokens} /> : null}
        side={
          <MiniBars
            values={periods.tokens.map((p) => p.total)}
            labels={labels}
            format={formatCount}
          />
        }
        change={tokenChange}
        second={
          average === null ? (
            t('figures.none')
          ) : (
            <Trans
              t={t}
              i18nKey={`figures.tokensPer.${per}`}
              values={{
                value: formatCount(average),
                active: span.activeDays,
                count: span.days,
              }}
              components={{ b: <b /> }}
            />
          )
        }
      />
      <Figure
        icon={ArrowUpRight01Icon}
        label={t(`metrics.${requestKind}`)}
        caption={caption}
        value={used ? <Count value={requests} /> : null}
        side={
          <MiniBars
            values={periods.requests.map((p) => p.total)}
            labels={labels}
            format={formatCount}
          />
        }
        change={requestChange}
        second={
          requestAverage === null || requests <= 0 ? (
            t('figures.none')
          ) : (
            <Trans
              t={t}
              i18nKey={`figures.requestsPer.${requestKind}.${per}`}
              values={{
                value: formatCount(requestAverage),
                tokens: formatCount(facts.tokens / requests),
              }}
              components={{ b: <b /> }}
            />
          )
        }
      />
      <Figure
        icon={Coins01Icon}
        label={t('figures.cost')}
        caption={caption}
        value={costSummary.text}
        side={<MiniBars values={costMiniValues} labels={labels} format={costMiniFormat} />}
        change={costChange}
        first={
          gatewayCostSummary?.text && subscriptionCostSummary?.text ? (
            <Trans
              t={t}
              i18nKey="figures.costSplit"
              values={{
                gateway: gatewayCostSummary.text,
                subscription: subscriptionCostSummary.text,
              }}
              components={{ b: <b /> }}
            />
          ) : costSummary.currencies.length > 1 ? (
            t('figures.noFxNote')
          ) : null
        }
        second={
          costSummary.text === null ? (
            used ? (
              t('figures.noPrice')
            ) : (
              t('figures.none')
            )
          ) : unpricedProviders.length > 0 && unpricedProviders[0]!.name ? (
            <Tooltip>
              <TooltipTrigger render={<span className="k-u-fig__hint" />}>
                {t('figures.unpricedProvider', {
                  provider: unpricedProviders[0]!.name,
                  tokens: formatCount(unpricedProviders[0]!.tokens),
                })}
              </TooltipTrigger>
              <TooltipContent className="max-w-72">
                {t('figures.unpriced', { tokens: formatCount(unpriced) })}
              </TooltipContent>
            </Tooltip>
          ) : (
            <>
              {requests > 0 && singleCostTotal !== null && singleCurrency && (
                <Trans
                  t={t}
                  i18nKey={`figures.costPer.${requestKind}`}
                  values={{
                    value: formatCurrencyAmount(singleCostTotal / requests, singleCurrency),
                  }}
                  components={{ b: <b /> }}
                />
              )}
              {unpriced > 0 && (
                <>
                  {requests > 0 && singleCostTotal !== null && ' · '}
                  <Tooltip>
                    <TooltipTrigger render={<span className="k-u-fig__hint" />}>
                      {t('figures.unpricedShort', { tokens: formatCount(unpriced) })}
                    </TooltipTrigger>
                    <TooltipContent className="max-w-72">
                      {t('figures.unpriced', { tokens: formatCount(unpriced) })}
                    </TooltipContent>
                  </Tooltip>
                </>
              )}
            </>
          )
        }
      />
      <Figure
        icon={DatabaseIcon}
        label={t('figures.cache')}
        caption={t('figures.mix')}
        value={cache.share === null ? null : percent(cache.share)}
        side={<Composition parts={facts.parts} />}
        first={
          cache.share === null ? null : savedSummary.text ? (
            <Trans
              t={t}
              i18nKey="figures.saved"
              values={{ cost: savedSummary.text }}
              components={{ ok: <span className="k-u-fig__saved" /> }}
            />
          ) : (
            t(cache.read > 0 ? 'figures.savedNone' : 'figures.cacheNone')
          )
        }
        second={
          cache.share === null ? (
            t('figures.none')
          ) : (
            <Trans
              t={t}
              i18nKey="figures.cacheParts"
              values={{
                read: formatCount(facts.parts.cacheRead),
                written: formatCount(facts.parts.cacheWrite),
              }}
              components={{ b: <b /> }}
            />
          )
        }
      />
    </section>
  )
}

/** A line that sets a figure against the period before, and that period for its tooltip. */
type Versus = { line: ReactNode; when: string | null }

/** A figure's card: its name and the bars' period, the value beside the bars, two lines under. */
function Figure({
  icon,
  label,
  caption,
  value,
  side,
  change,
  first,
  second,
}: {
  icon: Parameters<typeof Icon>[0]['icon']
  label: string
  caption: string
  value: ReactNode
  side: ReactNode
  /** The first line when it sets the figure against the period before. */
  change?: Versus | null
  first?: ReactNode
  second: ReactNode
}) {
  return (
    <div className="k-u-card k-u-fig">
      <span className="k-u-fig__top">
        <span className="k-u-fig__name">
          <Icon icon={icon} size={13} />
          {label}
        </span>
        <span className="k-u-fig__cap">{caption}</span>
      </span>
      <span className="k-u-fig__mid">
        <strong className="k-num" data-none={value === null || undefined}>
          {value ?? '—'}
        </strong>
        {side}
      </span>
      <span className="k-u-fig__line">
        {change?.when ? (
          <Tooltip>
            <TooltipTrigger render={<span />}>{change.line}</TooltipTrigger>
            <TooltipContent>{change.when}</TooltipContent>
          </Tooltip>
        ) : change ? (
          change.line
        ) : (
          first
        )}
      </span>
      <span className="k-u-fig__line">{second}</span>
    </div>
  )
}

/** A figure's small bars, the last one darker, each telling its period and amount on hover. */
function MiniBars({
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

/** What the tokens are made of, as one bar of its kinds, each telling its share on hover. */
function Composition({ parts }: { parts: Parameters<typeof tokenParts>[0] }) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const [tip, setTip] = useState<{ part: TokenPart; at: DOMRect } | null>(null)
  const total = COMPOSITION.reduce((sum, part) => sum + parts[part], 0)
  if (total <= 0) return <span className="k-u-mix" />
  const shares = new Map(tokenParts(parts, total).map((p) => [p.part, p]))
  const shown = COMPOSITION.filter((part) => (shares.get(part)?.tokens ?? 0) > 0)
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
