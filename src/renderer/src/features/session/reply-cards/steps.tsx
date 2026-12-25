import { CircleIcon } from '@hugeicons/core-free-icons'
import type { ReplyCard } from '@shared/reply-cards'
import { TurnDots } from '../turn-dots'
import { CardText, Icon, StateIcon, Wait } from './parts'
import { stepStates } from './readers'

/** Work in stages: how far it is, and each stage with what it says. */
export function Steps({ card }: { card: ReplyCard }) {
  const states = stepStates(card)
  const timed = card.rows.some((row) => row[3])
  return (
    <>
      <div className="rc-progress" aria-hidden>
        {states.map((state, i) => (
          <i key={i} data-state={state} />
        ))}
        {!card.done && <i />}
      </div>
      <ol className="rc-steps" data-timed={timed || undefined}>
        {card.rows.map((row, i) => (
          <li key={i} data-state={states[i]}>
            {timed && <time>{row[3]}</time>}
            <span className="rc-rail">
              {states[i] === 'run' ? (
                <TurnDots phase="working" />
              ) : (
                <StateIcon state={states[i]!} size={17} />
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
                <Icon icon={CircleIcon} size={17} />
              </span>
            </span>
            <Wait width="140px" />
          </li>
        )}
      </ol>
    </>
  )
}
