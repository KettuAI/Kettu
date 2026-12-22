import { useLayoutEffect, useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { sortAgentIds, type AgentId } from '@shared/thread'
import {
  Y_AXIS_LABEL_GAP,
  computeYAxisPadLeft,
  estimateAxisTextWidth,
  placeNowLabel,
  placePeakLabel,
  placeTrendLabels,
} from '@shared/usage-trend-layout'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { known, plain } from '@renderer/features/theme-components/data'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { Themed } from '@renderer/features/theme-components/themed'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { useClock } from '@renderer/lib/use-now'
import { tokens, usd, usdAxis } from '@renderer/lib/format'
import { useHostScope } from '@renderer/stores/host-scope'
import { ChartTip, TipRow } from './chart'
import {
  activeAverage,
  legendHidden,
  seriesOf,
  shownSeries,
  type MetricKind,
  type TrendBar,
  type TrendUnit,
} from './model'
import { niceStep, rectIn, topRounded, useSize } from './plot'
import { useAgentColor, usageAgentName } from './series'
import { useMetricText, usePeriodText } from './text'

/** What the chart counts and by what unit. */
const TITLE = {
  tokens: {
    hour: 'trend.hourly',
    day: 'trend.daily',
    week: 'trend.weekly',
    month: 'trend.monthly',
  },
  requests: {
    hour: 'trend.requestsHourly',
    day: 'trend.requestsDaily',
    week: 'trend.requestsWeekly',
    month: 'trend.requestsMonthly',
  },
  turns: {
    hour: 'trend.turnsHourly',
    day: 'trend.turnsDaily',
    week: 'trend.turnsWeekly',
    month: 'trend.turnsMonthly',
  },
  cost: {
    hour: 'trend.costHourly',
    day: 'trend.costDaily',
    week: 'trend.costWeekly',
    month: 'trend.costMonthly',
  },
} as const satisfies Record<MetricKind, Record<TrendUnit, string>>

const PAD_TOP = 22
const PAD_BOTTOM = 20
/** The baseline of the now line's label. */
const NOW_LABEL_Y = PAD_TOP + 2
/** The height of a line of the plot's text until it is measured. */
const TEXT_HEIGHT = 14
/** Up to this many hours, as in a short plan window, the axis names each when there is room. */
const FEW_HOURS = 12
/** The least room between two of the axis's dates. */
const LABEL_GAP = 52
/** How far apart the segments of a stacked bar sit. */
const SEGMENT_GAP = 1.5

interface TrendProps {
  unit: TrendUnit
  bars: TrendBar[]
  /** The end of the period under way when some are still to come; null for a range of days. */
  begun: number | null
  zoned: boolean
  kind: MetricKind
  /** For a trend by hour, each local hour's daily average over the last 30 days. */
  hourAverage: readonly number[] | null
  tokensUsed: boolean
  today: number
  /** The locale's first day of the week, whose days the axis names. */
  firstDay: number
  legend?: { drawn: string; hidden: readonly AgentId[] }
  onLegendChange?: (next: { drawn: string; hidden: readonly AgentId[] }) => void
  className?: string
}

/**
 * The range over time, stacked by agent: by hour for one day, else by day, week or month. Over it
 * an average: for today each hour's daily average over the last 30 days, else a dashed line at the
 * average of the periods with any. Days are shaded on weekends; today's hours still to come are
 * empty after a line at now. The legend's agents show their totals and hide or show their part.
 */
function TrendDrawing({
  unit,
  bars,
  begun,
  zoned,
  kind,
  hourAverage,
  tokensUsed,
  today,
  firstDay,
  legend: controlledLegend,
  onLegendChange,
  className,
}: TrendProps) {
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const color = useAgentColor()
  const text = useMetricText(kind)
  const format = kind === 'cost' ? usd : (value: number) => tokens(value, tokenUnit)
  const axisFormat = kind === 'cost' ? usdAxis : (value: number) => tokens(value, tokenUnit)
  const labels = usePeriodText(unit, bars, zoned)
  const { useSettingsStore } = useHostScope()
  const agentOrder = useSettingsStore((s) => s.settings.agentOrder)
  const [plot, size] = useSize<HTMLDivElement>()
  const series = useMemo(
    () =>
      seriesOf(
        bars,
        sortAgentIds(
          new Set(bars.flatMap((bar) => Object.keys(bar.byAgent))) as Set<AgentId>,
          agentOrder,
        ),
      ),
    [bars, agentOrder],
  )
  // What the legend hides, until the agents drawn change.
  const drawn = series.join(' ')
  const [innerLegend, setInnerLegend] = useState<{ drawn: string; hidden: readonly AgentId[] }>({
    drawn,
    hidden: [],
  })
  const legend = controlledLegend ?? innerLegend
  const setLegend = onLegendChange ?? setInnerLegend
  const hidden = legend.drawn === drawn ? legend.hidden : []
  const shown = shownSeries(series, hidden)
  const [chosen, setChosen] = useState<number | null>(null)
  const [tip, setTip] = useState<DOMRect | null>(null)
  // Where now falls, to the five minutes, for today's line.
  const now = useClock((at) => Math.floor(at / 300_000) * 300_000)

  const later = (bar: TrendBar) => begun !== null && bar.from >= begun
  const past = bars.filter((bar) => !later(bar))
  const totals = useMemo(() => {
    const sums: Partial<Record<AgentId, number>> = {}
    for (const bar of bars) {
      for (const [id, value] of Object.entries(bar.byAgent) as [AgentId, number][]) {
        sums[id] = (sums[id] ?? 0) + value
      }
    }
    return sums
  }, [bars])
  const average = hourAverage ? null : activeAverage(past.map((bar) => bar.total))
  const hourOf = (bar: TrendBar) => new Date(bar.from).getHours()
  const averageAt = (bar: TrendBar) => (hourAverage ? (hourAverage[hourOf(bar)] ?? 0) : average)
  const busiest = past.reduce<TrendBar | null>(
    (best, bar) => (bar.total > 0 && (!best || bar.total > best.total) ? bar : best),
    null,
  )
  const active = past.filter((bar) => bar.total > 0).length
  const perPeriod = activeAverage(past.map((bar) => bar.total))
  const above = hourAverage
    ? past.filter((bar) => bar.total > 0 && bar.total > (averageAt(bar) ?? 0)).length
    : null
  const empty = !past.some((bar) => bar.total > 0)

  // The scale holds every agent's part and the averages, so hiding one moves nothing else.
  const width = size.width
  const height = size.height
  const plotH = Math.max(0, height - PAD_TOP - PAD_BOTTOM)
  const top = Math.max(...bars.map((bar) => bar.total), ...(hourAverage ?? []), average ?? 0, 0)
  const step = niceStep(top / 2)
  const yMax = top > 0 ? Math.ceil(top / step) * step : 1
  const y = (value: number) => PAD_TOP + plotH - (value / yMax) * plotH
  const n = bars.length
  const stackTop = (bar: TrendBar) => shown.reduce((sum, id) => sum + (bar.byAgent[id] ?? 0), 0)

  const ticks: number[] = []
  for (let value = 0; value <= yMax + step / 1000; value += step) ticks.push(value)
  const tickLabels = ticks.map((value) => (value === 0 ? '0' : axisFormat(value)))
  const nowIndex = begun === null ? -1 : bars.findIndex((bar) => bar.from <= now && now < bar.to)
  const peak = busiest && !later(busiest) ? bars.indexOf(busiest) : -1
  const peakText = peak >= 0 ? format(stackTop(bars[peak]!)) : ''
  const nowText = nowIndex >= 0 ? t('trend.now') : ''
  const measureKey = `${tickLabels.join('\0')}\n${peakText}\n${nowText}`
  const [measured, setMeasured] = useState<{
    key: string
    tickMax: number
    peak: number
    now: number
    textHeight: number
  }>({ key: '', tickMax: 0, peak: 0, now: 0, textHeight: 0 })

  useLayoutEffect(() => {
    const svg = plot.current?.querySelector('svg')
    if (!svg) return
    const textWidth = (el: SVGTextElement | null) => {
      if (!el || typeof el.getComputedTextLength !== 'function') return 0
      const len = el.getComputedTextLength()
      return Number.isFinite(len) ? Math.ceil(len) : 0
    }
    let tickMax = 0
    for (const el of svg.querySelectorAll<SVGTextElement>('.k-u-plot__label[data-axis="y"]')) {
      const w = textWidth(el)
      if (w > tickMax) tickMax = w
    }
    const peakEl = svg.querySelector<SVGTextElement>('.k-u-plot__peak')
    const peakWidth = textWidth(peakEl)
    const textHeight =
      peakEl && typeof peakEl.getBBox === 'function' ? Math.ceil(peakEl.getBBox().height) : 0
    const nowWidth = textWidth(svg.querySelector<SVGTextElement>('.k-u-plot__now text'))
    setMeasured((prev) =>
      prev.key === measureKey &&
      prev.tickMax === tickMax &&
      prev.peak === peakWidth &&
      prev.now === nowWidth &&
      prev.textHeight === textHeight
        ? prev
        : { key: measureKey, tickMax, peak: peakWidth, now: nowWidth, textHeight },
    )
  }, [plot, measureKey, width, height])

  const activeMeasured = measured.key === measureKey ? measured : null
  const padLeft = computeYAxisPadLeft(tickLabels, {
    measuredMaxWidth: activeMeasured?.tickMax ?? 0,
  })
  const plotW = Math.max(0, width - padLeft)
  const slot = n > 0 ? plotW / n : 0
  const barW = Math.max(1, Math.min(22, slot * (unit === 'hour' ? 0.64 : 0.7)))
  const xOf = (i: number) => padLeft + slot * i

  const point = (index: number, target: SVGSVGElement | null) => {
    setChosen(index)
    if (!target || index < 0) return setTip(null)
    const bar = bars[index]!
    const value = later(bar) ? 0 : stackTop(bar)
    setTip(rectIn(target, xOf(index) + slot / 2, y(value) - 2, 0, 0))
  }
  const svgOf = () => plot.current?.querySelector('svg') ?? null
  const onPointer = (event: PointerEvent<SVGSVGElement>) => {
    if (slot <= 0) return
    const box = event.currentTarget.getBoundingClientRect()
    const index = Math.floor((event.clientX - box.left - padLeft) / slot)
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

  const axis = axisLabels(unit, bars, labels.short, slot, today, firstDay)
  const nowX =
    nowIndex < 0
      ? null
      : xOf(nowIndex) +
        slot * ((now - bars[nowIndex]!.from) / (bars[nowIndex]!.to - bars[nowIndex]!.from))
  const nowWidth = activeMeasured?.now || estimateAxisTextWidth(nowText)
  const peakWidth = activeMeasured?.peak || estimateAxisTextWidth(peakText)
  const peakX = xOf(peak) + slot / 2
  const peakY = peak >= 0 ? y(stackTop(bars[peak]!)) - 7 : 0
  const plotRange = { minX: padLeft, maxX: width }
  const placed =
    nowX !== null && peak >= 0
      ? placeTrendLabels({
          peak: { centerX: peakX, labelWidth: peakWidth, y: peakY },
          now: { x: nowX, labelWidth: nowWidth, y: NOW_LABEL_Y },
          textHeight: activeMeasured?.textHeight || TEXT_HEIGHT,
          ...plotRange,
        })
      : null
  const nowPos =
    nowX === null
      ? null
      : (placed?.now ?? placeNowLabel({ nowX, labelWidth: nowWidth, ...plotRange }))
  // Hidden rather than left out, since its width is measured from the page.
  const nowHidden = placed !== null && placed.now === null
  const peakPos =
    peak < 0
      ? null
      : (placed?.peak ?? placePeakLabel({ centerX: peakX, labelWidth: peakWidth, ...plotRange }))
  const title = t(TITLE[kind][unit])
  const chosenBar = chosen === null ? null : bars[chosen]

  return (
    <section
      data-kettu-slot="usage-chart"
      className={`k-u-card k-u-trend ${className ?? ''}`}
      aria-label={title}
    >
      <header className="k-u-card__head">
        <h3>{title}</h3>
        <span role="group" aria-label={t('trend.legend')} className="k-u-legend">
          {series.map((id) => {
            const on = shown.includes(id)
            const last = on && shown.length === 1
            const item = (
              <>
                <i style={{ background: color(id) }} />
                {usageAgentName(id, series)}
                <b className="k-num">{format(totals[id] ?? 0)}</b>
              </>
            )
            return series.length > 1 ? (
              <button
                key={id}
                type="button"
                aria-pressed={on}
                title={last ? t('trend.keepOne') : undefined}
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
          {!empty && (
            <span className="k-u-legend__avg" data-step={hourAverage ? '' : undefined}>
              <i />
              {t(`trend.average.${unit}`)}
            </span>
          )}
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
            {kind === 'cost' && tokensUsed ? t('noCost') : t('noUsage')}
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
              {ticks.map((value, idx) => (
                <g key={value}>
                  <line
                    className={value === 0 ? 'k-u-plot__base' : 'k-u-plot__grid'}
                    x1={padLeft}
                    x2={width}
                    y1={y(value)}
                    y2={y(value)}
                  />
                  <text
                    className="k-u-plot__label"
                    data-axis="y"
                    x={padLeft - Y_AXIS_LABEL_GAP}
                    y={y(value) + 3.5}
                    textAnchor="end"
                  >
                    {tickLabels[idx]}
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
                  .map((id) => ({ id, value: bar.byAgent[id] ?? 0 }))
                  .filter((part) => part.value > 0)
                let sum = 0
                return parts.map((part, k) => {
                  const y0 = y(sum)
                  sum += part.value
                  const y1 = y(sum)
                  const h = Math.max(y0 - y1 - (k > 0 ? SEGMENT_GAP : 0), 0.8)
                  return k === parts.length - 1 ? (
                    <path
                      key={`${i}-${part.id}`}
                      d={topRounded(x, y1, barW, h, Math.min(3, barW / 2))}
                      fill={color(part.id)}
                    />
                  ) : (
                    <rect
                      key={`${i}-${part.id}`}
                      x={x}
                      y={y1}
                      width={barW}
                      height={h}
                      fill={color(part.id)}
                    />
                  )
                })
              })}
              {hourAverage ? (
                <path
                  className="k-u-plot__avg"
                  d={bars
                    .map((bar, i) => {
                      const level = y(averageAt(bar) ?? 0)
                      return `M${xOf(i) + 2},${level}H${xOf(i + 1) - 2}`
                    })
                    .join('')}
                />
              ) : (
                average !== null && (
                  <line
                    className="k-u-plot__avg"
                    data-dashed=""
                    x1={padLeft}
                    x2={width}
                    y1={y(average)}
                    y2={y(average)}
                  />
                )
              )}
              {nowX !== null && nowPos && (
                <g className="k-u-plot__now">
                  <line x1={nowX} x2={nowX} y1={PAD_TOP - 4} y2={y(0)} />
                  <text
                    x={nowPos.x}
                    y={NOW_LABEL_Y}
                    textAnchor={nowPos.textAnchor}
                    visibility={nowHidden ? 'hidden' : undefined}
                  >
                    {nowText}
                  </text>
                </g>
              )}
              {peak >= 0 && peakPos && (
                <text
                  className="k-u-plot__peak"
                  x={peakPos.x}
                  y={peakY}
                  textAnchor={peakPos.textAnchor}
                >
                  {peakText}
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
                    .filter((id) => (chosenBar.byAgent[id] ?? 0) > 0)
                    .map((id) => (
                      <TipRow
                        key={id}
                        color={color(id)}
                        label={usageAgentName(id, series)}
                        value={format(chosenBar.byAgent[id]!)}
                      />
                    ))}
                  {stackTop(chosenBar) > 0 ? (
                    shown.filter((id) => (chosenBar.byAgent[id] ?? 0) > 0).length > 1 && (
                      <TipRow label={t('trend.total')} value={format(stackTop(chosenBar))} strong />
                    )
                  ) : (
                    <TipRow label={t('figures.none')} value="" />
                  )}
                  {hourAverage && (
                    <TipRow
                      label={t('trend.average.hour')}
                      value={format(averageAt(chosenBar) ?? 0)}
                    />
                  )}
                </>
              )}
            </>
          )}
        </ChartTip>
        <span role="status" className="sr-only">
          {chosenBar ? text.sentence(labels.long[chosen!]!, chosenBar.total) : ''}
        </span>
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
                  value: format(busiest.total),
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
          {perPeriod !== null && (
            <span>
              <Trans
                t={t}
                i18nKey={`trend.per.${unit}`}
                values={{ value: format(perPeriod) }}
                components={{ b: <b /> }}
              />
            </span>
          )}
          {above !== null && (
            <span>
              <Trans
                t={t}
                i18nKey="trend.above"
                values={{ count: above }}
                components={{ b: <b /> }}
              />
            </span>
          )}
          {unit === 'day' && (
            <span className="k-u-foot__end">
              <i className="k-u-swatch" data-weekend="" />
              {t('trend.weekends')}
            </span>
          )}
        </footer>
      )}
    </section>
  )
}

/** The chart over time: Kettu's own, or as a theme draws it from the numbers. */
export function TrendCard(props: TrendProps) {
  const themed = useThemeComponent('usage.chart')
  return themed ? <ThemedTrend of={themed} {...props} /> : <TrendDrawing {...props} />
}

/** How wide a period counts for the axis's dates while a theme lays the chart out. */
const THEMED_WIDTH = 640

function ThemedTrend({ of, ...props }: TrendProps & { of: ActiveComponent<'usage.chart'> }) {
  const { unit, bars, begun, kind, legend: controlledLegend, onLegendChange } = props
  const { t } = useTranslation('usage')
  const tokenUnit = useTokenUnit()
  const color = useAgentColor()
  const labels = usePeriodText(unit, bars, props.zoned)
  const { useSettingsStore } = useHostScope()
  const agentOrder = useSettingsStore((s) => s.settings.agentOrder)
  const now = useClock((at) => Math.floor(at / 300_000) * 300_000)
  const format = kind === 'cost' ? usd : (value: number) => tokens(value, tokenUnit)
  const found = new Set(bars.flatMap((bar) => Object.keys(bar.byAgent))) as Set<AgentId>
  const series = seriesOf(bars, sortAgentIds(found, agentOrder))
  const drawn = series.join(' ')
  const [innerLegend, setInnerLegend] = useState<{ drawn: string; hidden: readonly AgentId[] }>({
    drawn,
    hidden: [],
  })
  const legend = controlledLegend ?? innerLegend
  const setLegend = onLegendChange ?? setInnerLegend
  const hidden = legend.drawn === drawn ? legend.hidden : []
  const shown = shownSeries(series, hidden)

  const later = (bar: TrendBar) => begun !== null && bar.from >= begun
  const past = bars.filter((bar) => !later(bar))
  const sum = (bar: TrendBar) => shown.reduce((all, id) => all + (bar.byAgent[id] ?? 0), 0)
  const sums = bars.map(sum)
  const { hourAverage } = props
  const usual = (bar: TrendBar) => hourAverage?.[new Date(bar.from).getHours()] ?? 0
  const active = past.filter((bar) => bar.total > 0)
  const perPeriod = activeAverage(past.map((bar) => bar.total))
  const average = hourAverage ? null : perPeriod
  const top = Math.max(...bars.map((bar) => bar.total), 0)
  const share = (value: number) => (top > 0 ? value / top : 0)
  const highest = Math.max(...sums, 0)
  // The scale Kettu's own chart has: it holds the averages too, and ends on a round number.
  const most = Math.max(top, ...(hourAverage ?? []), average ?? 0)
  const step = niceStep(most / 2)
  const ceiling = most > 0 ? Math.ceil(most / step) * step : 1
  const axisFormat = kind === 'cost' ? usdAxis : (value: number) => tokens(value, tokenUnit)
  const ticks: number[] = []
  for (let value = 0; value <= ceiling + step / 1000; value += step) ticks.push(value)
  const current = begun === null ? -1 : bars.findIndex((bar) => bar.from <= now && now < bar.to)
  const under = bars[current]
  const nowAt = under && (current + (now - under.from) / (under.to - under.from)) / bars.length
  const busiest = active.reduce<TrendBar | null>(
    (best, bar) => (!best || bar.total > best.total ? bar : best),
    null,
  )
  const empty = !past.some((bar) => bar.total > 0)
  const axis = new Map(
    axisLabels(
      unit,
      bars,
      labels.short,
      THEMED_WIDTH / Math.max(1, bars.length),
      props.today,
      props.firstDay,
    ).map(({ index, text, end }) => [index, end ? t('trend.today') : text]),
  )
  const agent = (id: AgentId) => ({ id, name: usageAgentName(id, series), color: color(id) })
  const toggle = (id: AgentId) =>
    setLegend({
      drawn,
      hidden: legendHidden(
        series,
        shown.includes(id) ? shown.filter((other) => other !== id) : [...shown, id],
        hidden,
      ),
    })
  const title = t(TITLE[kind][unit])
  const facts = [
    busiest &&
      t('trend.busiest', {
        when: (unit === 'hour' ? labels.short : labels.long)[bars.indexOf(busiest)],
        value: format(busiest.total),
      }),
    t(`trend.active.${unit}`, { active: active.length, count: past.length }),
    perPeriod !== null && t(`trend.per.${unit}`, { value: format(perPeriod) }),
    hourAverage &&
      t('trend.above', { count: active.filter((bar) => bar.total > usual(bar)).length }),
  ]

  return (
    <Themed
      of={of}
      data={{
        title,
        unit,
        metric: kind,
        empty,
        ...known({
          note: empty ? t(kind === 'cost' && props.tokensUsed ? 'noCost' : 'noUsage') : null,
          average,
          averageText: average === null ? null : format(average),
          averageLabel: empty ? null : t(`trend.average.${unit}`),
          nowAt,
          nowText: nowAt === undefined ? null : t('trend.now'),
          weekends: unit === 'day' ? t('trend.weekends') : null,
        }),
        top,
        topText: format(top),
        ceiling,
        scale: ticks.map((value) => ({
          text: value === 0 ? '0' : axisFormat(value),
          at: value / ceiling,
        })),
        facts: empty ? [] : facts.flatMap((fact) => (fact ? [plain(fact)] : [])),
        totals: bars.flatMap((bar, i) => (later(bar) ? [] : [sums[i]!])),
        bars: bars.map((bar, i) => ({
          label: labels.long[i]!,
          short: labels.short[i]!,
          ...known({ axis: axis.get(i) }),
          total: sums[i]!,
          value: format(sums[i]!),
          share: share(sums[i]!),
          later: later(bar),
          now: i === current,
          ...known({ usual: hourAverage && usual(bar) }),
          peak: highest > 0 && sums[i] === highest,
          weekend: unit === 'day' && [0, 6].includes(new Date(bar.from).getDay()),
          agents: shown.flatMap((id) => {
            const value = bar.byAgent[id] ?? 0
            return value > 0 ? [{ ...agent(id), value: format(value), share: share(value) }] : []
          }),
        })),
        agents: series.map((id) => ({
          ...agent(id),
          value: format(bars.reduce((all, bar) => all + (bar.byAgent[id] ?? 0), 0)),
          hidden: !shown.includes(id),
        })),
      }}
      actionOf={(id) => {
        const one = series.find((other) => other === id)
        return one && series.length > 1 ? () => toggle(one) : null
      }}
      root={{
        render: (
          <section data-kettu-slot="usage-chart" className={props.className} aria-label={title} />
        ),
      }}
      fallback={<TrendDrawing {...props} />}
    />
  )
}

/**
 * The axis's dates: every third hour of a day, or each of a few; for days, each week's first and today, or every
 * day when there is room; for weeks the first of each month; for months each. Any that would
 * crowd the one before is left out.
 */
function axisLabels(
  unit: TrendUnit,
  bars: readonly TrendBar[],
  short: readonly string[],
  slot: number,
  today: number,
  firstDay: number,
): { index: number; text: string; end: boolean }[] {
  const n = bars.length
  const day = (i: number) => new Date(bars[i]!.from)
  const candidates: number[] = []
  for (let i = 0; i < n; i++) {
    const at = day(i)
    if (unit === 'hour') {
      const every = n <= FEW_HOURS && slot >= LABEL_GAP ? 1 : slot * 3 >= LABEL_GAP ? 3 : 6
      if (at.getHours() % every === 0 && (every === 1 || at.getMinutes() === 0)) candidates.push(i)
    } else if (unit === 'day') {
      if (slot >= LABEL_GAP || at.getDay() === firstDay || i === 0) candidates.push(i)
    } else if (unit === 'week') {
      if (i === 0 || at.getMonth() !== day(i - 1).getMonth()) candidates.push(i)
    } else {
      candidates.push(i)
    }
  }
  // The last day of a range of days is named today, at the axis's end, when it is.
  const last = unit === 'day' && n > 1 && bars[n - 1]!.from === today ? n - 1 : -1
  const out: { index: number; text: string; end: boolean }[] = []
  let at = -Infinity
  const endAt = last >= 0 ? last * slot + slot : Infinity
  for (const index of candidates) {
    const x = index * slot + slot / 2
    if (x - at < LABEL_GAP || endAt - x < LABEL_GAP) continue
    if (index === last) continue
    out.push({ index, text: short[index]!, end: false })
    at = x
  }
  if (last >= 0) out.push({ index: last, text: short[last]!, end: true })
  return out
}
