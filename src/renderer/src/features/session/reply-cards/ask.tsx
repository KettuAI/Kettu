import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReplyCard } from '@shared/reply-cards'
import { useCard } from './card-context'
import { CardButton, CardFooter, CardText, WaitRows } from './parts'
import { readQuestions } from './readers'

/** Several questions answered in one go. One left open is the agent's to decide. */
export function Ask({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { sessionId, memory, remember, send } = useCard()
  const questions = readQuestions(card)
  // The questions whose own answer is being written, though still empty.
  const [writing, setWriting] = useState<ReadonlySet<number>>(new Set())
  const pickedOf = (i: number) => memory.picked?.[i] ?? questions[i]!.suggested
  const typedOf = (i: number) => memory.typed?.[i]?.trim() ?? ''
  const pick = (i: number, options: readonly string[]) =>
    remember({ picked: { ...memory.picked, [i]: options } })
  const type = (i: number, text: string) => remember({ typed: { ...memory.typed, [i]: text } })
  const stopWriting = (i: number) => {
    setWriting((old) => new Set([...old].filter((other) => other !== i)))
    if (memory.typed?.[i]) type(i, '')
  }
  const press = (i: number, option: string) => {
    const picked = pickedOf(i)
    const on = picked.includes(option)
    if (questions[i]!.many) {
      pick(i, on ? picked.filter((other) => other !== option) : [...picked, option])
    } else {
      pick(i, on ? [] : [option])
      stopWriting(i)
    }
  }
  const answers = questions.map((question, i) => {
    const picked = pickedOf(i)
    return [...question.options.filter((option) => picked.includes(option)), typedOf(i)].filter(
      Boolean,
    )
  })
  const open = answers.filter((answer) => answer.length === 0).length
  const submit = () => {
    const said = answers.map(
      (answer) => answer.join(t('cards.listSeparator')) || t('cards.ask.youDecide'),
    )
    send(questions.map(({ text }, i) => `${text} ${said[i]!}`).join('\n'), said.join(' · '))
  }
  return (
    <>
      <div className="rc-questions">
        {questions.map((question, i) => (
          <fieldset key={i} disabled={!card.done || sessionId === null}>
            <legend>
              <CardText>{question.text}</CardText>
              {question.many && <small>{t('cards.ask.many')}</small>}
            </legend>
            {question.detail && (
              <p>
                <CardText>{question.detail}</CardText>
              </p>
            )}
            <div>
              {question.options.map((option) => (
                <button
                  key={option}
                  type="button"
                  className="rc-chip"
                  role={question.many ? 'checkbox' : 'radio'}
                  aria-checked={pickedOf(i).includes(option)}
                  onClick={() => press(i, option)}
                >
                  {option}
                </button>
              ))}
              {sessionId !== null &&
                card.done &&
                (writing.has(i) || typedOf(i) ? (
                  <input
                    className="rc-chip"
                    // Opened by a press, so the caret belongs in it.
                    autoFocus={writing.has(i)}
                    value={memory.typed?.[i] ?? ''}
                    placeholder={t('cards.ask.write')}
                    aria-label={question.text}
                    onChange={(event) => type(i, event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') stopWriting(i)
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="rc-chip"
                    data-other=""
                    onClick={() => {
                      if (!question.many) pick(i, [])
                      setWriting((old) => new Set(old).add(i))
                    }}
                  >
                    {t('cards.ask.other')}
                  </button>
                ))}
            </div>
          </fieldset>
        ))}
        {!card.done &&
          Array.from({ length: Math.max(0, 3 - questions.length) }, (_, i) => (
            <fieldset key={`wait-${i}`}>
              <WaitRows count={1} height={58} />
            </fieldset>
          ))}
      </div>
      {sessionId !== null && (
        <CardFooter
          hint={
            card.done && open > 0
              ? t('cards.ask.open', { count: open })
              : (card.set.note ??
                (questions.some(({ suggested }) => suggested.length > 0)
                  ? t('cards.ask.suggested')
                  : ''))
          }
        >
          <CardButton disabled={!card.done} onClick={submit}>
            {card.set.submit ?? t('cards.ask.submit')}
          </CardButton>
        </CardFooter>
      )}
    </>
  )
}
