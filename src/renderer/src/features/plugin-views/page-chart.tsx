import {
  memo,
  useMemo,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { PluginChartBlock } from '@shared/plugin-page'
import { computeYAxisPadLeft, estimateAxisTextWidth } from '@shared/usage-trend-layout'
import { ChartTip, TipRow } from '@renderer/features/usage/chart'
import { rectIn, useSize } from '@renderer/features/usage/plot'
import { calendarDate, clockTime, fullTime, monthDay, percent } from '@renderer/lib/format'
import {
  barPath,
  geometryOf,
  linePath,
  namedPoints,
  nearestPoint,
  PAD_BOTTOM,
  PAD_TOP,
  runsOf,
  scaleOf,
  SERIES_COLORS,
  slicePath,
  slicesOf,
  stackOf,
  type Geometry,
} from './chart-model'
import { axisMoney, valueText } from './value-text'

const LABEL_GAP = 8
const DAY = 86_400_000

/** How the axis and the tooltip name the points of a chart. */
function pointNames(block: PluginChartBlock): { short: string[]; long: string[] } {
  const { times, labels = [] } = block
  if (!times) return { short: labels, long: labels }
  const span = times.length > 1 ? Math.abs(times.at(-1)! - times[0]!) : 0
  // Days given as days are named by the day alone.
  const days = times.length > 1 && span / (times.length - 1) >= DAY * 0.9
  return {
    short: times.map(span > DAY * 1.5 || days ? monthDay : clockTime),
    long: times.map(days ? calendarDate : fullTime),
  }
}

/** A value on the axis, where a large number is written shortly. */
function axisText(block: PluginChartBlock, value: number): string {
  if (block.format === undefined || block.format === 'number' || block.format === 'compact') {
    return valueText(value, { format: 'compact' })
  }
  if (block.format === 'currency') return axisMoney(value, block.unit ?? '')
  return valueText(value, block)
}

/** The point the pointer or the arrow keys are on, and where its tooltip stands. */
function usePoint(plot: RefObject<HTMLDivElement | null>, geo: Geometry) {
  const { count } = geo
  const [chosen, setChosen] = useState<number | null>(null)
  const [tip, setTip] = useState<DOMRect | null>(null)
  // The tooltip still names its point while it fades out.
  const [named, setNamed] = useState(0)
  const leave = () => {
    setChosen(null)
    setTip(null)
  }
  const point = (index: number) => {
    const svg = plot.current?.querySelector('svg')
    if (!svg || index < 0 || index >= count) return leave()
    setChosen(index)
    setNamed(index)
    setTip(rectIn(svg, geo.x(index), Math.max(PAD_TOP, geo.top(index) - 4)))
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const from = chosen ?? count
    const next =
      event.key === 'ArrowLeft'
        ? from - 1
        : event.key === 'ArrowRight'
          ? from + 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? count - 1
              : null
    if (next === null) return
    event.preventDefault()
    point(Math.min(count - 1, Math.max(0, next)))
  }
  return {
    chosen: chosen !== null && chosen < count ? chosen : null,
    named: Math.min(named, count - 1),
    tip,
    point,
    leave,
    onKeyDown,
  }
}

function Plot({ block }: { block: PluginChartBlock }) {
  const { t } = useTranslation('plugin-views')
  const { chart, series, size: drawnAs } = block
  const [plot, { width, height }] = useSize<HTMLDivElement>()
  const names = useMemo(() => pointNames(block), [block])
  const { geo, ticks } = useMemo(() => {
    const scale = scaleOf(block, drawnAs === 'small' ? 2 : drawnAs === 'large' ? 5 : 3)
    const ticks = scale.ticks.map((value) => axisText(block, value))
    const left = computeYAxisPadLeft(ticks)
    return { geo: geometryOf(block, scale, { width, height, left }), ticks }
  }, [block, drawnAs, width, height])
  const { chosen, named, tip, point, leave, onKeyDown } = usePoint(plot, geo)
  const { left, slot, count, scale, x, y } = geo
  const line = chart === 'line' || chart === 'area'

  const known = (value: number | null | undefined): string =>
    value === null || value === undefined ? t('chart.unknown') : valueText(value, block)
  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const at = event.clientX - event.currentTarget.getBoundingClientRect().left
    if (at < left - 6 || at > width) return leave()
    const nearest = nearestPoint(geo, at)
    if (nearest !== chosen) point(nearest)
  }
  const labelWidth = Math.min(96, Math.max(...names.short.map(estimateAxisTextWidth), 20)) + 14
  const said =
    chosen === null
      ? ''
      : `${names.long[chosen]}: ${series
          .map(({ name, values }) => `${name} ${known(values[chosen])}`)
          .join(', ')}`

  return (
    <div
      ref={plot}
      className="kpv-plot"
      data-size={drawnAs}
      role="group"
      aria-label={t('chart.plot', { title: block.title ?? series.map((s) => s.name).join(', ') })}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        if (event.target.matches(':focus-visible')) point(count - 1)
      }}
      onBlur={leave}
    >
      {width > 0 && height > 0 && (
        <svg
          aria-hidden
          width={width}
          height={height}
          onPointerMove={onPointerMove}
          onPointerLeave={leave}
        >
          {scale.ticks.map((value, i) => (
            <g key={value}>
              <line
                className={value === 0 ? 'kpv-plot__base' : 'kpv-plot__grid'}
                x1={left}
                x2={width}
                y1={y(value)}
                y2={y(value)}
              />
              <text x={left - LABEL_GAP} y={y(value) + 3.5} textAnchor="end">
                {ticks[i]}
              </text>
            </g>
          ))}
          {chosen !== null &&
            (line ? (
              <line
                className="kpv-plot__cross"
                x1={x(chosen)}
                x2={x(chosen)}
                y1={PAD_TOP - 4}
                y2={height - PAD_BOTTOM}
              />
            ) : (
              <rect
                className="kpv-plot__hover"
                x={left + slot * chosen}
                y={PAD_TOP - 4}
                width={slot}
                height={height - PAD_TOP - PAD_BOTTOM + 4}
              />
            ))}
          {line ? <Lines block={block} geo={geo} /> : <Bars block={block} geo={geo} />}
          {chosen !== null &&
            line &&
            series.map(({ values }, s) => {
              const value = values[chosen]
              return value === null || value === undefined ? null : (
                <circle
                  key={s}
                  className="kpv-plot__dot"
                  cx={x(chosen)}
                  cy={y(value)}
                  r={4}
                  fill={SERIES_COLORS[s]}
                />
              )
            })}
          {namedPoints(count, geo.room, labelWidth).map((i) => {
            const half = Math.min(labelWidth, estimateAxisTextWidth(names.short[i]!) + 6) / 2
            return (
              <text
                key={i}
                x={Math.min(width - half, Math.max(left + half - LABEL_GAP, x(i)))}
                y={height - 6}
                textAnchor="middle"
              >
                {short(names.short[i]!)}
              </text>
            )
          })}
        </svg>
      )}
      <ChartTip at={tip}>
        <span className="k-u-tip__title">{names.long[named]}</span>
        {series.map(({ name, values }, s) => (
          <TipRow key={s} color={SERIES_COLORS[s]} label={name} value={known(values[named])} />
        ))}
        {chart === 'stacked-bar' && series.length > 1 && (
          <TipRow label={t('chart.total')} value={valueText(stackOf(block, named), block)} strong />
        )}
      </ChartTip>
      <span role="status" className="sr-only">
        {said}
      </span>
    </div>
  )
}

/** A name on the axis, cut where the next one would begin. */
function short(name: string): string {
  return name.length > 14 ? `${name.slice(0, 13).trimEnd()}…` : name
}

interface DrawnProps {
  block: PluginChartBlock
  geo: Geometry
}

const Lines = memo(function Lines({ block, geo: { x, y, zero } }: DrawnProps) {
  return (
    <>
      {block.series.map(({ values }, s) => {
        const color = SERIES_COLORS[s]
        return runsOf(values, x, y).map((run, i) => (
          <g key={`${s}-${i}`}>
            {block.chart === 'area' && run.length > 1 && (
              <path
                className="kpv-plot__area"
                d={`${linePath(run)}V${zero}H${run[0]!.x}Z`}
                fill={color}
              />
            )}
            {run.length > 1 ? (
              <path className="kpv-plot__line" d={linePath(run)} stroke={color} />
            ) : (
              <circle cx={run[0]!.x} cy={run[0]!.y} r={3} fill={color} />
            )}
          </g>
        ))
      })}
    </>
  )
})

const Bars = memo(function Bars({ block, geo }: DrawnProps) {
  const { count, left, slot, y, zero } = geo
  const { series } = block
  const stacked = block.chart === 'stacked-bar'
  const beside = stacked ? 1 : series.length
  const gap = slot > 12 * beside ? 2 : 0
  const group = Math.min(slot * 0.72, 28 * beside + gap * (beside - 1))
  const w = Math.max(0.75, (group - gap * (beside - 1)) / beside)
  return (
    <>
      {Array.from({ length: count }, (_, i) => {
        const start = left + slot * i + (slot - group) / 2
        if (!stacked) {
          return series.map(({ values }, s) => {
            const value = values[i] ?? null
            if (value === null || value === 0) return null
            return (
              <path
                key={`${i}-${s}`}
                d={barPath(start + (w + gap) * s, w, zero, y(value), 3)}
                fill={SERIES_COLORS[s]}
              />
            )
          })
        }
        const parts = series
          .map(({ values }, s) => ({ s, value: values[i] ?? 0 }))
          .filter((part) => part.value > 0)
        let sum = 0
        return parts.map((part, k) => {
          const from = y(sum) - (k > 0 ? 1.5 : 0)
          sum += part.value
          const to = Math.min(y(sum), from - 0.5)
          return (
            <path
              key={`${i}-${part.s}`}
              d={barPath(start, w, from, to, k === parts.length - 1 ? 3 : 0)}
              fill={SERIES_COLORS[part.s]}
            />
          )
        })
      })}
    </>
  )
})

/** A ring with its total in the middle and every slice's name, value and share beside it. */
function Donut({ block }: { block: PluginChartBlock }) {
  const { t } = useTranslation('plugin-views')
  const slices = useMemo(() => slicesOf(block, t('chart.other')), [block, t])
  const [pointed, setPointed] = useState<number | null>(null)
  const total = slices.reduce((sum, slice) => sum + slice.value, 0)
  if (slices.length === 0) return <p className="kpv-plot__none">{t('chart.none')}</p>
  const active = pointed === null ? null : slices[pointed]
  const figure = active ? percent(active.share) : axisText(block, total)
  return (
    <div className="kpv-donut" data-size={block.size} onPointerLeave={() => setPointed(null)}>
      <div className="kpv-donut__ring">
        <svg viewBox="-50 -50 100 100" aria-hidden>
          {slices.map((slice, i) => (
            <path
              key={i}
              d={slicePath(slice.from, slice.from + slice.share, 49, 34)}
              fill={slice.color}
              data-quiet={(pointed !== null && pointed !== i) || undefined}
              onPointerEnter={() => setPointed(i)}
            />
          ))}
        </svg>
        <span className="kpv-donut__total">
          <b className="kpv-num" data-long={figure.length > 8 || undefined}>
            {figure}
          </b>
          <small>{active ? active.name : (block.series[0]?.name ?? '')}</small>
        </span>
      </div>
      <ul className="kpv-donut__key" data-selectable="">
        {slices.map((slice, i) => (
          <li
            key={i}
            data-quiet={(pointed !== null && pointed !== i) || undefined}
            onPointerEnter={() => setPointed(i)}
          >
            <i style={{ background: slice.color }} />
            <span title={slice.name}>{slice.name}</span>
            <b className="kpv-num">{valueText(slice.value, block)}</b>
            <small className="kpv-num">{percent(slice.share)}</small>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Card({ block, children }: { block: PluginChartBlock; children: ReactNode }) {
  const { series, title, description } = block
  const key = block.chart !== 'donut' && series.length > 1
  return (
    <section className="kpv-panel kpv-chart" aria-label={title}>
      {(title || description || key) && (
        <header className="kpv-panel__head">
          {title && <h3 data-selectable="">{title}</h3>}
          {description && <p data-selectable="">{description}</p>}
          {key && (
            <ul className="kpv-key" data-selectable="">
              {series.map(({ name }, s) => (
                <li key={s}>
                  <i style={{ background: SERIES_COLORS[s] }} />
                  {name}
                </li>
              ))}
            </ul>
          )}
        </header>
      )}
      {children}
    </section>
  )
}

export const PageChart = memo(function PageChart({ block }: { block: PluginChartBlock }) {
  const { t } = useTranslation('plugin-views')
  const points = (block.times ?? block.labels ?? []).length
  const nothing = block.series.every(({ values }) => values.every((value) => value === null))
  return (
    <Card block={block}>
      {block.chart === 'donut' ? (
        <Donut block={block} />
      ) : points === 0 || nothing ? (
        <p className="kpv-plot__none">{t('chart.none')}</p>
      ) : (
        <Plot block={block} />
      )}
    </Card>
  )
})
