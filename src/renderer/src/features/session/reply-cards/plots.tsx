import { useId, useState, type PointerEvent, type ReactNode } from 'react'
import { markOf, toNumber, type ReplyCard } from '@shared/reply-cards'
import { useCard, type CardPlace } from './card-context'
import { px } from './measure'
import { Wait } from './parts'
import {
  colorOf,
  column,
  curve,
  focusOf,
  namesOfRows,
  one,
  seriesOf,
  showNumber,
  ticks,
  type Point,
} from './series'

// The charts with axes. Pointing at one opens nothing over it: the numbers it already shows change
// to those of the point under the pointer.

const HEIGHT = 196

/** The height of a plot: what the card asks for, its usual one, or more of the dialog's room. */
function heightOf(card: ReplyCard, usual: number, { large, width }: CardPlace): number {
  const own = Number(card.set.height) || usual
  return large ? Math.max(own, Math.min(420, Math.round(width * 0.42))) : own
}

/** The place of a chart while its rows still come: it is drawn once, when all of them are there. */
export function PlotWait({ height = HEIGHT }: { height?: number }) {
  return (
    <div className="rc-plot-wait" style={{ height: px(height) }}>
      {[0, 1, 2, 3].map((line) => (
        <Wait key={line} width="100%" height={1} />
      ))}
    </div>
  )
}

function Plot({
  width,
  height,
  label,
  onAt,
  pointed = false,
  children,
}: {
  width: number
  height: number
  label: string | undefined
  /** The pointer's place across the plot, or null once it left. */
  onAt?: (x: number | null) => void
  pointed?: boolean
  children: ReactNode
}) {
  const move = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    onAt?.(((event.clientX - box.left) / box.width) * width)
  }
  return (
    <svg
      className="rc-plot"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: px(width), height: px(height) }}
      data-pointed={pointed || undefined}
      onPointerMove={onAt && move}
      onPointerLeave={onAt && (() => onAt(null))}
    >
      {children}
    </svg>
  )
}

/** Lines across the plot, each with its number standing on it at the left edge. */
function Grid({
  marks,
  y,
  width,
  show,
}: {
  marks: readonly number[]
  y: (value: number) => number
  width: number
  show: (value: number) => string
}) {
  return marks.map((mark) => (
    <g key={mark}>
      <line
        x1={0}
        x2={width}
        y1={one(y(mark))}
        y2={one(y(mark))}
        className={mark === 0 ? 'rc-axis' : 'rc-grid'}
      />
      {mark !== 0 && (
        <text x={0} y={one(y(mark) - 5)} className="rc-tick rc-halo">
          {show(mark)}
        </text>
      )}
    </g>
  ))
}

/** Shortens an SVG label with an ellipsis when it would cross `maxPx`. */
function fitText(
  text: string,
  maxPx: number,
  size: number,
  weight: number,
  measure: (text: string, size?: number, weight?: number) => number,
): string {
  if (maxPx <= 0 || measure(text, size, weight) <= maxPx) return text
  const chars = [...text]
  let end = chars.length
  while (end > 1 && measure(`${chars.slice(0, end).join('')}…`, size, weight) > maxPx) end--
  return `${chars.slice(0, Math.max(1, end)).join('')}…`
}

/** The names under a plot, as many as fit, always with the last one. */
function Names({
  names,
  x,
  right,
  y,
}: {
  names: readonly string[]
  x: (index: number) => number
  right: number
  y: number
}) {
  const { measure } = useCard()
  const n = names.length
  const maxLabelW = Math.max(36, Math.min(140, Math.floor(right * 0.45)))
  const fitted = names.map((name) => fitText(name, maxLabelW, 11, 400, measure))
  const widest = Math.max(...fitted.map((name) => measure(name, 11))) + 18
  const span = Math.abs(x(n - 1) - x(0)) || 1
  const step = Math.max(1, Math.ceil((n - 1) / Math.max(1, Math.floor(span / widest))))
  return fitted.map((name, i) => {
    if ((n - 1 - i) % step !== 0) return null
    const half = measure(name, 11) / 2
    const cx = half * 2 >= right ? right / 2 : Math.max(half, Math.min(right - half, x(i)))
    return (
      <text key={i} x={one(cx)} y={y} textAnchor="middle" className="rc-tick">
        {name}
      </text>
    )
  })
}

export function Lines({ card }: { card: ReplyCard }) {
  const place = useCard()
  const { width, measure } = place
  const [at, setAt] = useState<number | null>(null)
  const clip = useId()
  const names = namesOfRows(card)
  const series = seriesOf(card)
  const mark = markOf(card.set, names)
  const height = heightOf(card, HEIGHT + (mark ? 14 : 0), place)
  if (!card.done || names.length === 0 || series.length === 0) return <PlotWait height={height} />

  const show = showNumber(card)
  const n = names.length
  const focus =
    series.length > 1
      ? focusOf(
          card,
          series.map(({ name }) => name),
        )
      : null
  const drawn = series.map(({ name, values }, i) => {
    const main = focus !== null ? name === focus : series.length === 1
    return {
      name,
      values,
      main,
      color:
        focus !== null && !main
          ? 'var(--rc-context)'
          : series.length === 1 || focus !== null
            ? 'var(--rc-1)'
            : colorOf(i, series.length),
    }
  })
  const limit = card.set.ref
    ? { value: toNumber(card.set.ref), name: card.set.ref.replace(/^\S+\s*/, '') }
    : null
  const all = series.flatMap(({ values }) => values).filter(Number.isFinite)
  const marks = ticks(Math.min(0, ...all), Math.max(...all, limit?.value ?? 0), 3.6)
  const [low, high] = [marks[0]!, marks.at(-1)!]
  const several = series.length > 1
  const top = mark ? 34 : 18
  const left = Math.min(
    Math.floor(width * 0.22),
    Math.max(0, ...marks.filter(Boolean).map((value) => measure(show(value), 11))) + 12,
  )
  const valueWidth = Math.max(0, ...all.map((value) => measure(show(value), 12.5, 500)))
  const rawRight =
    Math.ceil(
      Math.max(...series.map(({ name }) => (several ? measure(name, 12.5, 600) + 6 : 0))) +
        valueWidth,
    ) + 16
  const right = Math.min(rawRight, Math.max(72, Math.floor((width - left) * 0.42)))
  const plotWidth = Math.max(80, width - right - left)
  const plotHeight = height - top - 24
  const bottom = top + plotHeight
  const end = left + plotWidth
  const labelRoom = Math.max(24, width - (end + 13) - valueWidth - 6)
  const y = (value: number) => top + plotHeight - ((value - low) / (high - low)) * plotHeight
  const x = (i: number) => left + (n > 1 ? (plotWidth * i) / (n - 1) : plotWidth / 2)
  const points = (values: readonly number[]): Point[] =>
    values.flatMap((value, i) => (Number.isFinite(value) ? [[x(i), y(value)] as const] : []))
  const lastOf = (values: readonly number[]) => values.findLast(Number.isFinite) ?? 0
  const washed =
    card.set.kind === 'area' || series.length === 1 || focus !== null
      ? (drawn.find(({ main }) => main) ?? drawn[0]!)
      : null
  // The lines the card is not about lie under the one it is about.
  const layers = [...drawn].sort((a, b) => Number(a.main) - Number(b.main))
  const labels = drawn
    .map((line) => ({ line, y: y(lastOf(line.values)) }))
    .sort((a, b) => a.y - b.y)
  const minLabelY = top + 6
  const maxLabelY = bottom - 4
  const stepY = labels.length > 1 ? Math.min(18, (maxLabelY - minLabelY) / (labels.length - 1)) : 18
  labels.forEach((label, i) => {
    label.y = Math.max(minLabelY, Math.min(maxLabelY, label.y))
    if (i > 0) label.y = Math.max(label.y, labels[i - 1]!.y + stepY)
  })
  if (labels.length > 0 && labels.at(-1)!.y > maxLabelY) {
    labels.at(-1)!.y = maxLabelY
    for (let i = labels.length - 2; i >= 0; i--) {
      labels[i]!.y = Math.max(minLabelY, Math.min(labels[i]!.y, labels[i + 1]!.y - stepY))
    }
  }
  const markAt = mark ? names.indexOf(mark[0]) : -1
  const markWidth = mark ? measure(mark[1], 11.5, 500) + 14 : 0
  const nearest = (place: number) =>
    names.reduce((best, _, i) => (Math.abs(x(i) - place) < Math.abs(x(best) - place) ? i : best), 0)

  return (
    <Plot
      width={width}
      height={height}
      label={card.set.title}
      onAt={(place) => setAt(place === null ? null : nearest(place))}
    >
      <Grid marks={marks} y={y} width={end} show={show} />
      <Names names={names} x={x} right={end + 14} y={height - 5} />
      {limit && Number.isFinite(limit.value) && (
        <>
          <line
            x1={0}
            x2={end}
            y1={one(y(limit.value))}
            y2={one(y(limit.value))}
            className="rc-limit"
          />
          <text
            x={end}
            y={one(y(limit.value) - 6)}
            textAnchor="end"
            className="rc-limit-name rc-halo"
          >
            {`${limit.name} ${show(limit.value)}`.trim()}
          </text>
        </>
      )}
      {mark && markAt >= 0 && (
        <Marked
          x={x(markAt)}
          end={end}
          bottom={bottom}
          name={mark[1]}
          width={markWidth}
          right={width}
        />
      )}
      <clipPath id={clip}>
        <rect x={-12} y={-12} width={end + 24} height={height + 24} className="rc-draw" />
      </clipPath>
      <g clipPath={`url(#${clip})`}>
        {washed && points(washed.values).length > 1 && (
          <path
            d={`${curve(points(washed.values))}L${one(end)} ${one(y(low))}L${one(left)} ${one(y(low))}Z`}
            fill="var(--rc-1)"
            className="rc-wash"
          />
        )}
        {layers.map(({ name, values, main, color }) => (
          <path
            key={name}
            d={curve(points(values))}
            fill="none"
            stroke={color}
            strokeWidth={main ? 2.25 : focus !== null ? 1.5 : 2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
      </g>
      <g className="rc-late">
        {layers.map(({ name, values, main, color }) => {
          const last = values.findLastIndex(Number.isFinite)
          const loud = main || focus === null
          return (
            <g key={name} fill={color}>
              {loud && <circle cx={one(x(last))} cy={one(y(values[last]!))} r={8} opacity={0.16} />}
              <circle cx={one(x(last))} cy={one(y(values[last]!))} r={loud ? 3.75 : 2.75} />
            </g>
          )
        })}
        {labels.map(({ line, y: at_ }) => {
          const value = at === null ? lastOf(line.values) : line.values[at]!
          return (
            <text
              key={line.name}
              x={one(end + 13)}
              y={one(at_ + 4.5)}
              className="rc-end"
              data-quiet={!(line.main || focus === null) || undefined}
            >
              {several ? (
                <>
                  {fitText(line.name, labelRoom, 12.5, 600, measure)}
                  <tspan dx={6} className="rc-end-value">
                    {show(value)}
                  </tspan>
                </>
              ) : (
                fitText(show(value), Math.max(32, width - (end + 13)), 12.5, 600, measure)
              )}
            </text>
          )
        })}
      </g>
      {at !== null && (
        <g className="rc-cross">
          <line x1={one(x(at))} x2={one(x(at))} y1={top - 8} y2={bottom} />
          {drawn.map(({ name, values, color }) =>
            Number.isFinite(values[at]!) ? (
              <circle key={name} cx={one(x(at))} cy={one(y(values[at]!))} r={4.25} fill={color} />
            ) : null,
          )}
          <PointedName name={names[at]!} x={x(at)} right={end + 14} y={height} />
        </g>
      )}
    </Plot>
  )
}

/** What happened at a point, and the time after it a little darker. */
function Marked({
  x,
  end,
  bottom,
  name,
  width,
  right,
}: {
  x: number
  end: number
  bottom: number
  name: string
  width: number
  right: number
}) {
  const from = Math.min(Math.max(x - width / 2, 0), right - width)
  return (
    <>
      <rect x={one(x)} y={22} width={one(end - x)} height={one(bottom - 22)} className="rc-after" />
      <line x1={one(x)} x2={one(x)} y1={22} y2={bottom} className="rc-mark-line" />
      {name !== '' && (
        <>
          <rect x={one(from)} y={1} width={one(width)} height={21} rx={6.5} className="rc-mark" />
          <text x={one(from + width / 2)} y={15.5} textAnchor="middle" className="rc-mark-name">
            {name}
          </text>
        </>
      )}
    </>
  )
}

function PointedName({ name, x, right, y }: { name: string; x: number; right: number; y: number }) {
  const { measure } = useCard()
  const width = measure(name, 11, 500) + 14
  const from = Math.max(0, Math.min(right - width, x - width / 2))
  return (
    <>
      <rect x={one(from)} y={y - 19} width={one(width)} height={19} rx={6} />
      <text x={one(from + width / 2)} y={y - 5.5} textAnchor="middle">
        {name}
      </text>
    </>
  )
}

const COLUMN = { widest: 46, part: 0.56, radius: 6 }

/** Columns: a few carry their numbers on their heads and need no axis, many go back to one. */
export function Columns({ card }: { card: ReplyCard }) {
  const place = useCard()
  const { width, measure } = place
  const [at, setAt] = useState<number | null>(null)
  const height = heightOf(card, HEIGHT, place)
  const names = namesOfRows(card)
  const series = seriesOf(card)
  if (!card.done || names.length === 0 || series.length === 0) return <PlotWait height={height} />

  const show = showNumber(card)
  const n = names.length
  const stacked = card.set.kind === 'stacked' && series.length > 1
  const value = (s: number, i: number) => {
    const number = series[s]!.values[i]!
    return Number.isFinite(number) ? number : 0
  }
  const few = n <= 12 && (stacked || series.length === 1)
  const sums = names.map((_, i) =>
    stacked
      ? series.reduce((sum, _s, s) => sum + Math.max(0, value(s, i)), 0)
      : Math.max(...series.map((_s, s) => value(s, i))),
  )
  const lowest = stacked
    ? 0
    : Math.min(0, ...series.flatMap((_s, s) => names.map((_, i) => value(s, i))))
  const marks = ticks(lowest, Math.max(0, ...sums), 3.6)
  const [low, high] = few
    ? [lowest, Math.max(...sums, lowest === 0 ? 1e-9 : 0)]
    : [marks[0]!, marks.at(-1)!]
  const focus = focusOf(card, series.length === 1 ? names : series.map(({ name }) => name))
  // The part the card is about, else the one that ends largest, lies at the bottom of the ramp.
  const order = series
    .map((_, s) => s)
    .sort(
      (a, b) =>
        Number(series[b]!.name === focus) - Number(series[a]!.name === focus) ||
        value(b, n - 1) - value(a, n - 1),
    )
  const color = (s: number) =>
    stacked
      ? `var(--rc-step-${(order.indexOf(s) % 4) + 1})`
      : series.length > 1
        ? colorOf(s, series.length)
        : 'var(--rc-1)'
  const left = few
    ? 0
    : Math.max(0, ...marks.filter(Boolean).map((mark) => measure(show(mark), 11))) + 14
  const top = few ? 24 : 18
  const plotHeight = height - top - 25 - (lowest < 0 && few ? 16 : 0)
  const band = (width - left) / n
  const x = (i: number) => left + band * (i + 0.5)
  const y = (v: number) => top + plotHeight - ((v - low) / (high - low || 1)) * plotHeight
  const bar = Math.min(COLUMN.widest, band * COLUMN.part)
  const group = Math.min(band * 0.86, Math.max(bar, 14 * series.length))
  const each =
    stacked || series.length === 1 ? bar : (group - 2 * (series.length - 1)) / series.length
  const fits = n * (Math.max(...names.map((name) => measure(name, 12))) + 8) < width - left
  const showColumnValues =
    few &&
    Math.max(0, ...sums.map((sum) => measure(show(sum).replace(/\s.*$/, ''), 12, 500))) + 6 <= band

  return (
    <>
      {series.length > 1 && (
        <PointedLegend
          items={series.map(({ name, values }, s) => ({
            name,
            color: color(s),
            value: show(values[at ?? n - 1]!),
            width: Math.max(...values.map((v) => measure(show(v), 12, 500))),
          }))}
          at={names[at ?? n - 1]!}
        />
      )}
      <Plot
        width={width}
        height={height}
        label={card.set.title}
        pointed={at !== null}
        onAt={(place) =>
          setAt(
            place === null || place < left
              ? null
              : Math.max(0, Math.min(n - 1, Math.floor((place - left) / band))),
          )
        }
      >
        {few ? (
          <line x1={0} x2={width} y1={one(y(0) + 0.5)} y2={one(y(0) + 0.5)} className="rc-axis" />
        ) : (
          <Grid marks={marks} y={y} width={width} show={show} />
        )}
        {names.map((name, i) => {
          let below = 0
          const topmost = series.findLastIndex((_, s) => value(s, i) > 0)
          return (
            <g
              key={i}
              className="rc-column"
              data-at={at === i || undefined}
              data-focus={(focus !== null && focus === name) || undefined}
            >
              {series.map((_, s) => {
                if (stacked) {
                  const base = y(below)
                  below += Math.max(0, value(s, i))
                  return (
                    <path
                      key={s}
                      d={column(
                        x(i) - bar / 2,
                        base - (s > 0 ? 2 : 0),
                        y(below),
                        bar,
                        s === topmost ? COLUMN.radius : 0,
                      )}
                      fill={color(s)}
                    />
                  )
                }
                const from =
                  series.length === 1 ? x(i) - bar / 2 : x(i) - group / 2 + s * (each + 2)
                const quiet = series.length === 1 && focus !== null && focus !== name
                return (
                  <path
                    key={s}
                    d={column(
                      from,
                      y(0),
                      y(value(s, i)),
                      Math.max(2, each),
                      series.length > 1 ? 4 : COLUMN.radius,
                    )}
                    fill={quiet ? 'var(--rc-rest)' : color(s)}
                  />
                )
              })}
              {(showColumnValues || (few && (at === i || (at === null && focus === name)))) && (
                <text
                  x={one(x(i))}
                  y={one(sums[i]! < 0 ? y(sums[i]!) + 15 : y(sums[i]!) - 8)}
                  textAnchor="middle"
                  className="rc-column-value"
                >
                  {show(sums[i]!).replace(/\s.*$/, '')}
                </text>
              )}
            </g>
          )
        })}
        {fits ? (
          names.map((name, i) => (
            <text
              key={i}
              x={one(x(i))}
              y={height - 5}
              textAnchor="middle"
              className="rc-column-name"
              data-focus={(focus !== null && focus === name) || undefined}
            >
              {name}
            </text>
          ))
        ) : (
          <Names names={names} x={x} right={width} y={height - 5} />
        )}
      </Plot>
    </>
  )
}

/** The names of the series with the numbers of the column pointed at, else of the last one. */
function PointedLegend({
  items,
  at,
}: {
  items: readonly { name: string; color: string; value: string; width: number }[]
  at: string
}) {
  return (
    <div className="rc-legend">
      {items.map(({ name, color, value, width }) => (
        <span key={name}>
          <i style={{ background: color }} />
          {name}
          <b style={{ minWidth: px(Math.ceil(width)) }}>{value}</b>
        </span>
      ))}
      <em>{at}</em>
    </div>
  )
}

/** Each row as a dot at its two numbers. */
export function Scatter({ card }: { card: ReplyCard }) {
  const place = useCard()
  const { width, measure } = place
  const [at, setAt] = useState<number | null>(null)
  const height = heightOf(card, 226, place)
  const dots = card.rows
    .map((row) => ({
      name: (row[0] ?? '').replaceAll('`', ''),
      x: toNumber(row[1]),
      y: toNumber(row[2]),
    }))
    .filter((dot) => Number.isFinite(dot.x) && Number.isFinite(dot.y))
  if (!card.done || dots.length === 0) return <PlotWait height={height} />

  const show = showNumber(card)
  const across = ticks(
    Math.min(0, ...dots.map((dot) => dot.x)),
    Math.max(...dots.map((dot) => dot.x)),
    width < 480 ? 3 : 5,
  )
  const up = ticks(
    Math.min(0, ...dots.map((dot) => dot.y)),
    Math.max(...dots.map((dot) => dot.y)),
    3.6,
  )
  const left = Math.max(0, ...up.filter(Boolean).map((mark) => measure(show(mark), 11))) + 14
  const plotHeight = height - 18 - 42
  const placeOf = (marks: readonly number[], value: number) =>
    (value - marks[0]!) / (marks.at(-1)! - marks[0]! || 1)
  const x = (value: number) => left + placeOf(across, value) * (width - left - 14)
  const y = (value: number) => 18 + plotHeight - placeOf(up, value) * plotHeight
  const focus = focusOf(
    card,
    dots.map(({ name }) => name),
  )
  const shown = at ?? dots.findIndex(({ name }) => name === focus)
  return (
    <Plot width={width} height={height} label={card.set.title}>
      <Grid marks={up} y={y} width={width} show={show} />
      {across.map((mark) => {
        const text = mark.toLocaleString('en-US')
        const half = measure(text, 11) / 2
        return (
          <text
            key={mark}
            x={one(Math.max(half, Math.min(width - half, x(mark))))}
            y={height - 24}
            textAnchor="middle"
            className="rc-tick"
          >
            {text}
          </text>
        )
      })}
      <text x={width} y={height - 4} textAnchor="end" className="rc-tick">
        {card.head?.[1]} →
      </text>
      {dots.map((dot, i) => {
        const dx = x(dot.x)
        const dy = y(dot.y)
        const flip = dx > width * 0.55
        const valueText = show(dot.y)
        const sideRoom = flip ? Math.max(40, dx - 14) : Math.max(40, width - dx - 14)
        const nameRoom = Math.max(24, sideRoom - measure(valueText, 12.5, 400) - 6)
        const labelY = Math.max(14, Math.min(height - 38, dy + 4.5))
        const loud = dot.name === focus || at === i
        return (
          <g
            key={i}
            className="rc-dot"
            data-loud={loud || focus === null || undefined}
            onPointerEnter={() => setAt(i)}
            onPointerLeave={() => setAt(null)}
          >
            <circle cx={one(dx)} cy={one(dy)} r={14} fill="transparent" />
            {loud && <circle cx={one(dx)} cy={one(dy)} r={10} className="rc-dot-halo" />}
            <circle cx={one(dx)} cy={one(dy)} r={5} className="rc-dot-mark" />
            {shown === i && (
              <text
                x={one(dx + (flip ? -14 : 14))}
                y={one(labelY)}
                textAnchor={flip ? 'end' : 'start'}
                className="rc-end rc-halo"
              >
                {fitText(dot.name, nameRoom, 12.5, 600, measure)}
                <tspan dx={6} className="rc-end-value">
                  {valueText}
                </tspan>
              </text>
            )}
          </g>
        )
      })}
    </Plot>
  )
}
