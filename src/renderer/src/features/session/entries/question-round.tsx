import { useEffect, useId, useMemo, useRef, useState, type ComponentProps } from 'react'
import { useTranslation } from 'react-i18next'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { restoreQuestionCardDraft } from '@shared/card-drafts'
import type { PendingQuestion } from '@shared/thread'
import { splitRecommended } from '@shared/recommended'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import { ExperimentCard } from '@renderer/components/affect/experiment-card'
import { rowGlide } from '@renderer/lib/row-glide'
import { cn } from '@renderer/lib/utils'
import { useSettingsStore } from '@renderer/stores/settings'
import { clearCardDraft, flushDraft, readCardDraft, writeCardDraft } from '../composer/drafts'
import { hintOf, useChoiceCard } from './choice-card'
import { respondToQuestions } from './helpers'
import { CardError, QuestionCard } from './question-card'
import {
  choose,
  isAnswered,
  startQuestions,
  toAnswers,
  typeText,
  withDraft,
  type QuestionDraft,
} from './question-state'
import { QuestionText } from './question-text'
import { splitQuestion } from './split-question'
import { useAnswering } from './use-answering'

type QuestionCardProps = ComponentProps<typeof QuestionCard>

const glideAnswers = rowGlide('.ui-xcc__row', '[aria-checked="true"], [data-picked]')

/** An agent's questions: a round shown whole, or one question after the other. */
export function AskCard(props: QuestionCardProps) {
  const permission = props.entry.permission!
  // Asked for in Settings, one question leads to the next and a review ends them.
  const guided = useSettingsStore(
    (s) => s.settings.thread.guidedQuestions ?? DEFAULT_SETTINGS.thread.guidedQuestions,
  )
  const stepped = guided && permission.questions!.length > 1
  return permission.questionsTogether && !stepped ? (
    <QuestionRoundCard {...props} />
  ) : (
    <QuestionCard {...props} />
  )
}

/** All the questions of a round in one card, each with its answers, sent together. */
function QuestionRoundCard({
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
  const { botName, ...shared } = useChoiceCard(
    sessionId,
    agentIdOverride !== undefined
      ? { agentId: agentIdOverride, hostId: hostIdOverride }
      : undefined,
  )
  const agentName = botName ?? agent
  const permission = entry.permission!
  const questions = permission.questions!
  const count = questions.length
  const targetSessionId = respondSessionId ?? sessionId
  const secretIndices = useMemo(
    () => new Set(questions.flatMap((q, index) => (q.secret ? [index] : []))),
    [questions],
  )
  const [state, setState] = useState(() =>
    restoreQuestionCardDraft(
      readCardDraft(targetSessionId, permission.requestId, secretIndices),
      count,
    ),
  )
  const touchedRef = useRef(false)
  const submittedRef = useRef(false)
  const updateState = (next: typeof state | ((s: typeof state) => typeof state)) => {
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
  const { answering, error, away, send } = useAnswering(sessionId, targetSessionId)
  const root = useRef<HTMLDivElement>(null)
  const busy = away || answering !== null
  const given = state.drafts.filter(isAnswered).length

  const submit = async (from: typeof state) => {
    if (busy) return
    const focused = !!root.current?.contains(document.activeElement)
    const sent = await send('submit', () =>
      respondToQuestions(targetSessionId, permission.requestId, toAnswers(from)),
    )
    if (sent) {
      submittedRef.current = true
      clearCardDraft(targetSessionId, permission.requestId)
      if (focused) emitAppEvent({ kind: 'focus-composer' })
    }
  }

  return (
    <div
      ref={ref}
      data-entry-id={entry.id}
      data-search-body=""
      className={cn('min-w-0', className)}
    >
      <div ref={root} className="min-w-0">
        <ExperimentCard
          {...shared}
          metrics={[]}
          variants={[]}
          disabled={busy}
          title={
            count > 1 ? t('question.round', { count }) : splitQuestion(questions[0]!.question).title
          }
          note={
            count > 1
              ? `${agentName} · ${t('question.answered', { answered: given, total: count })}`
              : agentName
          }
          hint={count > 1 ? t('question.roundHint') : hintOf(t, questions[0]!)}
          actionReady={given > 0}
          secondary={{
            label: t(count > 1 ? 'question.skipAll' : 'question.skip'),
            onClick: () => void submit(startQuestions(count)),
          }}
          action={{ label: t('question.submit'), onClick: () => void submit(state) }}
        >
          <div className="ks-question-round">
            {questions.map((question, index) => (
              <RoundQuestion
                key={index}
                number={count > 1 ? index + 1 : null}
                question={question}
                draft={state.drafts[index]!}
                agentName={agentName}
                disabled={busy}
                onChoose={(choice) =>
                  updateState((s) => {
                    const at = { ...s, step: index }
                    const picked = s.drafts[index]!.choices.includes(choice)
                    return picked && !question.multiSelect
                      ? withDraft(at, { choices: [], text: '' })
                      : choose(at, question, choice)
                  })
                }
                onType={(text) =>
                  updateState((s) => typeText({ ...s, step: index }, question, text))
                }
              />
            ))}
          </div>
        </ExperimentCard>
      </div>
      <CardError error={error} />
    </div>
  )
}

function RoundQuestion({
  number,
  question,
  draft,
  agentName,
  disabled,
  onChoose,
  onType,
}: {
  // None for a question asked alone, which the card's title already shows
  number: number | null
  question: PendingQuestion
  draft: QuestionDraft
  agentName: string
  disabled: boolean
  onChoose: (choice: number) => void
  onType: (text: string) => void
}) {
  const { t } = useTranslation('session')
  const heading = useId()
  const several = question.multiSelect
  const { title, body } = splitQuestion(question.question)
  const placeholder =
    question.options.length === 0
      ? t('question.otherPlaceholder')
      : t('question.otherTell', { agent: agentName })
  const field = {
    className: 'ui-xcc__input',
    autoComplete: 'off',
    value: draft.text,
    placeholder,
    disabled,
    'aria-label': `${title} ${placeholder}`,
    onChange: (e: { target: { value: string } }) => onType(e.target.value),
  }
  return (
    <section className="ks-question-round__item" data-several={several ? '' : undefined}>
      {number !== null && (
        <div className="ks-question-round__head">
          <span id={heading} className="ks-question-round__question" dir="auto">
            {number}. {title}
          </span>
          <span className="ks-question-round__hint">{hintOf(t, question)}</span>
        </div>
      )}
      {body !== null && <QuestionText text={body} />}
      <div
        ref={glideAnswers}
        className="ui-xcc__rows"
        role={several ? 'group' : 'radiogroup'}
        {...(number !== null ? { 'aria-labelledby': heading } : { 'aria-label': title })}
      >
        {question.options.map((option, choice) => {
          const { label, recommended } = splitRecommended(option.label)
          return (
            <button
              key={choice}
              type="button"
              role={several ? 'checkbox' : 'radio'}
              aria-checked={draft.choices.includes(choice)}
              className="ui-xcc__row"
              disabled={disabled}
              onClick={() => onChoose(choice)}
            >
              <Badge>{choice + 1}</Badge>
              <span className="ui-xcc__label" dir="auto">
                {label}
                {recommended && (
                  <span className="ks-question-round__recommended">
                    {t('question.recommended')}
                  </span>
                )}
              </span>
              {option.description && (
                <span className="ui-xcc__desc" dir="auto">
                  {option.description}
                </span>
              )}
            </button>
          )
        })}
        {(question.allowsText || question.options.length === 0) && (
          <label
            className="ui-xcc__row ui-xcc__other"
            data-picked={draft.text.trim() !== '' ? '' : undefined}
          >
            <Badge>{question.options.length + 1}</Badge>
            {question.secret ? (
              <input type="password" {...field} />
            ) : (
              <textarea rows={1} {...field} />
            )}
          </label>
        )}
      </div>
    </section>
  )
}

function Badge({ children }: { children: number }) {
  return (
    <span className="ui-xcc__badge" aria-hidden="true">
      <span>{children}</span>
      <Icon icon={Tick02Icon} size={12} />
    </span>
  )
}
