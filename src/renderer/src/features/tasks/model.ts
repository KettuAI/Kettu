// What a task's row, card and page say about it, from its summary and its full view.

import { useMemo } from 'react'
import {
  isActivelyRunning,
  isWaitingBackground,
  showsFailure,
  type SessionSummary,
} from '@shared/agent-host'
import { shownModelParts, type ModelLine } from '@shared/model-line'
import type { ModelOrigin } from '@shared/provider-model-display'
import type { ModelProvider } from '@shared/providers'
import type { TokenUnit } from '@shared/settings'
import { sessionKey } from '@shared/session-keys'
import { taskNeedKey } from '@shared/task-workbench'
import {
  canRunWorkflowSteps,
  isLocalHostAlias,
  outcomeName,
  stepIndex,
  stepName,
  WORKFLOW_STEP_HARNESSES,
  type BlockedReason,
  type PickedBy,
  type RoundView,
  type Workflow,
  type StepPick,
  type StuckReason,
  type TaskStepSummary,
  type TaskSummary,
  type TaskView,
} from '@shared/workflow'
import { taskStepPlace } from '@shared/task-steps'
import type { AgentId } from '@shared/thread'
import { lineOrigin } from '@renderer/features/agents/model-origins'
import { resolveProviderChoiceLabel } from '@renderer/features/session/new-session/start-options'
import { pickNames, type PickNames } from '@renderer/features/session/new-session/workflow-picks'
import { joinBackground, type RowStatus } from '@renderer/features/sidebar/row-status'
import { resetTime, tokens } from '@renderer/lib/format'
import { learnSessionHosts } from '@renderer/lib/host'
import { hostPath, onHost } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { agentName } from '@renderer/stores/agents'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore, useHostModelProviders } from '@renderer/stores/agent-providers'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { useLevelName } from '@renderer/features/session/composer/level-name'

const t = i18n.getFixedT(null, 'tasks')

/** Every harness Kettu supports can do a step. */
export const STEP_HARNESSES: readonly string[] = WORKFLOW_STEP_HARNESSES

export function canDoSteps(agentId: AgentId): boolean {
  return canRunWorkflowSteps(agentId)
}

const failed = (summary: SessionSummary | undefined): boolean =>
  summary !== undefined && showsFailure(summary)

const interrupted = (summary: SessionSummary | undefined): boolean => Boolean(summary?.interrupted)

const sessionRunning = (summary: SessionSummary | undefined): boolean =>
  summary !== undefined && isActivelyRunning(summary)

/**
 * A task row's one status, by the session row's priority: its own, and folded, the loudest of its
 * steps' sessions as well.
 */
export function taskRowStatus(
  task: TaskSummary,
  sessions: readonly (SessionSummary | undefined)[],
  folded: boolean,
  view?: TaskView,
): RowStatus {
  const live = task.status === 'running'
  // A stuck step is the task's error; what else waits is for you. The summary alone cannot tell
  // a stuck task that also waits for a review, which its view can.
  const waits = view
    ? view.needs.filter((need) => need.kind !== 'stuck' && need.kind !== 'end_merge').length
    : task.needsYou && !task.error
      ? 1
      : 0
  const own: RowStatus = {
    waiting: live ? waits : 0,
    failed: live && task.error,
    running: live && task.running,
    interrupted: false,
    background: null,
    starting: live && sessions.some((s) => s?.status === 'starting'),
    unread: task.unread,
  }
  if (!folded) return own
  return {
    waiting: own.waiting + sessions.reduce((n, s) => n + (s?.permissionCount ?? 0), 0),
    failed: own.failed || sessions.some(failed),
    running: own.running || sessions.some(sessionRunning),
    interrupted: own.interrupted || sessions.some(interrupted),
    background: joinBackground(sessions.map((s) => s?.stillRunning)),
    starting: own.starting || sessions.some((s) => s?.status === 'starting'),
    unread: own.unread || sessions.some((s) => s?.attention === 'unread'),
  }
}

/**
 * A step row's status, its own session's alone: at work, asking for an answer, failed, interrupted,
 * running in the background, starting, or unread. A document waiting for review is the task's, so
 * its row shows it.
 */
export function stepRowStatus(
  step: TaskStepSummary,
  summary: SessionSummary | undefined,
  round: RoundView | undefined,
): RowStatus {
  // Leaving a step out stops its round, which is no failure or interruption to look at.
  const kept = !step.skipped
  const asking =
    (summary ? summary.permissionCount : round?.asking ? 1 : 0) || (step.question ? 1 : 0)
  const starting = summary?.status === 'starting'
  const waitingBackground = summary !== undefined && isWaitingBackground(summary)
  return {
    waiting: asking,
    failed: kept && (step.state === 'error' || failed(summary)),
    running:
      (kept && step.state === 'running' && !starting && !waitingBackground) ||
      sessionRunning(summary),
    interrupted: kept && interrupted(summary),
    background: joinBackground([summary?.stillRunning]),
    starting,
    unread: summary?.attention === 'unread',
  }
}

/** The step's latest round, as the session it resumes or started names it. */
export function latestRound(view: TaskView | undefined, stepId: string): RoundView | undefined {
  return view?.rounds.findLast((round) => round.stepId === stepId)
}

/** A step's name in the language shown, from the workflow's own locale when it has one. */
export function stepTitle(
  workflow: Workflow | undefined,
  stepId: string,
  fallback?: string,
): string {
  if (!workflow) return fallback ?? stepId
  return stepName(workflow, stepId, i18n.language)
}

/** The same from a task's summary, which has every step's name before its view is read. */
export function taskStepTitle(
  task: TaskSummary,
  view: TaskView | undefined,
  stepId: string,
): string {
  const step = task.steps.find((s) => s.id === stepId)
  return stepTitle(view?.workflow, stepId, step?.displayName ?? step?.name)
}

/** An outcome's name in the language shown; a step still reports the file's own name. */
export function outcomeTitle(
  workflow: Workflow | undefined,
  stepId: string,
  outcome: string,
): string {
  return workflow ? outcomeName(workflow, stepId, outcome, i18n.language) : outcome
}

/** The workflow's name in the language shown. */
export function workflowTitle(task: TaskSummary, view: TaskView | undefined): string {
  return view?.workflow.locales[i18n.language]?.name ?? task.workflowName
}

/** Which step it is on, for step/total: the furthest that started, while the task runs. */
export function progressText(task: TaskSummary): string | null {
  const place = task.status === 'running' ? taskStepPlace(task) : null
  return place && t('progress', place)
}

/** A model's or an effort's name as its agent lists it, else the value itself. */
export function useModelText(hostId: string | null, pick: StepPick | null): PickNames {
  const { providers } = useHostModelProviders(hostId)
  const levelName = useLevelName()
  const agentId = pick?.agentId ?? null
  const model = pick?.model ?? null
  const effort = pick?.effort ?? null
  const entry = useAgentOptionsStore((s) => (agentId ? optionsOn(s, hostId)[agentId] : undefined))
  const text = useMemo(
    () => (agentId ? pickNames(entry, { agentId, model, effort }, providers) : NO_MODEL),
    [entry, agentId, model, effort, providers],
  )
  return useMemo(
    () => ({ ...text, effort: effort ? levelName(effort, text.effort) : null }),
    [text, effort, levelName],
  )
}

/** The names of a pick's model and effort in the host's cached options, as far as known. */
export function modelTextOf(
  s: Parameters<typeof optionsOn>[0],
  hostId: string | null,
  pick: StepPick | null,
  providers?: readonly ModelProvider[],
): PickNames {
  if (!pick) return NO_MODEL
  return pickNames(
    optionsOn(s, hostId)[pick.agentId],
    pick,
    providers ?? useAgentProvidersStore.getState().byHost[hostId ?? '__local__']?.providers ?? [],
  )
}

const NO_MODEL: PickNames = { model: null, origin: null, effort: null }

/** "Claude Code · Sonnet 5.5 · Medium", as the user arranged the model, as far as each is known. */
export function pickLine(
  line: ModelLine,
  pick: StepPick,
  hostId: string | null,
  text: { model: string | null; origin?: ModelOrigin | null; effort: string | null },
): string {
  const known = { model: text.model, effort: text.effort, source: lineOrigin(line, text.origin) }
  return [agentName(pick.agentId, hostId), ...shownModelParts(line).map((part) => known[part])]
    .filter(Boolean)
    .join(t('separator'))
}

/** How a round's agent was chosen, in a few words. */
export function pickedByText(pickedBy: PickedBy, view: TaskView): string {
  switch (pickedBy.kind) {
    case 'first':
      return t('picked.first')
    case 'task_pin':
      return t('picked.taskPin')
    case 'workflow_pin':
      return t('picked.workflowPin')
    case 'default_session':
      return t('picked.defaultSession')
    case 'default_pinned':
      return t('picked.defaultPinned')
    case 'agent':
      return t('picked.agent', { step: stepTitle(view.workflow, pickedBy.stepId) })
    case 'previous': {
      const round = view.rounds.find((r) => r.id === pickedBy.roundId)
      return round ? t('picked.previous', { n: round.n }) : t('picked.previousAny')
    }
    case 'person':
      return t('picked.person')
  }
}

/** The steps whose forward arrows lead to `stepId`. */
function stepsBefore(view: Pick<TaskView, 'workflow'>, stepId: string) {
  const at = stepIndex(view.workflow, stepId)
  return view.workflow.steps.filter(
    (s) => stepIndex(view.workflow, s.id) < at && s.outcomes.some((o) => o.to.includes(stepId)),
  )
}

/**
 * Who will pick a step's agent before it starts: the step whose arrow leads to it, or past a
 * person's step, which picks nothing, the agent's step before that; at a join, the last branch to
 * finish; nobody for the first step, which the tray chose.
 */
export function whoPicksText(view: Pick<TaskView, 'workflow' | 'pins'>, stepId: string): string {
  const step = view.workflow.steps.find((s) => s.id === stepId)
  if (!step) return ''
  if (step.by === 'you') return t('picked.person')
  if (view.pins[stepId]) return t('picked.taskPin')
  let from = stepsBefore(view, stepId)
  const seen = new Set<string>()
  while (from.length === 1 && from[0]!.by === 'you' && !seen.has(from[0]!.id)) {
    seen.add(from[0]!.id)
    from = stepsBefore(view, from[0]!.id)
  }
  if (stepIndex(view.workflow, stepId) === 0 || from.length === 0) return t('picked.first')
  if (from.length > 1) return t('picks.join')
  return t('picks.by', { step: stepTitle(view.workflow, from[0]!.id) })
}

/** What a stuck step ran into, in words. */
export function stuckText(reason: StuckReason, step: string): string {
  return t(`stuck.${reason}`, { step })
}

/**
 * The step's round still at work, which a blocked need of the step then holds: a used-up plan
 * limit stopped it.
 */
export function heldRound(view: TaskView, stepId: string): RoundView | undefined {
  return view.rounds.findLast(
    (r) =>
      r.stepId === stepId &&
      (r.state === 'starting' || r.state === 'working' || r.state === 'picking'),
  )
}

/** Why a step cannot start, or, `held`, cannot go on with the work a plan limit stopped. */
export function blockedText(
  reason: BlockedReason,
  hostId: string | null,
  now: number,
  held = false,
  tokenUnit?: TokenUnit,
): string {
  switch (reason.kind) {
    case 'limit': {
      const agent = agentName(reason.agentId, hostId)
      if (reason.continuePaused?.reason === 'cold_cache') {
        const contextTokens = reason.continuePaused.contextTokens
        const tokenText =
          typeof contextTokens === 'number' && contextTokens > 0
            ? tokens(contextTokens, tokenUnit)
            : null
        if (typeof reason.limitResetsAt === 'number' && reason.limitResetsAt > now) {
          const time = resetTime(reason.limitResetsAt, now)
          return tokenText
            ? t('blocked.limitColdCacheAtWithTokens', { agent, time, tokens: tokenText })
            : t('blocked.limitColdCacheAt', { agent, time })
        }
        if (typeof reason.limitResetsAt === 'number') {
          return tokenText
            ? t('blocked.limitColdCacheResetWithTokens', { agent, tokens: tokenText })
            : t('blocked.limitColdCacheReset', { agent })
        }
        return tokenText
          ? t('blocked.limitColdCacheWithTokens', { agent, tokens: tokenText })
          : t('blocked.limitColdCache', { agent })
      }
      return reason.resetsAt
        ? t(held ? 'blocked.limitAtHeld' : 'blocked.limitAt', {
            agent,
            time: new Date(reason.resetsAt).toLocaleTimeString(i18n.language, {
              hour: 'numeric',
              minute: '2-digit',
              ...(reason.resetsAt - now > 20 * 60 * 60 * 1000 ? { weekday: 'short' } : {}),
            }),
          })
        : t('blocked.limit', { agent })
    }
    case 'unusable':
      return t(`blocked.${reason.why}`, { agent: agentName(reason.agentId, hostId) })
    case 'tools':
      return t('blocked.tools', { tools: reason.missing.join(', ') })
    case 'no_agent':
      return t('blocked.noAgent')
    case 'no_picker':
      return t('blocked.noPicker')
    case 'picking':
      return t('blocked.picking')
    case 'host_offline':
      return t('blocked.hostOffline', { host: reason.host })
    case 'host_unknown':
      return t('blocked.hostUnknown', { host: reason.host })
    case 'project_unknown':
      return t('blocked.projectUnknown', { host: reason.host, project: reason.project })
    case 'pool_unavailable': {
      if (reason.empty) return t('blocked.poolEmpty')
      const providers =
        useAgentProvidersStore.getState().byHost[hostId ?? '__local__']?.providers ?? []
      const summary = reason.issues
        .slice(0, 3)
        .map((issue) => {
          const agent = agentName(issue.agentId, hostId)
          const detail = t(`blocked.poolIssue.${issue.why}`)
          const modelLabel =
            resolveProviderChoiceLabel(issue.model, providers)?.fullName ?? issue.model
          return `${agent} · ${modelLabel} (${detail})`
        })
        .join('; ')
      return t('blocked.poolUnavailable', { summary })
    }
    case 'pool_conflict': {
      const providers =
        useAgentProvidersStore.getState().byHost[hostId ?? '__local__']?.providers ?? []
      const modelLabel = reason.model
        ? (resolveProviderChoiceLabel(reason.model, providers)?.fullName ?? reason.model)
        : t('blocked.defaultModel')
      if (reason.conflict === 'pin') {
        const agent = reason.agentId ? agentName(reason.agentId, hostId) : ''
        return t('blocked.poolPinConflict', {
          agent,
          model: modelLabel,
        })
      }
      const agent = reason.agentId ? agentName(reason.agentId, hostId) : ''
      return t('blocked.poolReviewConflict', {
        agent,
        model: modelLabel,
      })
    }
  }
}

/** 步骤关联的远端主机显示名称；若在本机运行则返回 null。 */
export function stepHostLabel(view: TaskView, stepId: string): string | null {
  const round = latestRound(view, stepId)
  if (round?.hostName) return round.hostName
  const pinHost = view.pins[stepId]?.host
  if (pinHost && !isLocalHostAlias(pinHost)) return pinHost
  const stepHost = view.workflow.steps.find((s) => s.id === stepId)?.host
  if (stepHost && !isLocalHostAlias(stepHost)) return stepHost
  return null
}

/** The id a step's session goes by here; one on another computer is told where it lives first. */
export function stepSessionId(sessionId: string, stepHostId?: string | null): string {
  const targetId = stepHostId ? sessionKey(stepHostId, sessionId) : sessionId
  const { byId } = useSessionsStore.getState()
  const existing = byId[targetId] ?? byId[sessionId]
  if (existing) return existing.id
  if (stepHostId) learnSessionHosts(stepHostId, [sessionId])
  return targetId
}

/** 打开任务步骤对应的会话；跨主机步骤先注册会话所在主机再以限定路径打开。 */
export function openStepSession(
  sessionId: string,
  fallbackProjectPath: string,
  stepHostId?: string | null,
  stepProjectPath?: string | null,
): void {
  const id = stepSessionId(sessionId, stepHostId)
  const known = useSessionsStore.getState().byId[id]
  const folder = stepHostId
    ? onHost(stepHostId, stepProjectPath ? hostPath(stepProjectPath) : '')
    : fallbackProjectPath
  openSession(id, known?.projectPath ?? folder)
}

/** A key for a need, stable while it waits. */
export const needKey = taskNeedKey

/** Where the steps after `stepId` lead, by name, for an Approve button: the next steps or the end. */
export function nextAfter(view: TaskView, round: RoundView): string | null {
  const step = view.workflow.steps.find((s) => s.id === round.stepId)
  const outcome = step?.outcomes.find((o) => o.name === round.outcome) ?? step?.outcomes[0]
  if (!outcome) return null
  if (outcome.end) return null
  return outcome.to.map((id) => stepTitle(view.workflow, id)).join(t('and'))
}

/** A step's state in a word, as a card or a node says it. */
export type Word =
  | 'done'
  | 'running'
  | 'review'
  | 'yourTurn'
  | 'asking'
  | 'blocked'
  | 'needsYou'
  | 'failed'
  | 'waiting'
  | 'stopped'
  | 'skipped'

/** The word for a step's state, from its round when the view is read; null for one not reached. */
export function stepWord(
  step: Pick<TaskStepSummary, 'id' | 'state' | 'skipped'> | undefined,
  view: TaskView | undefined,
): Word | null {
  if (!step) return null
  if (step.skipped) return 'skipped'
  switch (step.state) {
    case 'done':
      return 'done'
    case 'running':
      return 'running'
    case 'error':
      return 'failed'
    case 'waiting':
      return 'waiting'
    case 'not_reached':
      return latestRound(view, step.id)?.state === 'stopped' ? 'stopped' : null
    case 'needs_you': {
      const round = latestRound(view, step.id)
      if (!view) return 'needsYou'
      if (round?.state === 'reviewing') return 'review'
      if (round?.state === 'person') return 'yourTurn'
      if (round?.asking) return 'asking'
      if (view.waiting.some((w) => w.stepId === step.id && w.blocked)) return 'blocked'
      return 'needsYou'
    }
  }
}
