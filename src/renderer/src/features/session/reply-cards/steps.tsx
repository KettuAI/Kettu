import { useContext, type CSSProperties } from 'react'
import { CircleIcon } from '@hugeicons/core-free-icons'
import type { ReplyCard } from '@shared/reply-cards'
import { WritingContext } from '../markdown/live'
import { TurnDots } from '../turn-dots'
import { useCard } from './card-context'
import { px } from './measure'
import { CardText, Icon, StateIcon, Wait } from './parts'
import { stepStates } from './readers'

/** Work in stages: how far it is, and each stage with what it says. */
export function Steps({ card }: { card: ReplyCard }) {
  const { width, measure } = useCard()
  const writing = useContext(WritingContext)
  const states = stepStates(card)
  const timed = card.rows.some((row) => row[3])
  const timeCap = Math.max(40, Math.min(100, Math.floor(width * 0.25)))
  const times = timed
    ? Math.min(
        timeCap,
        Math.ceil(Math.max(40, ...card.rows.map((row) => measure(row[3] ?? '', 12)))) + 2,
      )
    : 40
  return (
    <>
      <div className="rc-progress" data-live={writing || undefined} aria-hidden>
        {states.map((state, i) => (
          <i key={i} data-state={state} />
        ))}
        {!card.done && <i />}
      </div>
      <ol
        className="rc-steps"
        data-timed={timed || undefined}
        style={timed ? ({ '--rc-name': px(times) } as CSSProperties) : undefined}
      >
        {card.rows.map((row, i) => (
          <li key={i} data-state={states[i]}>
            {timed && <time>{row[3]}</time>}
            <span className="rc-rail">
              {states[i] === 'run' && writing ? (
                <TurnDots phase="working" />
              ) : (
                <StateIcon state={states[i]!} size={15} />
              )}
            </span>
            <div>
              <span className="rc-name">
                <CardText>{row[0] ?? ''}</CardText>
              </span>
              {row[2] && (
                <p>
                  <CardText>{row[2]}</CardText>
                </p>
              )}
            </div>
          </li>
        ))}
        {!card.done && card.rows.length < 3 && (
          <li data-state="wait">
            {timed && <time />}
            <span className="rc-rail">
              <span className="rc-state-icon" data-state="wait">
                <Icon icon={CircleIcon} size={15} />
              </span>
            </span>
            <Wait width="140px" />
          </li>
        )}
      </ol>
    </>
  )
}
