import { memo, useEffect, useMemo, useRef } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isBotWorkSession } from '@shared/bots'
import { emitAppEvent } from '@renderer/app/events'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openBot } from '@renderer/stores/view'
import { toolMedia } from '../media/named'
import { TurnDots } from '../turn-dots'
import { useEntry, useEntryAnimation } from '../use-thread'
import { ElicitationCard, ElicitationSettled } from './elicitation-card'
import { revealWaiting } from './helpers'
import { PermissionEntry } from './permission-card'
import { PlanCard, PlanSettled } from './plan-card'
import { AnsweredAsk, OptionQuestionCard, QuestionCard } from './question-card'
import { WorkflowToolCard } from './workflow-cards'
import { workflowCardOf } from './workflow-tools'
import { StepCard } from './tool-call'
import { stepFacts, useToolCallLabels } from './tool-call-model'

export interface ToolCardProps {
  sessionId: string
  entryId: string
  projectPath: string
  agentName: string
}

/**
 * A tool call on its own: a request waiting for the user as its card, an answered question, plan or
 * form as what it settled on, and anything else as its Tool Call Card.
 */
export const ToolCard = memo(function ToolCard({
  sessionId,
  entryId,
  projectPath,
  agentName,
}: ToolCardProps) {
  const { t } = useTranslation(['session', 'bots'])
  const entry = useEntry(sessionId, entryId, 'tool')
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const botWork = isBotWorkSession(summary)
  const botId = botWork ? (summary?.bot?.botId ?? null) : null
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  const workRequest = useBotsStore((s) =>
    botId ? Object.values(s.requestsById).find((r) => r.sessionId === sessionId) : undefined,
  )
  const animation = useEntryAnimation(sessionId, entryId)
  const labels = useToolCallLabels()
  const ref = useRef<HTMLDivElement>(null)
  const permission = entry?.permission ?? null
  const media = useMemo(() => (entry ? toolMedia(entry) : []), [entry])

  useEffect(() => {
    if (permission && !botWork) revealWaiting(ref.current)
  }, [permission, botWork])

  if (!entry) return null
  const result = entry.permissionResult
  if (permission && botWork) {
    const botName = bot?.name ?? summary?.bot?.botName ?? t('bots:work.botFallback')
    const escalated = workRequest?.status === 'waiting_user'
    const openInBot = () => {
      if (!botId) return
      openBot(botId)
      const mainId = bot?.mainSessionId ?? null
      const cardEntryId = workRequest?.escalatedEntryId ?? null
      if (mainId && cardEntryId) {
        requestAnimationFrame(() =>
          emitAppEvent({ kind: 'reveal-entry', sessionId: mainId, entryId: cardEntryId }),
        )
      }
    }
    return (
      <div ref={ref} data-entry-id={entryId} className={cn('ks-bar', animation)}>
        {!escalated && (
          <TurnDots phase="working" className="size-3.5 shrink-0 text-(--thread-fox)" />
        )}
        <p className="min-w-0 flex-1 truncate">
          {escalated
            ? t('bots:work.waitingInBot', { bot: botName })
            : t('bots:work.waitingBotHandles', { bot: botName })}
          {entry.title ? <span className="text-tertiary"> · {entry.title}</span> : null}
        </p>
        {escalated && botId && (
          <Button variant="outline" className="ks-btn" onClick={openInBot}>
            {t('bots:work.openInBot', { bot: botName })}
            <HugeiconsIcon
              icon={ArrowRight01Icon}
              strokeWidth={1.9}
              aria-hidden
              data-icon="inline-end"
              className="size-3.5"
            />
          </Button>
        )}
      </div>
    )
  }
  if (permission) {
    // Each request gets a card of its own, so an agent's next question in the same entry starts
    // unanswered rather than inheriting the last one's pending answer.
    const props = {
      ref,
      sessionId,
      entry,
      agentName,
      className: animation,
    }
    if (permission.plan) return <PlanCard key={permission.requestId} {...props} />
    if (permission.elicitation) return <ElicitationCard key={permission.requestId} {...props} />
    if (permission.questions) return <QuestionCard key={permission.requestId} {...props} />
    if (entry.question !== undefined) {
      return <OptionQuestionCard key={permission.requestId} {...props} />
    }
  }
  // Kettu's own workflow tools, once a call ended, as cards of their own.
  if (workflowCardOf(entry)) {
    return (
      <WorkflowToolCard
        ref={ref}
        sessionId={sessionId}
        entry={entry}
        agentName={agentName}
        className={animation}
      />
    )
  }
  if (entry.planVersion !== undefined) {
    return (
      <div ref={ref} className={cn('min-w-0', animation)}>
        <PlanSettled sessionId={sessionId} entry={entry} />
      </div>
    )
  }
  if (entry.elicitation) {
    return (
      <div ref={ref} className={cn('min-w-0', animation)}>
        <ElicitationSettled sessionId={sessionId} entry={entry} />
      </div>
    )
  }
  if (typeof result === 'object' && result?.questions) {
    return (
      <div ref={ref} data-entry-id={entryId} className={cn('min-w-0', animation)}>
        <AnsweredAsk questions={result.questions} device={result.device?.name ?? null} />
      </div>
    )
  }
  if (entry.question !== undefined && result) {
    const answer =
      typeof result !== 'object'
        ? t(`permission.answer.${result}`)
        : (result.name ??
          (result.kind === 'allow_once' || result.kind === 'allow_always'
            ? t('question.answeredOne')
            : t('question.answeredOther')))
    return (
      <div ref={ref} data-entry-id={entryId} className={cn('min-w-0', animation)}>
        <AnsweredAsk
          questions={[{ question: entry.question, answered: true, answer }]}
          device={typeof result === 'object' ? (result.device?.name ?? null) : null}
        />
      </div>
    )
  }
  // A request waiting for the user, and once answered its folded card over the call: one element
  // throughout, so the card folds where it stands.
  if (permission || (result && (typeof result !== 'object' || result.by !== 'routine'))) {
    return (
      <PermissionEntry
        ref={ref}
        sessionId={sessionId}
        entry={entry}
        projectPath={projectPath}
        agentName={agentName}
        media={media}
        className={animation}
      />
    )
  }
  const step = stepFacts(sessionId, entry)
  if (!step) return null
  const { glyph, ...facts } = step
  return (
    <div ref={ref} className={cn('min-w-0', animation)}>
      <StepCard
        {...facts}
        icon={<Icon icon={glyph} size={14} />}
        sessionId={sessionId}
        entry={entry}
        projectPath={projectPath}
        labels={labels}
      />
    </div>
  )
})
