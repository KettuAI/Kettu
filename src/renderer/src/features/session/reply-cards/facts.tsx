import type { CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { plainCell, stateOf, type ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, CopyValue, StateCell, WaitRows } from './parts'

const GAP = 40

/** One thing and what is known about it, in two columns where there is room. */
export function Facts({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { width, measure } = useCard()
  const facts = card.rows.map((row) => ({
    name: row[0] ?? '',
    value: row.slice(1).filter(Boolean).join(' · '),
  }))
  const measuredNames = Math.ceil(Math.max(40, ...facts.map(({ name }) => measure(name)))) + 22
  const two =
    width > 540 &&
    measuredNames <= Math.floor(((width - GAP) / 2) * 0.48) &&
    (card.rows.length >= 4 || !card.done)
  const nameCap = Math.max(80, Math.min(220, Math.floor(width * 0.42)))
  const names = Math.min(nameCap, measuredNames)
  const room = (width - GAP) / 2 - names - 30
  const whole = facts.map(({ value }) => two && measure(plainCell(value), 13.5) > room)
  // The facts of the last line have no rule under them.
  const last = new Set<number>()
  let filled = 0
  facts.forEach((_, i) => {
    if (whole[i] || filled === 0) last.clear()
    last.add(i)
    filled = whole[i] || !two ? 0 : (filled + 1) % 2
  })
  return (
    <dl
      className="rc-facts"
      data-two={two || undefined}
      style={{ '--rc-name': px(names) } as CSSProperties}
    >
      {facts.map(({ name, value }, i) => {
        const text = plainCell(value)
        const state = value.length < 14 && stateOf(value) !== null
        const copies = !state && (/^`[^`]+`$/.test(value) || /^\S*\d\S{5,}$/.test(text))
        return (
          <div key={i} data-whole={whole[i] || undefined} data-last={last.has(i) || undefined}>
            <dt>{name}</dt>
            <dd>
              {state ? (
                <StateCell text={value} />
              ) : (
                <span>
                  <CardText>{value}</CardText>
                </span>
              )}
              {copies && <CopyValue value={text} label={t('cards.copyValue', { name })} />}
            </dd>
          </div>
        )
      })}
      {!card.done &&
        Array.from({ length: Math.max(0, 3 - card.rows.length) }, (_, i) => (
          <div key={`wait-${i}`} data-wait="">
            <WaitRows count={1} height={20} />
          </div>
        ))}
    </dl>
  )
}
