import type { ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { CardText, WaitRows } from './parts'
import { focusOf, namesOfRows } from './series'

/** What was found or what is new, each with a line of its own. */
export function Points({ card }: { card: ReplyCard }) {
  const { width } = useCard()
  const figures = card.rows.some((row) => row[2])
  const two = width > 560 && (card.head?.length ?? 0) < 3 && (card.rows.length > 1 || !card.done)
  const focus = focusOf(card, namesOfRows(card))
  return (
    <ol className="rc-points" data-two={two || undefined}>
      {card.rows.map((row, i) => (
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
          </div>
          {figures && (
            <span className="rc-point-figure">
              <CardText>{row[2] ?? ''}</CardText>
            </span>
          )}
        </li>
      ))}
      {!card.done &&
        Array.from({ length: Math.max(0, 3 - card.rows.length) }, (_, i) => (
          <li key={`wait-${i}`} data-wait="">
            <WaitRows count={1} height={44} />
          </li>
        ))}
    </ol>
  )
}
