import type { CSSProperties } from 'react'
import { isCurrency, type ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Wait } from './parts'
import { curve, type Point } from './series'

const BETTER =
  /好|快|少了|改善|达标|省|提升|better|faster|improved|fewer|saved|on target|mejor|besser|mieux/i
const WORSE = /差|慢|超|变坏|恶化|worse|slower|over\b|missed|regress|peor|schlechter|pire/i

const toneOf = (change: string) =>
  BETTER.test(change) ? 'ok' : WORSE.test(change) ? 'bad' : undefined

function splitValue(value: string): { before: string; figure: string; after: string } {
  const [, before = '', figure = value, after = ''] =
    /^([^\d-]*?)(-?[\d.,]+)\s*(.*)$/s.exec(value) ?? []
  return { before, figure, after }
}

/** Two to four figures, a tile each; one with a trend carries it along its foot. */
export function Stats({ card }: { card: ReplyCard }) {
  const { width, narrow, measure } = useCard()
  const tall = !card.done || card.rows.some((row) => trendOf(row[3]).length > 0)
  const waiting = card.done ? 0 : Math.max(0, 3 - card.rows.length)
  const count = Math.min(4, card.rows.length + waiting)
  const cols = narrow && count === 4 ? 2 : Math.max(1, count)
  const compact = narrow && count === 3
  const tileInner = Math.max(
    60,
    (width - (compact ? 8 : 10) * (cols - 1)) / cols - (compact ? 26 : 38),
  )
  const baseFig = compact ? 21 : 27
  const baseUnit = compact ? 12 : 14
  const widest = Math.max(
    0,
    ...card.rows.map((row) => {
      const { before, figure, after } = splitValue(row[1] ?? '')
      const gaps = (before ? 3 : 0) + (after ? 3 : 0)
      return (
        (before ? measure(before, baseUnit, 500) : 0) +
        measure(figure, baseFig, 600) +
        (after ? measure(after, baseUnit, 500) : 0) +
        gaps
      )
    }),
  )
  // Step the whole row's figure size down together so long amounts stay legible without clipping.
  const ratio = widest > tileInner ? Math.max(16 / baseFig, tileInner / widest) : 1
  const figSize = Math.round(baseFig * ratio * 10) / 10
  const unitSize = Math.max(11.5, Math.round(baseUnit * ratio * 10) / 10)
  const wraps = widest * ratio > tileInner + 2
  return (
    <div
      className="rc-stats"
      data-count={count}
      data-tall={tall || undefined}
      data-wrap={wraps || undefined}
      style={
        ratio < 1
          ? ({
              '--rc-value': px(figSize),
              '--rc-name': px(unitSize),
            } as CSSProperties)
          : undefined
      }
    >
      {card.rows.map((row, i) => (
        <Tile
          key={i}
          name={row[0] ?? ''}
          value={row[1] ?? ''}
          change={row[2] ?? ''}
          trend={row[3]}
        />
      ))}
      {Array.from({ length: waiting }, (_, i) => (
        <div key={`wait-${i}`} className="rc-stat">
          <Wait width="56px" />
          <Wait width="92px" height={22} className="rc-stat-wait" />
          <Wait width="48px" />
        </div>
      ))}
    </div>
  )
}

function trendOf(cell: string | undefined): number[] {
  const values = (cell ?? '')
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number)
    .filter(Number.isFinite)
  return values.length >= 3 ? values : []
}

function Tile({
  name,
  value,
  change,
  trend,
}: {
  name: string
  value: string
  change: string
  trend: string | undefined
}) {
  const { before, figure, after } = splitValue(value)
  const tone = toneOf(change)
  return (
    <div className="rc-stat">
      <span className="rc-stat-name" title={name}>
        {name}
      </span>
      <span className="rc-stat-value" title={value}>
        {before && <small data-currency={isCurrency(before.trim()) || undefined}>{before}</small>}
        <b>{figure}</b>
        {after && <small>{after}</small>}
      </span>
      <span className="rc-stat-change" data-tone={tone}>
        {change ? <CardText>{change}</CardText> : '\u00a0'}
      </span>
      <Trend values={trendOf(trend)} loud={tone !== undefined} />
    </div>
  )
}

function Trend({ values, loud }: { values: readonly number[]; loud: boolean }) {
  if (values.length === 0) return null
  const [low, high] = [Math.min(...values), Math.max(...values)]
  // Small changes stay small: only a real one fills the height.
  const flat = high - low < Math.abs(high) * 0.2
  const points: Point[] = values.map((value, i) => [
    (i * 200) / (values.length - 1),
    flat ? 20 - ((value - low) / (high || 1)) * 24 : 34 - ((value - low) / (high - low)) * 28,
  ])
  const line = curve(points)
  return (
    <svg
      className="rc-trend"
      viewBox="0 0 200 40"
      preserveAspectRatio="none"
      aria-hidden
      data-loud={loud || undefined}
    >
      <path d={`${line}L200 40L0 40Z`} className="rc-wash" stroke="none" />
      <path
        d={line}
        fill="none"
        strokeWidth={1.75}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}
