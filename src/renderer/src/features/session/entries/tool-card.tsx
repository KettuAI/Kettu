import { memo, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { ToolEntry } from '@shared/thread'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { findBotWorkRequest, isBotWorkSession, resolveBotWorkPermissionDisplay } from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { toolMedia } from '../media/named'
import { TurnDots } from '../turn-dots'
import { useEntry, useEntryAnimation } from '../use-thread'
import { revealWaiting } from './helpers'
import { PermissionEntry } from './permission-card'
import { EndedAsk } from './ended-ask'
import { workflowCardOf } from './workflow-tools'
import { StepCard } from './tool-call'
import { stepFacts, useToolCallLabels } from './tool-call-model'

/** Whether a question's entry is over without an answer. */
function endedUnanswered(entry: ToolEntry): boolean {
  if (entry.permission || typeof entry.permissionResult !== 'string') return false
  return Boolean(entry.questionEnd) || entry.question !== undefined
}

const PlanCard = lazyPart(() => import('./plan-card').then((m) => ({ default: m.PlanCard })))
const PlanSettled = lazyPart(() => import('./plan-card').then((m) => ({ default: m.PlanSettled })))
const OptionQuestionCard = lazyPart(() =>
  import('./question-card').then((m) => ({ default: m.OptionQuestionCard })),
)
const AnsweredAsk = lazyPart(() =>
  import('./question-card').then((m) => ({ default: m.AnsweredAsk })),
)
const AskCard = lazyPart(() => import('./question-round').then((m) => ({ default: m.AskCard })))

const ElicitationCard = lazyPart(() =>
  import('./elicitation-card').then((m) => ({ default: m.ElicitationCard })),
)
const ElicitationSettled = lazyPart(() =>
  import('./elicitation-card').then((m) => ({ default: m.ElicitationSettled })),
)
const ExternalSubtaskRow = lazyPart(() =>
  import('./external-subtask').then((m) => ({ default: m.ExternalSubtaskRow })),
)
const WorkflowToolCard = lazyPart(() =>
  import('./workflow-cards').then((m) => ({ default: m.WorkflowToolCard })),
)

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
  const botWork = useSessionsStore((s) => isBotWorkSession(s.byId[sessionId]))
  const botId = useSessionsStore((s) => {
    const sum = s.byId[sessionId]
    return isBotWorkSession(sum) ? (sum?.bot?.botId ?? null) : null
  })
  const summaryBotName = useSessionsStore((s) => {
    const sum = s.byId[sessionId]
    return isBotWorkSession(sum) ? (sum?.bot?.botName ?? null) : null
  })
  const summaryAgentId = useSessionsStore((s) => {
    const sum = s.byId[sessionId]
    return isBotWorkSession(sum) ? (sum?.agentId ?? null) : null
  })
  const workHostId = useSessionsStore((s) => {
    const sum = s.byId[sessionId]
    return isBotWorkSession(sum) ? hostOfPath(sum?.projectPath ?? '') : null
  })
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  const workRequest = useBotsStore((s) =>
    botId ? findBotWorkRequest(s.requestsById, sessionId) : undefined,
  )
  const botsLoaded = useBotsStore((s) => s.loaded)
  const botHomeHostId = useBotsStore((s) =>
    workRequest ? (s.homes[workRequest.botId] ?? null) : undefined,
  )
  const botWorkDisplay = useMemo(
    () =>
      botWork
        ? resolveBotWorkPermissionDisplay({
            workSessionId: sessionId,
            workRequest,
            botsLoaded,
            workHostId,
            escalatedHostId: botHomeHostId,
          })
        : null,
    [botWork, sessionId, workRequest, botsLoaded, workHostId, botHomeHostId],
  )
  const showInlinePermission = !botWork || botWorkDisplay?.mode === 'inline'
  const respondSessionId =
    botWork && botWorkDisplay?.mode === 'inline' ? botWorkDisplay.respondSessionId : sessionId
  const animation = useEntryAnimation(sessionId, entryId)
  const labels = useToolCallLabels()
  const ref = useRef<HTMLDivElement>(null)
  const permission = entry?.permission ?? null
  const media = useMemo(() => (entry ? toolMedia(entry, projectPath) : []), [entry, projectPath])

  useEffect(() => {
    if (permission && showInlinePermission) revealWaiting(ref.current)
  }, [permission, showInlinePermission])

  if (!entry) return null
  const result = entry.permissionResult
  // 仍在由 Bot 自主处理（尚未上报给用户）或已审批排队等待槽位时，保持展示处理中状态条；
  // 已上报待用户审批时，直接复用下方原生权限/计划/表单/问答卡就地渲染。
  if (permission && botWork && !showInlinePermission) {
    const botName = bot?.name ?? summaryBotName ?? t('bots:work.botFallback')
    return (
      <div ref={ref} data-entry-id={entryId} className={cn('ks-bar', animation)}>
        <TurnDots phase="working" className="size-3.5 shrink-0 text-(--thread-fox)" />
        <p className="min-w-0 flex-1 truncate">
          {t('bots:work.waitingBotHandles', { bot: botName })}
          {entry.title ? <span className="text-tertiary"> · {entry.title}</span> : null}
        </p>
      </div>
    )
  }
  if (permission) {
    // Each request gets a card of its own, so an agent's next question in the same entry starts
    // unanswered rather than inheriting the last one's pending answer.
    const props = {
      ref,
      sessionId,
      respondSessionId,
      entry,
      agentName,
      className: animation,
    }
    const workQuestionOverride = botWork
      ? { agentIdOverride: summaryAgentId, hostIdOverride: workHostId }
      : {}
    if (permission.plan) {
      return (
        <PartBoundary>
          <PlanCard key={permission.requestId} {...props} />
        </PartBoundary>
      )
    }
    if (permission.elicitation) {
      return (
        <PartBoundary>
          <ElicitationCard key={permission.requestId} {...props} />
        </PartBoundary>
      )
    }
    if (permission.questions) {
      return (
        <PartBoundary>
          <AskCard key={permission.requestId} {...props} {...workQuestionOverride} />
        </PartBoundary>
      )
    }
    if (entry.question !== undefined) {
      return (
        <PartBoundary>
          <OptionQuestionCard key={permission.requestId} {...props} {...workQuestionOverride} />
        </PartBoundary>
      )
    }
  }
  if (entry.subtask) {
    return (
      <PartBoundary>
        <ExternalSubtaskRow
          ref={ref}
          entry={entry}
          subtask={entry.subtask}
          labels={labels}
          className={animation}
        />
      </PartBoundary>
    )
  }
  // Kettu's own workflow tools, once a call ended, as cards of their own.
  if (workflowCardOf(entry)) {
    return (
      <PartBoundary>
        <WorkflowToolCard
          ref={ref}
          sessionId={sessionId}
          entry={entry}
          agentName={agentName}
          className={animation}
        />
      </PartBoundary>
    )
  }
  if (entry.planVersion !== undefined) {
    return (
      <div ref={ref} className={cn('min-w-0', animation)}>
        <PartBoundary>
          <PlanSettled sessionId={sessionId} entry={entry} />
        </PartBoundary>
      </div>
    )
  }
  if (entry.elicitation) {
    return (
      <div ref={ref} className={cn('min-w-0', animation)}>
        <PartBoundary>
          <ElicitationSettled sessionId={sessionId} entry={entry} />
        </PartBoundary>
      </div>
    )
  }
  if (typeof result === 'object' && result?.questions) {
    return (
      <div ref={ref} data-entry-id={entryId} className={cn('min-w-0', animation)}>
        <PartBoundary>
          <AnsweredAsk questions={result.questions} device={result.device?.name ?? null} />
        </PartBoundary>
      </div>
    )
  }
  if (endedUnanswered(entry)) {
    return (
      <div ref={ref} data-entry-id={entryId} className={cn('min-w-0', animation)}>
        <EndedAsk entry={entry} />
      </div>
    )
  }
  if (entry.question !== undefined && typeof result === 'object' && result) {
    const answer =
      result.name ??
      (result.kind === 'allow_once' || result.kind === 'allow_always'
        ? t('question.answeredOne')
        : t('question.answeredOther'))
    return (
      <div ref={ref} data-entry-id={entryId} className={cn('min-w-0', animation)}>
        <PartBoundary>
          <AnsweredAsk
            questions={[{ question: entry.question, answered: true, answer }]}
            device={result.device?.name ?? null}
          />
        </PartBoundary>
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
        respondSessionId={respondSessionId}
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
