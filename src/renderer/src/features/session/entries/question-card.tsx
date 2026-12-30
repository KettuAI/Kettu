import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import { SquareLock02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { restoreQuestionCardDraft } from '@shared/card-drafts'
import {
  advance,
  answeredCount,
  choose,
  goReview,
  goTo,
  isAnswered,
  leaveReview,
  skipQuestion,
  startQuestions,
  toAnswers,
  typeText,
  type QuestionDraft,
  type QuestionState,
} from '@shared/question-state'
import { splitRecommended } from '@shared/recommended'
import { DEFAULT_SETTINGS, questionLayoutOf } from '@shared/settings'
import type {
  AgentId,
  AnsweredQuestion,
  PendingQuestion,
  PermissionOption,
  ToolEntry,
} from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { prefersReducedMotionDom } from '@renderer/components/control/motion'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import { clearCardDraft, flushDraft, readCardDraft, writeCardDraft } from '../composer/drafts'
import {
  glideAskRows,
  handleAskKeyDown,
  useRevealTiledStart,
  useStepTransition,
  useStickyThreadItem,
} from './ask-card-hooks'
import {
  AskErrorBanner,
  AskFooter,
  AskHeader,
  AskKeysHint,
  AskNewLineHint,
  AskOptionRow,
  AskOwnRow,
  AskReviewList,
} from './ask-card-ui'
import { useChoiceCard } from './choice-card'
import { codeSpans, respondToPermission, respondToQuestions } from './helpers'
import { QuestionText } from './question-text'
import { splitQuestion } from './split-question'
import { useAnswering } from './use-answering'

const AUTO_ADVANCE_MS = 260

/** An option's name as plain words; a card's rows set no code. */
const plainName = (name: string): string =>
  codeSpans(name)
    .map((part) => part.text)
    .join('')

export interface QuestionCardProps {
  ref: Ref<HTMLDivElement>
  sessionId: string
  entry: ToolEntry
  agentName: string
  className?: string
  agentIdOverride?: AgentId | null
  hostIdOverride?: string | null
  respondSessionId?: string
}

/**
 * An agent's questions: one question at a time by default, or all at once when chosen in Settings.
 * Single-question asks omit progress and Previous; nothing is sent until submitted.
 */
export function QuestionCard({
  ref,
  sessionId,
  entry,
  agentName: agent,
  className,
  agentIdOverride,
  hostIdOverride,
  respondSessionId,
}: QuestionCardProps) {
  const { t } = useTranslation('session')
  const { botName, mark } = useChoiceCard(
    sessionId,
    agentIdOverride !== undefined
      ? { agentId: agentIdOverride, hostId: hostIdOverride }
      : undefined,
  )
  const agentName = botName ?? agent
  const permission = entry.permission!
  const questions = permission.questions!
  const count = questions.length
  const layout = useSettingsStore((s) => questionLayoutOf(s.settings.thread.questionLayout))
  const guided = useSettingsStore(
    (s) => s.settings.thread.guidedQuestions ?? DEFAULT_SETTINGS.thread.guidedQuestions,
  )
  const isAll = layout === 'all' && count > 1
  const targetSessionId = respondSessionId ?? sessionId
  const secretIndices = useMemo(
    () => new Set(questions.flatMap((q, index) => (q.secret ? [index] : []))),
    [questions],
  )
  const [state, setState] = useState<QuestionState>(() =>
    restoreQuestionCardDraft(
      readCardDraft(targetSessionId, permission.requestId, secretIndices),
      count,
    ),
  )
  const touchedRef = useRef(false)
  const submittedRef = useRef(false)
  const updateState = (next: QuestionState | ((s: QuestionState) => QuestionState)) => {
    touchedRef.current = true
    setState(next)
  }
  useEffect(() => {
    if (!touchedRef.current || submittedRef.current) return
    writeCardDraft(
      targetSessionId,
      permission.requestId,
      { kind: 'question', ...state },
      secretIndices,
    )
  }, [targetSessionId, permission.requestId, state, secretIndices])
  useEffect(() => () => flushDraft(targetSessionId), [targetSessionId])

  if (!guided && state.review) setState(leaveReview)
  const review = !isAll && guided && count > 1 && state.review

  const { answering, error, away, send } = useAnswering(sessionId, targetSessionId)
  const cardRef = useRef<HTMLDivElement>(null)
  const clipRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const advanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [typing, setTyping] = useState(false)
  const busy = away || answering !== null

  const clearAdvanceTimer = () => {
    if (advanceTimerRef.current !== null) {
      clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = null
    }
  }
  useEffect(() => clearAdvanceTimer, [])

  useStickyThreadItem(isAll, cardRef)
  useRevealTiledStart(isAll, cardRef)
  const captureStep = useStepTransition(
    clipRef,
    bodyRef,
    isAll ? 'all' : review ? 'review' : String(state.step),
  )

  const submit = async (from: QuestionState) => {
    if (busy) return
    clearAdvanceTimer()
    const focused = !!cardRef.current?.contains(document.activeElement)
    const sent = await send('submit', () =>
      respondToQuestions(targetSessionId, permission.requestId, toAnswers(from)),
    )
    if (sent) {
      submittedRef.current = true
      clearCardDraft(targetSessionId, permission.requestId)
      if (focused) emitAppEvent({ kind: 'focus-composer' })
    }
  }

  const refocusRef = useRef<'step' | 'edit' | false>(false)
  const moveStep = (
    dir: number,
    next: QuestionState | ((s: QuestionState) => QuestionState),
    mode: 'step' | 'edit' = 'step',
  ) => {
    clearAdvanceTimer()
    setTyping(false)
    if (!isAll) captureStep(dir)
    refocusRef.current = mode
    updateState(next)
  }

  useEffect(() => {
    const mode = refocusRef.current
    if (!mode || isAll) return
    refocusRef.current = false
    const card = cardRef.current
    if (!card) return
    const asked = questions[state.step]
    const draft = state.drafts[state.step]
    const hasInput = !review && asked && (asked.allowsText || asked.options.length === 0)
    if (mode === 'edit') {
      const isOwn = draft ? draft.text.trim() !== '' : false
      if (hasInput && (asked.options.length === 0 || isOwn)) {
        card.querySelector<HTMLElement>('[data-ask-own]')?.focus({ preventScroll: true })
        return
      }
    }
    if (hasInput && asked.options.length === 0) {
      card.querySelector<HTMLElement>('[data-ask-own]')?.focus({ preventScroll: true })
      return
    }
    card.focus({ preventScroll: true })
  }, [state.step, review, isAll, questions, state.drafts])

  const given = answeredCount(state)
  const question = questions[state.step]!
  const draft = state.drafts[state.step]!
  const takesText = question.allowsText || question.options.length === 0
  const last = state.step === count - 1
  const finishes = count === 1 || (last && !guided)

  const goStep = (target: number, mode: 'step' | 'edit' = 'step') => {
    if (busy) return
    const dir = review ? -1 : Math.sign(target - state.step) || 1
    moveStep(dir, (s) => goTo(s, target), mode)
  }

  const goForward = () => {
    if (busy) return
    if (finishes) {
      void submit(state)
      return
    }
    moveStep(1, (s) => (last ? goReview(s) : advance(s, guided)))
  }

  const goBack = () => {
    if (busy) return
    if (review) moveStep(-1, leaveReview)
    else if (state.step > 0) moveStep(-1, (s) => goTo(s, s.step - 1))
  }

  const handleChoose = (questionIndex: number, choice: number) => {
    if (busy) return
    clearAdvanceTimer()
    const target = questions[questionIndex]!
    const wasPicked = state.drafts[questionIndex]?.choices.includes(choice) ?? false
    updateState((s) => choose(s, target, choice, questionIndex))
    if (!isAll && guided && count > 1 && !target.multiSelect && !wasPicked) {
      const delay = prefersReducedMotionDom() ? 0 : AUTO_ADVANCE_MS
      advanceTimerRef.current = setTimeout(() => {
        advanceTimerRef.current = null
        moveStep(1, (s) => advance(s, true))
      }, delay)
    }
  }

  const handleType = (questionIndex: number, text: string) => {
    if (busy) return
    clearAdvanceTimer()
    updateState((s) => typeText(s, questions[questionIndex]!, text, questionIndex))
  }

  const handleSkipCurrent = () => {
    if (busy) return
    const next = skipQuestion(state, guided && count > 1)
    if (finishes) void submit(next)
    else moveStep(1, next)
  }

  const answerTextOf = (index: number): string | null => {
    const d = state.drafts[index]
    const asked = questions[index]
    if (!d || !asked || !isAnswered(d)) return null
    const words = d.choices.map((c) => {
      const raw = asked.options[c]?.label ?? ''
      return splitRecommended(raw).label
    })
    if (d.text.trim()) words.push(d.text.trim())
    return words.filter(Boolean).join(t('question.separator'))
  }

  const hint = ((): ReactNode => {
    if (busy || review) return null
    if (typing) return <AskNewLineHint />
    const open = count - given
    if (isAll) {
      if (open === count) return t('question.roundHint')
      if (open > 0) return t('question.openCanSubmit', { count: open })
      return null
    }
    const picked = draft.choices.length + (draft.text.trim() ? 1 : 0)
    if (question.multiSelect && picked > 0) {
      return t('question.selected', { count: picked })
    }
    const openOthers = state.drafts.filter((d, i) => i !== state.step && !isAnswered(d)).length
    if (count > 1 && last && !guided && isAnswered(draft) && openOthers > 0) {
      return t('question.openCanSubmit', { count: openOthers })
    }
    if (question.options.length === 0) return null
    return (
      <AskKeysHint
        maxKey={question.options.length + (takesText ? 1 : 0)}
        showNavigate={count > 1}
      />
    )
  })()

  const backAction =
    !isAll && count > 1 && (review || state.step > 0)
      ? { label: t('question.previous'), onClick: goBack, disabled: busy }
      : undefined

  const ghostAction = isAll
    ? {
        label: t('question.skipAll'),
        onClick: () => void submit(startQuestions(count)),
        disabled: busy,
      }
    : review
      ? undefined
      : finishes && !isAnswered(draft) && given > 0
        ? undefined
        : {
            label: t(finishes && given === 0 && count > 1 ? 'question.skipAll' : 'question.skip'),
            onClick: handleSkipCurrent,
            disabled: busy,
          }

  const primaryDisabled =
    busy || (isAll ? given === 0 : review ? false : finishes ? given === 0 : !isAnswered(draft))

  const primaryLabel = isAll
    ? t('question.submit')
    : review
      ? t(given > 0 ? 'question.submit' : 'question.skipAll')
      : finishes
        ? t('question.submit')
        : last
          ? t('question.reviewAction')
          : t('question.next')

  const onPrimary = () => {
    if (primaryDisabled) return
    if (isAll || review || finishes) void submit(state)
    else goForward()
  }

  return (
    <div
      ref={ref}
      data-entry-id={entry.id}
      data-search-body=""
      className={cn('min-w-0', className)}
    >
      <div
        ref={cardRef}
        className={cn('ks-ask', isAll && 'ks-ask--all')}
        tabIndex={-1}
        data-busy={busy ? '' : undefined}
        onKeyDown={(e) =>
          handleAskKeyDown(e, {
            busy,
            all: isAll,
            count,
            step: state.step,
            review,
            optionCount: question.options.length,
            hasOwn: takesText && question.options.length > 0,
            canPrimary: !primaryDisabled,
            cardRef,
            onPrimary,
            onPickOption: (choice) => handleChoose(state.step, choice),
            onGo: (target) => goStep(target),
            onLeaveReview: goBack,
            onEditFromReview: (target) => goStep(target, 'edit'),
          })
        }
      >
        <AskHeader
          mark={mark}
          who={
            review
              ? t('question.reviewHeader', { agent: agentName })
              : t('question.wantsToAsk', { agent: agentName })
          }
          count={count}
          all={isAll}
          answered={given}
          step={state.step}
          review={review}
          disabled={busy}
          segments={questions.map((asked, i) => ({
            title: splitQuestion(asked.question).title,
            given: isAnswered(state.drafts[i]!),
          }))}
          onGo={(target) => goStep(target)}
        />

        <div ref={clipRef} className="ks-ask__clip">
          <div ref={bodyRef} className="ks-ask__body">
            {isAll ? (
              questions.map((asked, index) => (
                <section key={index} className="ks-ask__q">
                  <QuestionBlock
                    question={asked}
                    draft={state.drafts[index]!}
                    all
                    disabled={busy}
                    onChoose={(choice) => handleChoose(index, choice)}
                    onType={(text) => handleType(index, text)}
                    onTypingChange={setTyping}
                  />
                </section>
              ))
            ) : review ? (
              <AskReviewList
                disabled={busy}
                items={questions.map((asked, i) => ({
                  question: splitQuestion(asked.question).title,
                  answer: asked.secret ? null : answerTextOf(i),
                  secret: asked.secret && isAnswered(state.drafts[i]!),
                }))}
                onEdit={(index) => goStep(index, 'edit')}
              />
            ) : (
              <QuestionBlock
                key={state.step}
                question={question}
                draft={draft}
                all={false}
                disabled={busy}
                onChoose={(choice) => handleChoose(state.step, choice)}
                onType={(text) => handleType(state.step, text)}
                onTypingChange={setTyping}
              />
            )}
          </div>
        </div>

        <AskErrorBanner error={error} />

        <AskFooter
          back={backAction}
          hint={hint}
          ghost={ghostAction}
          primary={{
            label: primaryLabel,
            onClick: onPrimary,
            disabled: primaryDisabled,
            busy,
            answerEnter: true,
          }}
        />
      </div>
    </div>
  )
}

function QuestionBlock({
  question,
  draft,
  all,
  disabled,
  onChoose,
  onType,
  onTypingChange,
}: {
  question: PendingQuestion
  draft: QuestionDraft
  all: boolean
  disabled: boolean
  onChoose: (choice: number) => void
  onType: (text: string) => void
  onTypingChange: (typing: boolean) => void
}) {
  const { t } = useTranslation('session')
  const headingId = useId()
  const { title, body } = splitQuestion(question.question)
  const takesText = question.allowsText || question.options.length === 0
  const onlyText = question.options.length === 0
  const placeholder = onlyText
    ? t('question.otherPlaceholder')
    : question.multiSelect
      ? t('question.otherMany')
      : t('question.otherOne')

  return (
    <>
      <h3 id={headingId} className="ks-ask__title" dir="auto">
        {title}
        {question.multiSelect && <small>{t('question.many')}</small>}
      </h3>
      {body !== null && <QuestionText text={body} />}
      <div
        ref={glideAskRows}
        className="ks-ask__rows"
        data-many={question.multiSelect ? '' : undefined}
        role={question.multiSelect ? 'group' : 'radiogroup'}
        aria-labelledby={headingId}
      >
        {question.options.map((option, choice) => {
          const { label, recommended } = splitRecommended(option.label)
          return (
            <AskOptionRow
              key={choice}
              label={label}
              tag={recommended ? t('question.recommended') : undefined}
              description={option.description}
              many={question.multiSelect}
              checked={draft.choices.includes(choice)}
              keyNumber={all ? undefined : choice + 1}
              disabled={disabled}
              onClick={() => onChoose(choice)}
            />
          )
        })}
        {takesText && (
          <AskOwnRow
            value={draft.text}
            placeholder={placeholder}
            ariaLabel={`${title} ${placeholder}`}
            secret={question.secret}
            only={onlyText}
            keyNumber={all || onlyText ? undefined : question.options.length + 1}
            disabled={disabled}
            onChange={onType}
            onTypingChange={onTypingChange}
          />
        )}
      </div>
      {question.secret && <p className="ks-ask__tip">{t('question.secretHint')}</p>}
    </>
  )
}

/**
 * A question asked as a request for permission, whose options are its answers: the choices as the
 * card's rows, and the agent's answer that leaves it to the user's next message as Skip's place.
 */
export function OptionQuestionCard({
  ref,
  sessionId,
  entry,
  agentName: agent,
  className,
  agentIdOverride,
  hostIdOverride,
  respondSessionId,
}: QuestionCardProps) {
  const { t } = useTranslation('session')
  const { botName, mark } = useChoiceCard(
    sessionId,
    agentIdOverride !== undefined
      ? { agentId: agentIdOverride, hostId: hostIdOverride }
      : undefined,
  )
  const agentName = botName ?? agent
  const permission = entry.permission!
  const asking = splitQuestion(entry.question ?? '')
  const headingId = useId()
  const targetSessionId = respondSessionId ?? sessionId
  const choices = permission.options.filter(
    (o) => o.kind === 'allow_once' || o.kind === 'allow_always',
  )
  const [winner, setWinner] = useState<string | null>(() => {
    const saved = readCardDraft(targetSessionId, permission.requestId)
    return saved?.kind === 'option' && saved.winner && choices.some((o) => o.id === saved.winner)
      ? saved.winner
      : null
  })
  const touchedRef = useRef(false)
  const submittedRef = useRef(false)
  useEffect(() => {
    if (!touchedRef.current || submittedRef.current) return
    writeCardDraft(targetSessionId, permission.requestId, { kind: 'option', winner })
  }, [targetSessionId, permission.requestId, winner])
  useEffect(() => () => flushDraft(targetSessionId), [targetSessionId])
  const { answering, error, away, send } = useAnswering(sessionId, targetSessionId)
  const cardRef = useRef<HTMLDivElement>(null)
  const busy = away || answering !== null
  const elsewhere = permission.options.find((o) => !choices.includes(o)) ?? null

  const respond = async (option: PermissionOption | undefined) => {
    if (!option || busy) return
    const focused = !!cardRef.current?.contains(document.activeElement)
    const sent = await send(option.id, () =>
      respondToPermission(targetSessionId, permission.requestId, option.id),
    )
    if (sent) {
      submittedRef.current = true
      clearCardDraft(targetSessionId, permission.requestId)
      // The answer of the user's own goes on in the composer.
      if (focused || option === elsewhere) emitAppEvent({ kind: 'focus-composer' })
    }
  }

  const toggle = (index: number) => {
    const option = choices[index]
    if (!option || busy) return
    touchedRef.current = true
    setWinner((prev) => (prev === option.id ? null : option.id))
  }

  const selected = choices.find((o) => o.id === winner)

  return (
    <div
      ref={ref}
      data-entry-id={entry.id}
      data-search-body=""
      className={cn('min-w-0', className)}
    >
      <div
        ref={cardRef}
        className="ks-ask"
        tabIndex={-1}
        data-busy={busy ? '' : undefined}
        onKeyDown={(e) =>
          handleAskKeyDown(e, {
            busy,
            all: false,
            count: 1,
            step: 0,
            review: false,
            optionCount: choices.length,
            hasOwn: false,
            canPrimary: !busy && selected !== undefined,
            cardRef,
            onPrimary: () => void respond(selected),
            onPickOption: toggle,
            onGo: () => {},
            onLeaveReview: () => {},
            onEditFromReview: () => {},
          })
        }
      >
        <AskHeader
          mark={mark}
          who={t('question.wantsToAsk', { agent: agentName })}
          count={1}
          all={false}
          answered={selected ? 1 : 0}
        />

        <div className="ks-ask__clip">
          <div className="ks-ask__body">
            <h3 id={headingId} className="ks-ask__title" dir="auto">
              {asking.title}
            </h3>
            {asking.body !== null && <QuestionText text={asking.body} />}
            <div
              ref={glideAskRows}
              className="ks-ask__rows"
              role="radiogroup"
              aria-labelledby={headingId}
            >
              {choices.map((option, i) => {
                const { label, recommended } = splitRecommended(plainName(option.name))
                return (
                  <AskOptionRow
                    key={option.id}
                    label={label}
                    tag={recommended ? t('question.recommended') : undefined}
                    description={option.description}
                    many={false}
                    checked={winner === option.id}
                    keyNumber={i + 1}
                    disabled={busy}
                    onClick={() => toggle(i)}
                  />
                )
              })}
            </div>
          </div>
        </div>

        <AskErrorBanner error={error} />

        <AskFooter
          hint={
            busy || choices.length === 0 ? null : (
              <AskKeysHint maxKey={choices.length} showNavigate={false} />
            )
          }
          ghost={
            elsewhere
              ? {
                  label: plainName(elsewhere.name),
                  onClick: () => void respond(elsewhere),
                  disabled: busy,
                }
              : undefined
          }
          primary={{
            label: t('question.submit'),
            onClick: () => void respond(selected),
            disabled: busy || selected === undefined,
            busy,
            answerEnter: true,
          }}
        />
      </div>
    </div>
  )
}

export function CardError({ error }: { error: string | null }) {
  if (!error) return null
  return (
    <p role="alert" className="ks-card-error">
      {error}
    </p>
  )
}

function AnsweredQuestionText({ question }: { question: string }) {
  const { title, body } = splitQuestion(question)
  return (
    <>
      <span data-selectable="" data-search-body="">
        {title}
      </span>
      {body !== null && (
        <div data-search-body="" className="min-w-0">
          <QuestionText text={body} className="ks-question-text--answered" />
        </div>
      )}
    </>
  )
}

/** An ask once answered: questions on the left, answers on the right. */
export function AnsweredAsk({
  questions,
  device,
}: {
  questions: AnsweredQuestion[]
  device: string | null
}) {
  const { t } = useTranslation('session')
  const total = questions.length
  const given = questions.filter((q) => q.answered).length
  const heading =
    given === 0
      ? total === 1
        ? t('question.skippedSingle')
        : t('question.skippedAll', { count: total })
      : total === 1
        ? t('question.answeredSingle')
        : given === total
          ? t('question.answeredAll', { count: total })
          : t('question.answeredPart', { answered: given, total })

  return (
    <div className="ks-ask-done" data-kind={given > 0 ? 'done' : 'other'}>
      <h4 className="ks-ask-done__head">
        <HugeiconsIcon icon={Tick02Icon} size={15} strokeWidth={2.1} aria-hidden />
        <span>{heading}</span>
        {device && <span className="ks-ask-done__device">· {device}</span>}
      </h4>
      <dl className="ks-ask-done__list">
        {questions.map((asked, i) => (
          <Fragment key={i}>
            <dt dir="auto">
              <AnsweredQuestionText question={asked.question} />
            </dt>
            {asked.answer !== undefined ? (
              <dd data-selectable="" data-search-body="" dir="auto">
                {asked.answer}
              </dd>
            ) : asked.answered ? (
              <dd className="ks-ask-done__quiet">
                <HugeiconsIcon icon={SquareLock02Icon} size={13} strokeWidth={1.9} aria-hidden />
                {t('question.secret')}
              </dd>
            ) : (
              <dd className="ks-ask-done__quiet">{t('question.skipped')}</dd>
            )}
          </Fragment>
        ))}
      </dl>
    </div>
  )
}
