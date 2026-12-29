import { plainCell, type ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { CardText, WaitRows } from './parts'
import { focusOf, namesOfRows } from './series'

/** What was found or what is new, each with a line of its own. */
export function Points({ card }: { card: ReplyCard }) {
  const { width, measure } = useCard()
  const hasThird = card.rows.some((row) => row[2])
  const hasMore = card.rows.some((row) => row.slice(3).some(Boolean))
  // Only short values belong in the side figure column; long prose flows under the point instead.
  const figureCap = Math.max(72, Math.min(180, Math.floor(width * 0.3)))
  const figures =
    hasThird &&
    !hasMore &&
    card.rows.every((row) => measure(plainCell(row[2] ?? ''), 13, 500) <= figureCap)
  const two =
    width > 560 &&
    !hasThird &&
    !hasMore &&
    (card.head?.length ?? 0) < 3 &&
    (card.rows.length > 1 || !card.done)
  const focus = focusOf(card, namesOfRows(card))
  return (
    <ol className="rc-points" data-two={two || undefined} data-figures={figures || undefined}>
      {card.rows.map((row, i) => {
        const extra = figures ? [] : row.slice(2).filter(Boolean)
        return (
          <li key={i} data-focus={(focus !== null && row[0] === focus) || undefined}>
            <span className="rc-point-number">{i + 1}</span>
            <div>
              <span className="rc-name">
                <CardText>{row[0] ?? ''}</CardText>
              </span>
              {row[1] && (
                <p>
                  <CardText>{row[1]}</CardText>
                </p>
              )}
              {extra.map((cell, c) => (
                <p key={c} className="rc-point-extra">
                  <CardText>{cell}</CardText>
                </p>
              ))}
            </div>
            {figures && (
              <span className="rc-point-figure">
                <CardText>{row[2] ?? ''}</CardText>
              </span>
            )}
          </li>
        )
      })}
      {!card.done &&
        Array.from({ length: Math.max(0, 3 - card.rows.length) }, (_, i) => (
          <li key={`wait-${i}`} data-wait="">
            <WaitRows count={1} height={38} />
          </li>
        ))}
    </ol>
  )
}
