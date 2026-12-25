import { isCurrency, type ReplyCard } from '@shared/reply-cards'
import { CardText, Wait } from './parts'
import { curve, type Point } from './series'

const BETTER =
  /好|快|少了|改善|达标|省|提升|better|faster|improved|fewer|saved|on target|mejor|besser|mieux/i
const WORSE = /差|慢|超|变坏|恶化|worse|slower|over\b|missed|regress|peor|schlechter|pire/i

const toneOf = (change: string) =>
  BETTER.test(change) ? 'ok' : WORSE.test(change) ? 'bad' : undefined

/** Two to four figures, a tile each; one with a trend carries it along its foot. */
export function Stats({ card }: { card: ReplyCard }) {
  const tall = !card.done || card.rows.some((row) => trendOf(row[3]).length > 0)
  const waiting = card.done ? 0 : Math.max(0, 3 - card.rows.length)
  return (
    <div
      className="rc-stats"
      data-count={Math.min(4, card.rows.length + waiting)}
      data-tall={tall || undefined}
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
  const [, before = '', figure = value, after = ''] =
    /^([^\d-]*?)(-?[\d.,]+)\s*(.*)$/s.exec(value) ?? []
  const tone = toneOf(change)
  return (
    <div className="rc-stat">
      <span className="rc-stat-name">{name}</span>
      <span className="rc-stat-value">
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
