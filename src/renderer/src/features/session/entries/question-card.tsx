import { useEffect, useMemo, useRef, useState, type Ref } from 'react'
import { Cancel01Icon, CheckmarkCircle02Icon, LockIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type {
  AgentId,
  AnsweredQuestion,
  PendingQuestion,
  PermissionOption,
  ToolEntry,
} from '@shared/thread'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  ExperimentCard,
  type ExperimentLabels,
  type ExperimentMetric,
} from '@renderer/components/affect/experiment-card'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { codeSpans, respondToPermission, respondToQuestions } from './helpers'
import {
  advance,
  choose,
  chooseOwn,
  goReview,
  goTo,
  isAnswered,
  leaveReview,
  startQuestions,
  toAnswers,
  typeText,
  withDraft,
  type QuestionState,
} from './question-state'
import { useAnswering } from './use-answering'
import { rowGlide } from '@renderer/lib/row-glide'

const glideReview = rowGlide('.ks-question-review__row')
const glideAnswers = rowGlide('.ui-xcc__row', '[aria-checked="true"], [data-picked]')

const OWN = 'other'
const REVIEW = 'review'

/** An option's name as plain words; a card's rows set no code. */
const plainName = (name: string): string =>
  codeSpans(name)
    .map((part) => part.text)
    .join('')

/** What every question card shares: the agent's mark, the waiting tag and the last row's words. */
function useChoiceCard(
  sessionId: string,
  override?: { agentId?: AgentId | null; hostId?: string | null },
) {
  const { t } = useTranslation('session')
  const sessionAgentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const sessionHostId = useSessionsStore((s) => hostOfPath(s.byId[sessionId]?.projectPath ?? ''))
  const agentId = override?.agentId !== undefined ? override.agentId : sessionAgentId
  const hostId = override?.hostId !== undefined ? override.hostId : sessionHostId
  // A Bot's session asks as the Bot: its avatar and name in the agent's place (unless overridden for an escalated work card).
  const botRef = useSessionsStore((s) =>
    override?.agentId !== undefined ? null : (s.byId[sessionId]?.bot ?? null),
  )
  const bot = useBotsStore((s) => (botRef ? s.byId[botRef.botId] : undefined))
  const botName = bot?.name ?? botRef?.botName ?? null
  const labels = useMemo<Partial<ExperimentLabels>>(
    () => ({
      pickOne: t('question.hint.one'),
      pickAny: t('question.hint.any'),
      picked: (count) => t('question.picked', { count }),
      ownAnswer: t('question.ownAnswer'),
      typing: t('question.typing'),
    }),
    [t],
  )
  return {
    botName,
    kind: 'choice' as const,
    className: 'ks-question',
    mark: bot ? (
      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={16} />
    ) : agentId ? (
      <AgentMark agent={agentId} size={16} hostId={hostId} />
    ) : undefined,
    status: { label: t('question.asksYou'), tone: 'amber' as const },
    lead: null,
    trigger: 'click' as const,
    defaultOpen: true,
    closeOnOutside: false,
    labels,
  }
}

function hintOf(
  t: ReturnType<typeof useTranslation<'session'>>['t'],
  question: PendingQuestion,
): string {
  if (question.secret) return t('question.secretHint')
  if (question.options.length === 0) return t('question.typing')
  if (question.multiSelect)
    return t(question.allowsText ? 'question.hint.anyOrOwn' : 'question.hint.any')
  return t(question.allowsText ? 'question.hint.oneOrOwn' : 'question.hint.one')
}

/**
 * An agent's questions on affectUI's Experiment Card as a question: its switch steps through the
 * questions and, when there is more than one, ends on a review step before submitting. Each
 * answer is one choice, several or the user's own words; nothing goes until it is submitted.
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
}: {
  ref: Ref<HTMLDivElement>
  sessionId: string
  entry: ToolEntry
  agentName: string
  className?: string
  agentIdOverride?: AgentId | null
  hostIdOverride?: string | null
  respondSessionId?: string
}) {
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
  const guided = useSettingsStore(
    (s) => s.settings.thread.guidedQuestions ?? DEFAULT_SETTINGS.thread.guidedQuestions,
  )
  const [state, setState] = useState(() => startQuestions(count))
  if (!guided && state.review) setState(leaveReview)
  const review = guided && count > 1 && state.review
  // The question whose own answer row is picked while it is still empty.
  const [ownOpen, setOwnOpen] = useState<number | null>(null)
  const targetSessionId = respondSessionId ?? sessionId
  const { answering, error, away, send } = useAnswering(sessionId, targetSessionId)
  const root = useRef<HTMLDivElement>(null)
  const busy = away || answering !== null

  const submit = async (from: QuestionState) => {
    if (busy) return
    // An answer from the card's own controls would leave the focus on nothing once the card goes.
    const focused = !!root.current?.contains(document.activeElement)
    const sent = await send('submit', () =>
      respondToQuestions(targetSessionId, permission.requestId, toAnswers(from)),
    )
    if (sent && focused) emitAppEvent({ kind: 'focus-composer' })
  }

  // The card changes steps in place. Keep keyboard focus on the card (or jump into the own-answer
  // input when returning from review to edit a custom/text answer) without leaving stale focus on a
  // button from the previous step.
  const refocus = useRef<'step' | 'edit' | false>(false)
  const step = (
    next: QuestionState | ((s: QuestionState) => QuestionState),
    mode: 'step' | 'edit' = 'step',
  ) => {
    setOwnOpen(null)
    refocus.current =
      mode === 'edit' || root.current?.contains(document.activeElement) ? mode : false
    setState(next)
  }
  useEffect(() => {
    const mode = refocus.current
    if (!mode) return
    refocus.current = false
    const card = root.current
    if (!card) return
    const asked = questions[state.step]
    const draft = state.drafts[state.step]
    const hasInput = !review && asked && (asked.allowsText || asked.options.length === 0)
    if (mode === 'edit') {
      const isOwn = ownOpen === state.step || (draft ? draft.text.trim() !== '' : false)
      if (hasInput && (asked.options.length === 0 || isOwn)) {
        card.querySelector<HTMLElement>('.ui-xcc__input')?.focus({ preventScroll: true })
        return
      }
    }
    if (document.activeElement?.closest('.ui-xcc__switch')) return
    if (hasInput && asked.options.length === 0) {
      card.querySelector<HTMLElement>('.ui-xcc__input')?.focus({ preventScroll: true })
      return
    }
    if (
      !card.contains(document.activeElement) ||
      document.activeElement instanceof HTMLButtonElement ||
      document.activeElement instanceof HTMLInputElement ||
      document.activeElement instanceof HTMLTextAreaElement
    ) {
      card.querySelector<HTMLElement>('.ui-xcc__card')?.focus({ preventScroll: true })
    }
  }, [state.step, review, ownOpen, questions, state.drafts])

  const steps: ExperimentMetric[] = questions.map((asked, i) => ({
    id: String(i),
    label: asked.header || t('question.step', { number: i + 1 }),
  }))
  if (guided && count > 1) steps.push({ id: REVIEW, label: t('question.reviewStep') })
  const switching = {
    metrics: steps,
    metric: review ? REVIEW : String(state.step),
    onMetricChange: (id: string) => {
      if (id === REVIEW && guided) step(goReview)
      else step((s) => goTo(s, Number(id)))
    },
    switchLabel: t('question.steps'),
  }

  const question = questions[state.step]!
  const draft = state.drafts[state.step]!
  const own = ownOpen === state.step || draft.text.trim() !== ''
  const takesText = question.allowsText || question.options.length === 0
  const last = state.step === count - 1
  const finishes = count === 1 || (last && !guided)
  const given = state.drafts.filter(isAnswered).length

  const answerOf = (index: number): string | null => {
    const d = state.drafts[index]
    const asked = questions[index]
    if (!d || !asked || !isAnswered(d)) return null
    if (asked.secret) return t('question.secret')
    const words = d.choices.map((c) => asked.options[c]?.label ?? '')
    if (d.text.trim()) words.push(d.text.trim())
    return words.filter(Boolean).join(t('question.separator'))
  }

  return (
    <div
      ref={ref}
      data-entry-id={entry.id}
      data-search-body=""
      className={cn('min-w-0', className)}
    >
      <div
        ref={root}
        className="min-w-0"
        onKeyDown={(e) => {
          if (!review || busy || e.nativeEvent.isComposing || e.keyCode === 229) return
          if (!root.current?.querySelector('.ui-xcc[data-open]')) return
          if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
          const target = e.target as HTMLElement
          if (['INPUT', 'TEXTAREA'].includes(target.tagName)) return
          const n = Number(e.key)
          if (Number.isInteger(n) && n >= 1 && n <= count) {
            e.preventDefault()
            e.stopPropagation()
            step((s) => goTo(s, n - 1), 'edit')
          }
        }}
      >
        <ExperimentCard
          rowsRef={glideAnswers}
          {...shared}
          {...switching}
          disabled={busy}
          title={review ? t('question.review', { agent: agentName }) : question.question}
          note={
            review
              ? `${agentName} · ${t('question.answered', { answered: given, total: count })}`
              : count > 1
                ? t('question.of', { agent: agentName, number: state.step + 1, count })
                : agentName
          }
          variants={
            review
              ? []
              : question.options.map((option, i) => ({
                  id: String(i),
                  key: String(i + 1),
                  name: option.label,
                  description: option.description,
                }))
          }
          multiple={!review && question.multiSelect}
          picks={
            !review && question.multiSelect
              ? [...draft.choices.map(String), ...(own ? [OWN] : [])]
              : undefined
          }
          onPicksChange={(ids) => {
            const choices = ids
              .filter((id) => id !== OWN)
              .map(Number)
              .sort((a, b) => a - b)
            const keepsOwn = ids.includes(OWN)
            setOwnOpen(keepsOwn ? state.step : null)
            setState((s) =>
              withDraft(s, { choices, text: keepsOwn ? (s.drafts[s.step]?.text ?? '') : '' }),
            )
          }}
          winner={
            review || question.multiSelect
              ? undefined
              : own
                ? OWN
                : draft.choices[0] !== undefined
                  ? String(draft.choices[0])
                  : null
          }
          onWinnerChange={(id) => {
            if (id === OWN) {
              setOwnOpen(state.step)
              setState((s) => chooseOwn(s, questions[s.step]!))
            } else if (id === null) {
              setOwnOpen(null)
              setState((s) => withDraft(s, { choices: [], text: '' }))
            } else {
              setOwnOpen(null)
              const chosen = Number(id)
              if (guided && count > 1) {
                step((s) => advance(choose(s, questions[s.step]!, chosen), true))
              } else {
                setState((s) => choose(s, questions[s.step]!, chosen))
              }
            }
          }}
          other={
            !review && takesText
              ? {
                  id: OWN,
                  placeholder:
                    question.options.length === 0
                      ? t('question.otherPlaceholder')
                      : t('question.otherTell', { agent: agentName }),
                  value: draft.text,
                  onChange: (text) => setState((s) => typeText(s, question, text)),
                  secret: question.secret,
                }
              : undefined
          }
          hint={review ? t('question.reviewHint') : hintOf(t, question)}
          secondary={
            review
              ? {
                  label: t('question.back'),
                  onClick: () => step(leaveReview),
                }
              : !guided && last && count > 1 && !isAnswered(draft)
                ? undefined
                : {
                    label: t('question.skip'),
                    onClick: () => {
                      setOwnOpen(null)
                      if (finishes) void submit(withDraft(state, { choices: [], text: '' }))
                      else step((s) => advance(withDraft(s, { choices: [], text: '' }), guided))
                    },
                  }
          }
          actionReady={review || (!guided && last && count > 1)}
          action={
            review
              ? {
                  label: t(given > 0 ? 'question.submit' : 'question.skipAll'),
                  onClick: () => void submit(state),
                }
              : {
                  label: finishes
                    ? t(given > 0 || count === 1 ? 'question.submit' : 'question.skipAll')
                    : last
                      ? t('question.reviewAction')
                      : t('question.next'),
                  onClick: () => (finishes ? void submit(state) : step((s) => advance(s, guided))),
                }
          }
        >
          {review ? (
            <div
              ref={glideReview}
              className="ks-question-review"
              role="group"
              aria-label={t('question.reviewStep')}
            >
              {questions.map((asked, i) => {
                const answer = answerOf(i)
                const answered = answer !== null
                return (
                  <button
                    key={i}
                    type="button"
                    data-review-row={i}
                    className="ks-question-review__row"
                    data-answered={answered ? '' : undefined}
                    disabled={busy}
                    onClick={() => step((s) => goTo(s, i), 'edit')}
                  >
                    <span className="ks-question-review__badge">{i + 1}</span>
                    <span className="ks-question-review__content">
                      <span className="ks-question-review__question" dir="auto">
                        {asked.question}
                      </span>
                      {answered ? (
                        asked.secret ? (
                          <span className="ks-question-review__answer ks-question-review__answer--quiet">
                            <Icon icon={LockIcon} size={12} />
                            {t('question.secret')}
                          </span>
                        ) : (
                          <span className="ks-question-review__answer" dir="auto">
                            {answer}
                          </span>
                        )
                      ) : (
                        <span className="ks-question-review__answer ks-question-review__answer--quiet">
                          {t('question.skipped')}
                        </span>
                      )}
                    </span>
                    <span className="ks-question-review__edit">{t('question.edit')}</span>
                  </button>
                )
              })}
            </div>
          ) : undefined}
        </ExperimentCard>
      </div>
      <CardError error={error} />
    </div>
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
}: {
  ref: Ref<HTMLDivElement>
  sessionId: string
  entry: ToolEntry
  agentName: string
  className?: string
  agentIdOverride?: AgentId | null
  hostIdOverride?: string | null
  respondSessionId?: string
}) {
  const { t } = useTranslation('session')
  const { botName, ...shared } = useChoiceCard(
    sessionId,
    agentIdOverride !== undefined
      ? { agentId: agentIdOverride, hostId: hostIdOverride }
      : undefined,
  )
  const agentName = botName ?? agent
  const permission = entry.permission!
  const [winner, setWinner] = useState<string | null>(null)
  const targetSessionId = respondSessionId ?? sessionId
  const { answering, error, away, send } = useAnswering(sessionId, targetSessionId)
  const root = useRef<HTMLDivElement>(null)
  const busy = away || answering !== null
  const choices = permission.options.filter(
    (o) => o.kind === 'allow_once' || o.kind === 'allow_always',
  )
  const elsewhere = permission.options.find((o) => !choices.includes(o)) ?? null

  const respond = async (option: PermissionOption | undefined) => {
    if (!option || busy) return
    const focused = !!root.current?.contains(document.activeElement)
    const sent = await send(option.id, () =>
      respondToPermission(targetSessionId, permission.requestId, option.id),
    )
    // The answer of the user's own goes on in the composer.
    if (sent && (focused || option === elsewhere)) emitAppEvent({ kind: 'focus-composer' })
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
          rowsRef={glideAnswers}
          {...shared}
          metrics={[]}
          disabled={busy}
          title={entry.question ?? ''}
          note={agentName}
          variants={choices.map((option, i) => ({
            id: option.id,
            key: String(i + 1),
            name: plainName(option.name),
            description: option.description,
          }))}
          winner={winner}
          onWinnerChange={setWinner}
          hint={t('question.hint.one')}
          secondary={
            elsewhere
              ? { label: plainName(elsewhere.name), onClick: () => void respond(elsewhere) }
              : undefined
          }
          action={{
            label: t('question.submit'),
            onClick: (variant) => void respond(choices.find((o) => o.id === variant?.id)),
          }}
        />
      </div>
      <CardError error={error} />
    </div>
  )
}

function CardError({ error }: { error: string | null }) {
  if (!error) return null
  return (
    <p role="alert" className="ks-card-error">
      {error}
    </p>
  )
}

/** An ask once answered: how many questions got an answer, and each question over its answer. */
export function AnsweredAsk({
  questions,
  device,
}: {
  questions: AnsweredQuestion[]
  device: string | null
}) {
  const { t } = useTranslation('session')
  const given = questions.filter((q) => q.answered).length
  return (
    <div className="ks-answered" data-kind={given > 0 ? 'done' : 'other'}>
      <div className="ks-answered__head">
        <Icon icon={given > 0 ? CheckmarkCircle02Icon : Cancel01Icon} size={16} />
        <span className="ks-answered__title">
          {given === 0
            ? t('question.skipped')
            : questions.length === 1
              ? t('question.answeredOne')
              : t('question.answered', { answered: given, total: questions.length })}
        </span>
        {device && <span className="ks-answered__device">· {device}</span>}
      </div>
      <ul className="ks-answered__list">
        {questions.map((asked, i) => (
          <li key={i}>
            <span data-selectable="" data-search-body="" className="ks-answered__question">
              {asked.question}
            </span>
            {asked.answer !== undefined ? (
              <span data-selectable="" data-search-body="" className="ks-answered__answer">
                {asked.answer}
              </span>
            ) : asked.answered ? (
              <span className="ks-answered__answer ks-answered__answer--quiet">
                <Icon icon={LockIcon} size={13} />
                {t('question.secret')}
              </span>
            ) : (
              <span className="ks-answered__answer ks-answered__answer--quiet">
                {t('question.skipped')}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
