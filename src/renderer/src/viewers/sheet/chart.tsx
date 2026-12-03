// A sheet's chart drawn over its grid: upright or flat bars, lines, areas or a pie, from the values
// its cells hold now, in the theme's series colors.

import type { ChartData, ChartType } from '@shared/artifact-sheet'
import { niceStep, topRounded } from '@renderer/features/usage/plot'
import './chart.css'

const SERIES = 6
const PAD = 12
const TITLE_HEIGHT = 22
const LEGEND_HEIGHT = 20
const AXIS_FONT = 10
const TICKS = 4

const color = (i: number) => `var(--series-${(i % SERIES) + 1})`

const NUMBERS = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })

function ticksFor(values: number[]): { min: number; max: number; step: number } {
  const lo = Math.min(0, ...values)
  const hi = Math.max(0, ...values)
  const step = niceStep((hi - lo || 1) / TICKS)
  return { min: Math.floor(lo / step) * step, max: Math.ceil(hi / step) * step || step, step }
}

function Legend({ names, y, width }: { names: string[]; y: number; width: number }) {
  // Names follow one another, each cut to an even share of the row so all of them fit.
  const share = (width - PAD * 2) / Math.max(1, names.length)
  const chars = Math.max(3, Math.floor((share - 26) / 6))
  const shown = names.map((name) => (name.length > chars ? `${name.slice(0, chars - 1)}…` : name))
  const starts = shown.map(
    (_, i) => PAD + shown.slice(0, i).reduce((x, name) => x + 26 + name.length * 6, 0),
  )
  return (
    <g className="sheet-chart__legend">
      {names.map((name, i) => (
        <g key={i} transform={`translate(${starts[i]}, ${y})`}>
          <rect y={-4} width={8} height={8} rx={2} fill={color(i)} />
          <text x={12} y={0} dominantBaseline="middle">
            {shown[i]}
            <title>{name}</title>
          </text>
        </g>
      ))}
    </g>
  )
}

function Pie({
  data,
  x,
  y,
  w,
  h,
}: {
  data: ChartData
  x: number
  y: number
  w: number
  h: number
}) {
  const series = data.series[0]
  const values = (series?.values ?? []).map((v) => (v !== null && v > 0 ? v : 0))
  const total = values.reduce((a, b) => a + b, 0)
  const r = Math.max(0, Math.min(w, h) / 2 - 2)
  const cx = x + w / 2
  const cy = y + h / 2
  if (total === 0 || r === 0) return null
  // Each slice's start, from the top going clockwise.
  const starts = values.map(
    (_, i) => -Math.PI / 2 + (values.slice(0, i).reduce((a, b) => a + b, 0) / total) * Math.PI * 2,
  )
  return (
    <g>
      {values.map((value, i) => {
        if (value === 0) return null
        const sweep = (value / total) * Math.PI * 2
        const start = starts[i]!
        const angle = start + sweep
        const label = `${data.categories[i] ?? ''}: ${value}`
        if (sweep >= Math.PI * 2 - 1e-9) {
          return (
            <circle key={i} cx={cx} cy={cy} r={r} fill={color(i)}>
              <title>{label}</title>
            </circle>
          )
        }
        const x1 = cx + r * Math.cos(start)
        const y1 = cy + r * Math.sin(start)
        const x2 = cx + r * Math.cos(angle)
        const y2 = cy + r * Math.sin(angle)
        return (
          <path
            key={i}
            d={`M${cx},${cy}L${x1},${y1}A${r},${r} 0 ${sweep > Math.PI ? 1 : 0} 1 ${x2},${y2}Z`}
            fill={color(i)}
            className="sheet-chart__slice"
          >
            <title>{label}</title>
          </path>
        )
      })}
    </g>
  )
}

function Plot({
  type,
  data,
  x,
  y,
  w,
  h,
}: {
  type: Exclude<ChartType, 'pie'>
  data: ChartData
  x: number
  y: number
  w: number
  h: number
}) {
  const all = data.series.flatMap((s) => s.values.filter((v): v is number => v !== null))
  const { min, max, step } = ticksFor(all)
  const count = Math.max(1, data.categories.length, ...data.series.map((s) => s.values.length))
  const ticks: number[] = []
  for (let v = min; v <= max + step / 2; v += step) ticks.push(Math.round(v / step) * step)
  const flat = type === 'bar'
  const labelWidth = flat
    ? Math.min(w * 0.35, 6 * Math.max(3, ...data.categories.map((c) => Math.min(c.length, 16))) + 6)
    : 6 * Math.max(...ticks.map((t) => NUMBERS.format(t).length)) + 8
  const left = x + labelWidth
  const bottom = y + h - (flat ? AXIS_FONT + 6 : AXIS_FONT + 8)
  const top = y
  const right = x + w
  const span = max - min || 1
  // Where a value lies along the value axis, and where a category's band starts.
  const along = (v: number) =>
    flat ? left + ((v - min) / span) * (right - left) : bottom - ((v - min) / span) * (bottom - top)
  const band = ((flat ? bottom - top : right - left) as number) / count
  const bandStart = (i: number) => (flat ? top : left) + band * i
  const zero = along(0)
  const showEvery = Math.max(1, Math.ceil((flat ? 14 : 48) / Math.max(1, band)))
  const cut = (text: string, chars: number) =>
    text.length > chars ? `${text.slice(0, Math.max(1, chars - 1))}…` : text
  const marks = (
    <g className="sheet-chart__axis">
      {ticks.map((t) => {
        const at = along(t)
        return flat ? (
          <g key={t}>
            <line x1={at} x2={at} y1={top} y2={bottom} className="sheet-chart__grid" />
            <text x={at} y={bottom + 4} textAnchor="middle" dominantBaseline="hanging">
              {NUMBERS.format(t)}
            </text>
          </g>
        ) : (
          <g key={t}>
            <line x1={left} x2={right} y1={at} y2={at} className="sheet-chart__grid" />
            <text x={left - 6} y={at} textAnchor="end" dominantBaseline="middle">
              {NUMBERS.format(t)}
            </text>
          </g>
        )
      })}
      {data.categories.map((category, i) =>
        i % showEvery !== 0 ? null : flat ? (
          <text
            key={i}
            x={left - 6}
            y={bandStart(i) + band / 2}
            textAnchor="end"
            dominantBaseline="middle"
          >
            {cut(category, Math.floor((labelWidth - 6) / 6))}
            <title>{category}</title>
          </text>
        ) : (
          <text
            key={i}
            x={bandStart(i) + band / 2}
            y={bottom + 6}
            textAnchor="middle"
            dominantBaseline="hanging"
          >
            {cut(category, Math.max(3, Math.floor((band * showEvery) / 6)))}
            <title>{category}</title>
          </text>
        ),
      )}
    </g>
  )
  if (type === 'column' || type === 'bar') {
    const groups = Math.max(1, data.series.length)
    const inner = band * 0.72
    const size = inner / groups
    return (
      <g>
        {marks}
        {data.series.map((series, s) =>
          series.values.map((v, i) => {
            if (v === null) return null
            const start = bandStart(i) + (band - inner) / 2 + size * s
            const end = along(v)
            const label = `${series.name} · ${data.categories[i] ?? ''}: ${v}`
            if (flat) {
              const bx = Math.min(zero, end)
              return (
                <rect
                  key={`${s}-${i}`}
                  x={bx}
                  y={start + 0.5}
                  width={Math.abs(end - zero)}
                  height={Math.max(1, size - 1)}
                  rx={2}
                  fill={color(s)}
                >
                  <title>{label}</title>
                </rect>
              )
            }
            const by = Math.min(zero, end)
            const bh = Math.abs(end - zero)
            return (
              <path
                key={`${s}-${i}`}
                d={
                  v >= 0
                    ? topRounded(start + 0.5, by, Math.max(1, size - 1), bh, 2)
                    : `M${start + 0.5},${by}h${Math.max(1, size - 1)}v${bh}h${-Math.max(1, size - 1)}Z`
                }
                fill={color(s)}
              >
                <title>{label}</title>
              </path>
            )
          }),
        )}
      </g>
    )
  }
  return (
    <g>
      {marks}
      {data.series.map((series, s) => {
        // A gap breaks the line into runs.
        const runs: { x: number; y: number }[][] = [[]]
        series.values.forEach((v, i) => {
          if (v === null) {
            if (runs[runs.length - 1]!.length > 0) runs.push([])
            return
          }
          runs[runs.length - 1]!.push({ x: bandStart(i) + band / 2, y: along(v) })
        })
        return (
          <g key={s}>
            {runs
              .filter((run) => run.length > 0)
              .map((run, r) => {
                const line = run.map((p) => `${p.x},${p.y}`).join(' ')
                return (
                  <g key={r}>
                    {type === 'area' && (
                      <polygon
                        points={`${run[0]!.x},${zero} ${line} ${run[run.length - 1]!.x},${zero}`}
                        fill={color(s)}
                        className="sheet-chart__area"
                      />
                    )}
                    <polyline
                      points={line}
                      fill="none"
                      stroke={color(s)}
                      strokeWidth={2}
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                    {run.length === 1 && (
                      <circle cx={run[0]!.x} cy={run[0]!.y} r={2.5} fill={color(s)} />
                    )}
                  </g>
                )
              })}
            {series.values.map((v, i) =>
              v === null ? null : (
                <circle
                  key={i}
                  cx={bandStart(i) + band / 2}
                  cy={along(v)}
                  r={6}
                  className="sheet-chart__hit"
                >
                  <title>{`${series.name} · ${data.categories[i] ?? ''}: ${v}`}</title>
                </circle>
              ),
            )}
          </g>
        )
      })}
    </g>
  )
}

/** One chart at its size: its title, the plot and its legend. */
export function SheetChartView({
  type,
  title,
  legend,
  data,
  width,
  height,
}: {
  type: ChartType
  title: string | undefined
  legend: boolean
  data: ChartData
  width: number
  height: number
}) {
  const names = type === 'pie' ? data.categories : data.series.map((s) => s.name)
  const plotTop = PAD + (title ? TITLE_HEIGHT : 0)
  const plotBottom = height - PAD - (legend ? LEGEND_HEIGHT : 0)
  const plot = { x: PAD, y: plotTop, w: width - PAD * 2, h: Math.max(0, plotBottom - plotTop) }
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="sheet-chart__svg"
      role="img"
      aria-label={title || names.join(', ')}
    >
      {title && (
        <text x={PAD} y={PAD + 7} dominantBaseline="middle" className="sheet-chart__title">
          {title}
        </text>
      )}
      {type === 'pie' ? <Pie data={data} {...plot} /> : <Plot type={type} data={data} {...plot} />}
      {legend && <Legend names={names} y={height - PAD - LEGEND_HEIGHT / 2 + 2} width={width} />}
    </svg>
  )
}
