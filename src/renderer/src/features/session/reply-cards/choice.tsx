import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { namesOf, plainCell, type ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { CardButton, CardFooter, CardText, Icon, Pill, WaitRows } from './parts'

const manyOf = (card: ReplyCard) =>
  /^(?:many|multi|multiple|多选|yes|true)$/i.test(card.set.pick ?? '')

/** The options picked now: what the user pressed, else what the card starts with. */
function usePicked(card: ReplyCard): [string[], (next: string[]) => void] {
  const { memory, remember } = useCard()
  const names = card.rows.map((row) => row[0] ?? '')
  const picked =
    memory.picked?.options ??
    namesOf(card.set.checked ?? (manyOf(card) ? undefined : card.set.best), names)
  return [
    // In the card's order, whatever order they were pressed in.
    names.filter((name) => picked.includes(name)),
    (next) => remember({ picked: { options: next } }),
  ]
}

/** One of several ways, or some of them, for the user to pick. */
export function Choice({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { sessionId, send, width, measure } = useCard()
  const many = manyOf(card)
  const names = card.rows.map((row) => row[0] ?? '')
  const best = namesOf(card.set.best, names)
  const [picked, pick] = usePicked(card)
  const asideCap = Math.max(72, Math.min(140, Math.floor(width * 0.3)))
  // Allow clicking the selected radio option again to clear the choice, matching ui ask.
  const press = (name: string) =>
    pick(
      !many
        ? picked.includes(name)
          ? []
          : [name]
        : picked.includes(name)
          ? picked.filter((other) => other !== name)
          : [...picked, name],
    )
  const answer = picked.map(plainCell).join(t('cards.listSeparator'))
  return (
    <>
      <div className="rc-options" role={many ? 'group' : 'radiogroup'} aria-label={card.set.title}>
        {card.rows.map((row, i) => {
          const [name = '', why = '', cost = '', ...rest] = row
          const on = picked.includes(name)
          // A long third cell is more of the explanation, not a cost to set beside the name.
          const long = cost !== '' && measure(plainCell(cost), 12.5) > asideCap
          const extra = [why, long ? cost : '', ...rest].filter(Boolean).join(' · ')
          return (
            <button
              key={i}
              type="button"
              className="rc-option"
              role={many ? 'checkbox' : 'radio'}
              aria-checked={on}
              disabled={!card.done || sessionId === null}
              onClick={() => press(name)}
            >
              <span className={many ? 'rc-box' : 'rc-radio'} data-on={on || undefined}>
                {many && <Icon icon={Tick02Icon} size={11} />}
              </span>
              <span className="rc-option-text">
                <span className="rc-name">
                  <CardText>{name}</CardText>
                  {best.includes(name) && <Pill>{t('cards.suggested')}</Pill>}
                </span>
                {extra && (
                  <span className="rc-option-why">
                    <CardText>{extra}</CardText>
                  </span>
                )}
              </span>
              {!long && cost && (
                <span className="rc-aside">
                  <CardText>{cost}</CardText>
                </span>
              )}
            </button>
          )
        })}
        {!card.done &&
          Array.from({ length: Math.max(0, 3 - card.rows.length) }, (_, i) => (
            <div key={`wait-${i}`} className="rc-option" data-wait="">
              <WaitRows count={1} height={38} />
            </div>
          ))}
      </div>
      {sessionId !== null && (
        <CardFooter
          hint={card.set.note ? <CardText>{card.set.note}</CardText> : t('cards.choice.hint')}
        >
          <CardButton
            disabled={!card.done || picked.length === 0}
            onClick={() => send(answer, answer)}
          >
            {picked.length === 0
              ? t(many ? 'cards.choice.pickSome' : 'cards.choice.pickOne')
              : (card.set.submit ??
                (many
                  ? t('cards.choice.useMany', { count: picked.length })
                  : t('cards.choice.useOne', { option: answer })))}
          </CardButton>
        </CardFooter>
      )}
    </>
  )
}
