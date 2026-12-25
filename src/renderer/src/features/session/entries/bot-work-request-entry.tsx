import { memo, useEffect, useMemo, useRef } from 'react'
import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { isExternalAgent } from '@shared/external-bots'
import type { ToolEntry } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { hostOfSessionKey, resolveRecordTargetHost, sessionKeyForHost } from '@renderer/lib/host'
import { cn } from '@renderer/lib/utils'
import { agentName as agentLabel } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { useEntry, useEntryAnimation } from '../use-thread'
import { ElicitationCard, ElicitationSettled } from './elicitation-card'
import { revealWaiting } from './helpers'
import { PermissionEntry } from './permission-card'
import { PlanCard, PlanSettled } from './plan-card'
import { AnsweredAsk } from './question-card'
import { AskCard } from './question-round'

/**
 * An escalated request from one of a Bot's work sessions, rendered in the Bot's main chat using
 * Kettu's native permission, question, plan, or elicitation card under a link to the work session.
 */
export const BotWorkRequestEntry = memo(function BotWorkRequestEntry({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const { t } = useTranslation(['bots', 'session'])
  const entry = useEntry(sessionId, entryId, 'bot_work_request')
  const animation = useEntryAnimation(sessionId, entryId)
  const workHostId = entry
    ? resolveRecordTargetHost(hostOfSessionKey(sessionId), entry.workHostId)
    : null
  const workSessionId = sessionKeyForHost(entry?.workSessionId, workHostId)
  const workSummary = useSessionsStore((s) => (workSessionId ? s.byId[workSessionId] : undefined))
  const ref = useRef<HTMLDivElement>(null)
  const permission = entry?.permission ?? null

  useEffect(() => {
    if (permission) revealWaiting(ref.current)
  }, [permission])

  const synthetic = useMemo<ToolEntry | null>(() => {
    if (!entry) return null
    return {
      kind: 'tool',
      id: entry.id,
      title: entry.toolTitle,
      toolKind: entry.toolKind,
      status: entry.permission ? 'pending' : 'completed',
      locations: entry.locations,
      content: [],
      ...(entry.rawInput !== undefined ? { rawInput: entry.rawInput } : {}),
      ...(entry.reason ? { description: entry.reason } : {}),
      permission: entry.permission,
      permissionResult: entry.permissionResult,
      ...(entry.permission?.plan ? { planVersion: 1 } : {}),
      ...(entry.permission?.elicitation
        ? {
            elicitation: {
              server: entry.permission.elicitation.server,
              kind: entry.permission.elicitation.kind,
              ...(entry.permission.elicitation.kind === 'url'
                ? { url: entry.permission.elicitation.url }
                : {}),
            },
          }
        : {}),
    }
  }, [entry])

  if (!entry || !synthetic) return null

  const workAgentName = agentLabel(entry.workAgentId, workHostId)
  const workProjectPath = workSummary?.projectPath ?? ''
  const openWork = () => {
    openSession(workSessionId ?? entry.workSessionId, workProjectPath)
  }

  let card: React.ReactNode
  const result = entry.permissionResult
  if (permission) {
    const common = {
      ref,
      sessionId,
      entry: synthetic,
      agentName: workAgentName,
      className: 'min-w-0',
    }
    if (permission.plan) {
      card = <PlanCard key={permission.requestId} {...common} allowStop={false} />
    } else if (permission.elicitation) {
      card = <ElicitationCard key={permission.requestId} {...common} />
    } else if (permission.questions) {
      card = (
        <AskCard
          key={permission.requestId}
          {...common}
          agentIdOverride={entry.workAgentId}
          hostIdOverride={workHostId}
        />
      )
    } else {
      card = (
        <PermissionEntry
          key={permission.requestId}
          {...common}
          projectPath={workProjectPath}
          media={[]}
          agentIdOverride={entry.workAgentId}
          hostIdOverride={workHostId}
          hideStepCard
        />
      )
    }
  } else if (typeof result === 'object' && result?.questions) {
    card = (
      <div ref={ref} data-entry-id={entry.id} className="min-w-0">
        <AnsweredAsk questions={result.questions} device={result.device?.name ?? null} />
      </div>
    )
  } else if (synthetic.planVersion !== undefined) {
    card = (
      <div ref={ref} data-entry-id={entry.id} className="min-w-0">
        <PlanSettled sessionId={sessionId} entry={synthetic} />
      </div>
    )
  } else if (synthetic.elicitation) {
    card = (
      <div ref={ref} data-entry-id={entry.id} className="min-w-0">
        <ElicitationSettled sessionId={sessionId} entry={synthetic} />
      </div>
    )
  } else {
    card = (
      <PermissionEntry
        ref={ref}
        sessionId={sessionId}
        entry={synthetic}
        projectPath={workProjectPath}
        agentName={workAgentName}
        media={[]}
        agentIdOverride={entry.workAgentId}
        hostIdOverride={workHostId}
        hideStepCard
      />
    )
  }

  return (
    <div data-entry-id={entry.id} className={cn('flex min-w-0 flex-col gap-1.5', animation)}>
      {/* An external account's request names it on the card; the ticket above leads there. */}
      <div className="ks-from__head" hidden={isExternalAgent(entry.workAgentId)}>
        <AgentMark agent={entry.workAgentId} size={12} hostId={workHostId} />
        <span>{t('bots:work.escalatedFrom')}</span>
        <button
          type="button"
          className="inline-flex min-w-0 items-center gap-0.5 rounded-sm font-medium text-secondary outline-none transition-colors hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline"
          onClick={openWork}
        >
          <span className="truncate">{entry.workSessionTitle}</span>
          <HugeiconsIcon
            icon={ArrowRight01Icon}
            strokeWidth={1.9}
            aria-hidden
            className="size-3 shrink-0 opacity-70"
          />
        </button>
      </div>
      {card}
    </div>
  )
})
