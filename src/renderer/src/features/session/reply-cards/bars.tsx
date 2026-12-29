import { useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { toNumber, type ReplyCard } from '@shared/reply-cards'
import { GlideList } from '@renderer/components/glide-list'
import { useCard } from './card-context'
import { px } from './measure'
import { WaitRows } from './parts'
import {
  changeOf,
  colorOf,
  focusOf,
  namesOfRows,
  seriesOf,
  showNumber,
  type Series,
} from './series'

export function Legend({ items }: { items: readonly { name: string; color: string }[] }) {
  return (
    <div className="rc-legend">
      {items.map(({ name, color }) => (
        <span key={name}>
          <i style={{ background: color }} />
          {name}
        </span>
      ))}
    </div>
  )
}

/** Values side by side as bars that lie, so long names have room. */
export function Bars({ card }: { card: ReplyCard }) {
  const { width: cardWidth, measure } = useCard()
  const series = seriesOf(card)
  const names = namesOfRows(card)
  const show = showNumber(card)
  const all = series.flatMap(({ values }) => values.filter(Number.isFinite).map(Math.abs))
  const top = Math.max(1e-9, ...all)
  const part = (value: number) => (Number.isFinite(value) ? Math.abs(value) / top : 0)
  const width = (value: number) => `${(part(value) * 100).toFixed(2)}%`
  const valueCap = Math.max(48, Math.min(140, Math.floor(cardWidth * 0.28)))
  const widest = (values: readonly number[], weight = 500) =>
    Math.min(
      valueCap,
      Math.ceil(Math.max(0, ...values.map((value) => measure(show(value), 13, weight)))) + 6,
    )
  const nameCap = Math.max(64, Math.min(180, Math.floor(cardWidth * 0.34)))
  const nameWidth =
    Math.ceil(Math.min(nameCap, Math.max(48, ...names.map((name) => measure(name, 13, 500))))) + 18
  const focus = focusOf(card, names)
  const before = series.find(({ name }) => name === card.set.base)
  const waiting = (height: number) =>
    card.done ? null : <WaitRows count={Math.max(0, 3 - card.rows.length)} height={height} />

  if (before && series.length === 2) {
    return (
      <BeforeAfter
        card={card}
        before={before}
        after={series.find((one) => one !== before)!}
        names={names}
        show={show}
        width={width}
        focus={focus}
        style={
          {
            '--rc-name': px(nameWidth),
            '--rc-was': px(widest(before.values, 400)),
            '--rc-now': px(widest(series.find((one) => one !== before)!.values)),
          } as CSSProperties
        }
        waiting={waiting(28)}
      />
    )
  }

  if (series.length < 2) {
    const values = series[0]?.values ?? []
    return (
      <div className="rc-bars-in" style={{ '--rc-now': px(widest(values)) } as CSSProperties}>
        {names.map((name, i) => (
          <div
            key={i}
            className="rc-bar-in"
            data-focus={focus === name || undefined}
            data-rest={(focus !== null && focus !== name) || undefined}
          >
            <span className="rc-bar-track">
              <i style={{ width: width(values[i]!) }} />
              <span className="rc-bar-name">{name}</span>
            </span>
            <b>{show(values[i]!)}</b>
          </div>
        ))}
        {waiting(36)}
      </div>
    )
  }

  return (
    <>
      <Legend items={series.map(({ name }, i) => ({ name, color: colorOf(i, series.length) }))} />
      <GlideList
        rows=".rc-row"
        className="rc-bars-many"
        style={{ '--rc-name': px(nameWidth), '--rc-now': px(widest(all)) } as CSSProperties}
      >
        {names.map((name, i) => (
          <div key={i} className="rc-row rc-bar-many">
            <span className="rc-bar-name">{name}</span>
            <span className="rc-bar-stack">
              {series.map(({ name: of, values }, k) => (
                <span key={of}>
                  <i
                    style={{
                      width: `calc(max(0px, 100% - var(--rc-now) - calc(10 * var(--rc-px))) * ${part(values[i]!).toFixed(4)})`,
                      background: colorOf(k, series.length),
                    }}
                  />
                  <b>{show(values[i]!)}</b>
                </span>
              ))}
            </span>
          </div>
        ))}
        {waiting(16 * series.length + 14)}
      </GlideList>
    </>
  )
}

/** One track for each name: the pale bar is what it was, the blue one what it is now. */
function BeforeAfter({
  card,
  before,
  after,
  names,
  show,
  width,
  focus,
  style,
  waiting,
}: {
  card: ReplyCard
  before: Series
  after: Series
  names: readonly string[]
  show: (value: number) => string
  width: (value: number) => string
  focus: string | null
  style: CSSProperties
  waiting: ReactNode
}) {
  const { t } = useTranslation('session')
  return (
    <>
      <Legend
        items={[
          { name: before.name, color: 'var(--rc-ghost-strong)' },
          { name: after.name, color: 'var(--rc-1)' },
        ]}
      />
      <GlideList rows=".rc-row" className="rc-bars-change" style={style}>
        {names.map((name, i) => {
          const change = changeOf(before.values[i]!, after.values[i]!, card.set.unit)
          return (
            <div key={i} className="rc-row rc-bar-change" data-focus={focus === name || undefined}>
              <span className="rc-bar-name">{name}</span>
              <span className="rc-bar-track">
                <i data-was="" style={{ width: width(before.values[i]!) }} />
                <i style={{ width: width(after.values[i]!) }} />
              </span>
              <span className="rc-bar-was">{show(before.values[i]!)}</span>
              <b>{show(after.values[i]!)}</b>
              <em data-tone={change?.tone}>{change && (change.text || t('cards.same'))}</em>
            </div>
          )
        })}
        {waiting}
      </GlideList>
    </>
  )
}

const DEEP = [1, 2, 3, 4, 5].map((step) => `var(--rc-share-${step})`)
const REST = /^(?:其他|其它|其余|その他|기타|other|rest|remaining|misc)/i

/** One whole split into parts: deeper the larger, with what is left over in gray. */
export function Share({ card }: { card: ReplyCard }) {
  const { width } = useCard()
  const show = showNumber(card)
  const names = namesOfRows(card)
  const values = card.rows.map((row) => Math.max(0, toNumber(row[1]) || 0))
  const sum = values.reduce((total, value) => total + value, 0) || 1
  const ranked = values
    .map((_, i) => i)
    .filter((i) => !REST.test(names[i]!))
    .sort((a, b) => values[b]! - values[a]!)
  const rank = (i: number) => ranked.indexOf(i)
  const color = (i: number) => DEEP[rank(i)] ?? 'var(--rc-rest)'
  const percent = (i: number) => {
    const exact = (values[i]! / sum) * 100
    return exact > 0 && exact < 1 ? '<1%' : `${Math.round(exact)}%`
  }
  const [at, setAt] = useState<number | null>(null)
  const point = (i: number) => ({
    'data-at': at === i || undefined,
    onPointerEnter: () => setAt(i),
  })
  return (
    <div
      className="rc-share"
      data-pointed={at !== null || undefined}
      onPointerLeave={() => setAt(null)}
    >
      <div className="rc-share-bar">
        {values.map((value, i) => (
          <i
            key={i}
            {...point(i)}
            data-deep={rank(i) === 0 || undefined}
            style={{ flexGrow: value, background: color(i) }}
          >
            {(value / sum) * width > 44 ? percent(i) : ''}
          </i>
        ))}
      </div>
      <div
        className="rc-share-parts"
        data-two={((card.rows.length > 3 || !card.done) && width > 480) || undefined}
      >
        {names.map((name, i) => (
          <div key={i} {...point(i)}>
            <i style={{ background: color(i) }} />
            <span>{name}</span>
            <em>{show(values[i]!)}</em>
            <b>{percent(i)}</b>
          </div>
        ))}
        {!card.done && <WaitRows count={Math.max(0, 3 - card.rows.length)} height={26} />}
      </div>
    </div>
  )
}
