import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, PencilEdit02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { ReplyCard } from '@shared/reply-cards'
import { DEFAULT_SETTINGS, questionLayoutOf } from '@shared/settings'
import { prefersReducedMotionDom } from '@renderer/components/control/motion'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  glideAskRows,
  handleAskKeyDown,
  useRevealTiledStart,
  useStepTransition,
  useStickyThreadItem,
} from '../entries/ask-card-hooks'
import {
  AskFooter,
  AskHeader,
  AskKeysHint,
  AskNewLineHint,
  AskOptionRow,
  AskOwnRow,
  AskReviewList,
} from '../entries/ask-card-ui'
import { useCard } from './card-context'
import { CardText, Icon, Wait, WaitRows } from './parts'
import { readQuestions } from './readers'

const AUTO_ADVANCE_MS = 260

/**
 * Several questions in a reply, following `thread.questionLayout` (`steps` one at a time by
 * default, or `all` as compact chips). Suggestions are picked in advance and open questions are
 * left to the agent.
 */
export function Ask({ card, onFold }: { card: ReplyCard; onFold?: () => void }) {
  const { t } = useTranslation('session')
  const { sessionId, memory, remember, send } = useCard()
  const questions = readQuestions(card)
  const count = questions.length
  const layout = useSettingsStore((s) => questionLayoutOf(s.settings.thread.questionLayout))
  const guided = useSettingsStore(
    (s) => s.settings.thread.guidedQuestions ?? DEFAULT_SETTINGS.thread.guidedQuestions,
  )
  const isAll = layout === 'all'
  const interactive = sessionId !== null && card.done

  const [step, setStep] = useState(0)
  const [seen, setSeen] = useState(0)
  const [reviewState, setReviewState] = useState(false)
  const [writing, setWriting] = useState<ReadonlySet<number>>(new Set())
  const [typing, setTyping] = useState(false)

  const cardRef = useRef<HTMLDivElement>(null)
  const clipRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refocusRef = useRef<'step' | 'edit' | false>(false)

  const clearAdvanceTimer = () => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = null
    }
  }
  useEffect(() => clearAdvanceTimer, [])

  const safeStep = count > 0 ? Math.min(step, count - 1) : 0
  const review = !isAll && guided && count > 1 && reviewState && card.done

  useStickyThreadItem(isAll && card.done && sessionId !== null, cardRef)
  useRevealTiledStart(isAll && card.done && count > 1, cardRef)
  const captureStep = useStepTransition(
    clipRef,
    bodyRef,
    isAll ? 'all' : review ? 'review' : String(safeStep),
  )

  const pickedOf = (i: number) => memory.picked?.[i] ?? questions[i]?.suggested ?? []
  const rawTypedOf = (i: number) => memory.typed?.[i] ?? ''
  const typedOf = (i: number) => rawTypedOf(i).trim()

  const answers = questions.map((question, i) => {
    const picked = pickedOf(i)
    return [...question.options.filter((option) => picked.includes(option)), typedOf(i)].filter(
      Boolean,
    )
  })
  const givenOf = (i: number) => (answers[i]?.length ?? 0) > 0
  const answeredTotal = answers.filter((answer) => answer.length > 0).length
  const open = count - answeredTotal

  const stopWriting = (i: number) => {
    setWriting((old) => {
      if (!old.has(i)) return old
      const next = new Set(old)
      next.delete(i)
      return next
    })
  }

  const moveStep = (
    dir: number,
    nextStep: number,
    nextReview: boolean,
    mode: 'step' | 'edit' = 'step',
  ) => {
    clearAdvanceTimer()
    setTyping(false)
    if (!isAll) captureStep(dir)
    refocusRef.current = mode
    const clamped = count > 0 ? Math.min(Math.max(nextStep, 0), count - 1) : 0
    setStep(clamped)
    setSeen((prev) => Math.max(prev, clamped))
    setReviewState(nextReview)
  }

  useEffect(() => {
    const mode = refocusRef.current
    if (!mode || isAll) return
    refocusRef.current = false
    const cardEl = cardRef.current
    if (!cardEl) return
    const q = questions[safeStep]
    if (
      mode === 'edit' &&
      q &&
      (q.options.length === 0 || (memory.typed?.[safeStep]?.trim() ?? '') !== '')
    ) {
      cardEl.querySelector<HTMLElement>('[data-ask-own]')?.focus({ preventScroll: true })
      return
    }
    if (q && q.options.length === 0) {
      cardEl.querySelector<HTMLElement>('[data-ask-own]')?.focus({ preventScroll: true })
      return
    }
    cardEl.focus({ preventScroll: true })
  }, [safeStep, review, isAll, questions, memory.typed])

  const submit = () => {
    if (!interactive) return
    clearAdvanceTimer()
    const said = answers.map(
      (answer) => answer.join(t('cards.listSeparator')) || t('cards.ask.youDecide'),
    )
    send(questions.map(({ text }, i) => `${text} ${said[i]!}`).join('\n'), said.join(' · '))
  }

  const goStep = (target: number, mode: 'step' | 'edit' = 'step') => {
    if (!card.done || count === 0) return
    const dir = review ? -1 : Math.sign(target - safeStep) || 1
    moveStep(dir, target, false, mode)
  }

  const goForward = () => {
    if (!card.done || count === 0) return
    if (safeStep < count - 1) {
      moveStep(1, safeStep + 1, false)
    } else if (guided && count > 1) {
      moveStep(1, safeStep, true)
    } else {
      submit()
    }
  }

  const goBack = () => {
    if (!card.done || count === 0) return
    if (review) moveStep(-1, count - 1, false)
    else if (safeStep > 0) moveStep(-1, safeStep - 1, false)
  }

  const press = (i: number, option: string) => {
    if (!interactive) return
    clearAdvanceTimer()
    const q = questions[i]!
    const picked = pickedOf(i)
    const on = picked.includes(option)
    if (q.many) {
      const next = on ? picked.filter((other) => other !== option) : [...picked, option]
      remember({ picked: { ...memory.picked, [i]: next } })
      return
    }
    const next = on ? [] : [option]
    stopWriting(i)
    remember({
      picked: { ...memory.picked, [i]: next },
      ...(rawTypedOf(i) ? { typed: { ...memory.typed, [i]: '' } } : {}),
    })
    if (!isAll && guided && count > 1 && !on) {
      const delay = prefersReducedMotionDom() ? 0 : AUTO_ADVANCE_MS
      advanceTimerRef.current = setTimeout(() => {
        advanceTimerRef.current = null
        if (i < count - 1) moveStep(1, i + 1, false)
        else moveStep(1, i, true)
      }, delay)
    }
  }

  const typeOwn = (i: number, text: string) => {
    if (!interactive) return
    clearAdvanceTimer()
    const q = questions[i]!
    if (!q.many && text.trim() !== '') {
      remember({
        picked: { ...memory.picked, [i]: [] },
        typed: { ...memory.typed, [i]: text },
      })
    } else {
      remember({ typed: { ...memory.typed, [i]: text } })
    }
  }

  const currentQuestion = questions[safeStep]
  const last = safeStep === count - 1
  const finishes = count <= 1 || (last && !guided)

  const hint = ((): ReactNode => {
    if (review) return null
    if (typing) return <AskNewLineHint />
    if (isAll) {
      if (card.done && open > 0) return t('cards.ask.open', { count: open })
      if (card.set.note) return <CardText>{card.set.note}</CardText>
      if (questions.some(({ suggested }) => suggested.length > 0)) return t('cards.ask.suggested')
      return null
    }
    if (!card.done || !currentQuestion) return null
    const picked = pickedOf(safeStep)
    const typed = typedOf(safeStep)
    const pickedCount = picked.length + (typed ? 1 : 0)
    const matchesSuggested =
      currentQuestion.suggested.length > 0 &&
      typed === '' &&
      picked.length === currentQuestion.suggested.length &&
      currentQuestion.suggested.every((s) => picked.includes(s))
    if (matchesSuggested) {
      return card.set.note ? <CardText>{card.set.note}</CardText> : t('cards.ask.suggested')
    }
    if (currentQuestion.many && pickedCount > 0) {
      return t('question.selected', { count: pickedCount })
    }
    if (count > 1 && last && !guided && open > 0) {
      return t('cards.ask.open', { count: open })
    }
    if (card.set.note) return <CardText>{card.set.note}</CardText>
    if (currentQuestion.options.length === 0) return null
    return (
      <AskKeysHint
        maxKey={currentQuestion.options.length + (sessionId !== null ? 1 : 0)}
        showNavigate={count > 1}
      />
    )
  })()

  const primaryIsSubmit = isAll || review || finishes
  const primaryDisabled = !interactive || (!primaryIsSubmit && !givenOf(safeStep))
  const primaryLabel = primaryIsSubmit
    ? (card.set.submit ?? t('cards.ask.submit'))
    : last
      ? t('question.reviewAction')
      : t('question.next')
  const onPrimary = () => {
    if (primaryDisabled) return
    if (primaryIsSubmit) submit()
    else goForward()
  }

  const headWho = review ? (
    t('cards.ask.reviewHeader')
  ) : card.set.title ? (
    <CardText>{card.set.title}</CardText>
  ) : card.done ? null : (
    <Wait width="180px" />
  )

  const foldButton = onFold ? (
    <button type="button" className="rc-more" aria-expanded onClick={onFold}>
      {t('cards.less')}
      <Icon icon={ArrowDown01Icon} size={13} />
    </button>
  ) : undefined

  const headingId = useId()

  return (
    <div
      ref={cardRef}
      className={cn('ks-ask', isAll && 'ks-ask--all')}
      tabIndex={sessionId !== null ? -1 : undefined}
      onKeyDown={(e) => {
        if (!interactive || !currentQuestion) return
        handleAskKeyDown(e, {
          busy: false,
          all: isAll,
          count,
          step: safeStep,
          review,
          optionCount: currentQuestion.options.length,
          hasOwn: currentQuestion.options.length > 0,
          canPrimary: !primaryDisabled,
          cardRef,
          onPrimary,
          onPickOption: (choice) => {
            const option = currentQuestion.options[choice]
            if (option !== undefined) press(safeStep, option)
          },
          onGo: (target) => goStep(target),
          onLeaveReview: goBack,
          onEditFromReview: (target) => goStep(target, 'edit'),
        })
      }}
    >
      {(headWho !== null || count > 1 || foldButton) && (
        <AskHeader
          who={headWho}
          count={count}
          all={isAll}
          answered={answeredTotal}
          step={safeStep}
          review={review}
          disabled={!card.done}
          segments={questions.map((q, i) => ({
            title: q.text,
            given: givenOf(i) && i <= seen,
          }))}
          onGo={(target) => goStep(target)}
          trailing={foldButton}
        />
      )}

      <div ref={clipRef} className="ks-ask__clip">
        <div ref={bodyRef} className="ks-ask__body">
          {isAll ? (
            <>
              {questions.map((question, i) => (
                <section key={i} className="ks-ask__q">
                  <h3 className="ks-ask__title" dir="auto">
                    <CardText>{question.text}</CardText>
                    {question.many && <small>{t('cards.ask.many')}</small>}
                  </h3>
                  {question.detail && (
                    <p className="ks-ask__detail" dir="auto">
                      <CardText>{question.detail}</CardText>
                    </p>
                  )}
                  <div
                    className="ks-ask__chips"
                    role={question.many ? 'group' : 'radiogroup'}
                    aria-label={question.text}
                  >
                    {question.options.map((option, choice) => {
                      const checked = pickedOf(i).includes(option)
                      return (
                        <button
                          key={`${choice}:${option}`}
                          type="button"
                          className="ks-ask__chip"
                          role={question.many ? 'checkbox' : 'radio'}
                          aria-checked={checked}
                          disabled={!interactive}
                          onClick={() => press(i, option)}
                        >
                          <span className="ks-ask__chip-check" aria-hidden="true">
                            <HugeiconsIcon
                              icon={Tick02Icon}
                              size={14}
                              strokeWidth={2.4}
                              aria-hidden
                            />
                          </span>
                          <span className="ks-ask__chip-text">{option}</span>
                        </button>
                      )
                    })}
                    {interactive &&
                      (writing.has(i) || typedOf(i) ? (
                        <input
                          className="ks-ask__chip"
                          autoFocus={writing.has(i)}
                          value={rawTypedOf(i)}
                          placeholder={t('cards.ask.write')}
                          aria-label={question.text}
                          onChange={(event) => typeOwn(i, event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              stopWriting(i)
                              if (rawTypedOf(i)) typeOwn(i, '')
                            }
                          }}
                        />
                      ) : (
                        <button
                          type="button"
                          className="ks-ask__chip ks-ask__chip--other"
                          onClick={() => {
                            if (!question.many) remember({ picked: { ...memory.picked, [i]: [] } })
                            setWriting((old) => new Set(old).add(i))
                          }}
                        >
                          <HugeiconsIcon
                            icon={PencilEdit02Icon}
                            size={14}
                            strokeWidth={1.9}
                            aria-hidden
                          />
                          {t('cards.ask.other')}
                        </button>
                      ))}
                  </div>
                </section>
              ))}
              {!card.done &&
                Array.from({ length: Math.max(0, 3 - count) }, (_, i) => (
                  <section key={`wait-${i}`} className="ks-ask__q">
                    <WaitRows count={1} height={53} />
                  </section>
                ))}
            </>
          ) : review ? (
            <AskReviewList
              disabled={!interactive}
              items={questions.map((q, i) => ({
                question: <CardText>{q.text}</CardText>,
                answer: givenOf(i) ? answers[i]!.join(t('cards.listSeparator')) : null,
              }))}
              onEdit={(target) => goStep(target, 'edit')}
            />
          ) : currentQuestion ? (
            <>
              <h3 id={headingId} className="ks-ask__title" dir="auto">
                <CardText>{currentQuestion.text}</CardText>
                {currentQuestion.many && <small>{t('cards.ask.many')}</small>}
              </h3>
              {currentQuestion.detail && (
                <p className="ks-ask__detail" dir="auto">
                  <CardText>{currentQuestion.detail}</CardText>
                </p>
              )}
              <div
                ref={glideAskRows}
                className="ks-ask__rows"
                data-many={currentQuestion.many ? '' : undefined}
                role={currentQuestion.many ? 'group' : 'radiogroup'}
                aria-labelledby={headingId}
              >
                {currentQuestion.options.map((option, choice) => (
                  <AskOptionRow
                    key={`${choice}:${option}`}
                    label={<CardText>{option}</CardText>}
                    tag={
                      currentQuestion.suggested.includes(option)
                        ? t('cards.ask.suggestedTag')
                        : undefined
                    }
                    many={currentQuestion.many}
                    checked={pickedOf(safeStep).includes(option)}
                    keyNumber={choice + 1}
                    disabled={!interactive}
                    onClick={() => press(safeStep, option)}
                  />
                ))}
                {sessionId !== null && (
                  <AskOwnRow
                    key={safeStep}
                    value={rawTypedOf(safeStep)}
                    placeholder={
                      currentQuestion.options.length === 0
                        ? t('question.otherPlaceholder')
                        : currentQuestion.many
                          ? t('question.otherMany')
                          : t('question.otherOne')
                    }
                    ariaLabel={currentQuestion.text}
                    only={currentQuestion.options.length === 0}
                    keyNumber={
                      currentQuestion.options.length === 0
                        ? undefined
                        : currentQuestion.options.length + 1
                    }
                    disabled={!interactive}
                    onChange={(text) => typeOwn(safeStep, text)}
                    onTypingChange={setTyping}
                  />
                )}
              </div>
            </>
          ) : (
            <WaitRows count={3} height={42} />
          )}
        </div>
      </div>

      {sessionId !== null && (
        <AskFooter
          back={
            !isAll && count > 1 && (review || safeStep > 0)
              ? { label: t('question.previous'), onClick: goBack, disabled: !card.done }
              : undefined
          }
          hint={hint}
          ghost={
            !isAll && !review && count > 1 && !last
              ? { label: t('cards.ask.useRest'), onClick: submit, disabled: !interactive }
              : undefined
          }
          primary={{
            label: primaryLabel,
            onClick: onPrimary,
            disabled: primaryDisabled,
          }}
        />
      )}
    </div>
  )
}
