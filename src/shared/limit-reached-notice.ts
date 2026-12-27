// Pure logic for the thread-end "plan limit reached" notice card:
// resolves whether an exhausted window currently holds back a session, formats future reset times,
// and determines whether switching to another agent is available from the card.

import { isQuotaLimitLastTurn } from './at-limit'
import type { LastTurn, PlanLimit, SessionSummary } from './agent-host'
import {
  compareReachedLimits,
  isResourcePackLimit,
  limitsForModel,
  limitsHoldingModel,
  modelOptionForValue,
  resetTimeText,
} from './plan-limits'
import {
  latestErrorNotice,
  type AgentId,
  type ConfigOption,
  type PendingSessionProvider,
  type SessionProviderView,
  type SessionStatus,
  type ThreadState,
} from './thread'

export type LimitNoticeSessionOrigin = SessionSummary['origin']

export interface SessionLimitNoticeInput {
  /** Session lifecycle status. */
  status: SessionStatus
  /** Idle-waiting on background tasks presents as stopped between turns. */
  waitingBackground?: boolean
  /** Session origin; subagents and bot work sessions do not show a user-facing switch card. */
  origin: LimitNoticeSessionOrigin
  /** Live config options from the thread session, if loaded. */
  config?: readonly ConfigOption[]
  /** Fallback model id from the session summary when `config` lacks a model option. */
  summaryModel?: string | null
  /** Newest plan-limit readings for the session's current agent. */
  limits?: readonly PlanLimit[]
  /** Last turn outcome from the session summary. */
  lastTurn?: LastTurn | null
  /** Active custom model provider bound to this session, if any. */
  provider?: SessionProviderView | null
  /** Pending custom model provider switch, if any. */
  pendingProvider?: PendingSessionProvider | null
  /** Account label of the current agent (e.g. "Claude Max"), if known. */
  accountLabel?: string | null
  /** Display name of the current agent, used when no account label is available. */
  agentName: string
  /** True once the user has picked another agent to take over on the next message. */
  hasPendingSwitch?: boolean
  /** True when the session's agent was removed or disabled and must be replaced. */
  mustSwitch?: boolean
  /** True when the session or its project is archived. */
  archived?: boolean
  /** True when the session's host is offline. */
  away?: boolean
  /** True when the session's worktree metadata is corrupted and read-only. */
  unreadableWorktree?: boolean
  /** True when the container page locks messaging (such as a paused Bot). */
  locked?: boolean
  /** Current timestamp in ms. */
  now: number
}

export interface ResolvedLimitReachedNotice {
  /**
   * `stopped` when the limit stopped the last turn, or `other_models` when the plan's quota is used
   * up but does not count the session's model, which goes on working.
   */
  kind: 'stopped' | 'other_models'
  /** Whether the notice came from a live quota reading or the last failed turn fallback. */
  source: 'live' | 'last_turn'
  /** Window identifier (e.g. `five_hour`, `seven_day`, `seven_day_opus`). */
  window: PlanLimit['window']
  /** Fallback window label reported by the agent (e.g. "5-hour", "Weekly"). */
  label: string
  /** Account or agent label shown under the card title. */
  account: string
  /** Epoch ms when the window resets, or null when unknown. */
  resetsAt: number | null
  /** Scheduled auto-continue timestamp from `lastTurn` when still in the future. */
  continuesAt: number | null
  /** Agent that will carry the session on at `continuesAt` when it differs from the current one. */
  continuesBy?: AgentId
  /** True when the session stopped without auto-continue and the known reset time has already passed. */
  resetPassed?: boolean
}

export interface SwitchAgentCandidate {
  id: AgentId
  registered?: boolean
  disabled?: boolean
  hidden?: boolean
  /** Whether this agent can be started/chosen in the agent switcher. */
  startable: boolean
}

export interface SwitchAgentAvailabilityInput {
  status: SessionStatus
  waitingBackground?: boolean
  origin: LimitNoticeSessionOrigin
  currentAgentId: AgentId
  candidates: readonly SwitchAgentCandidate[]
  /** False while this host's agents have not finished loading yet. */
  agentsLoaded?: boolean
  heldOutside?: boolean
  archived?: boolean
  away?: boolean
  unreadableWorktree?: boolean
  locked?: boolean
}

export type SwitchAgentBlockedReason =
  'unavailable_session' | 'held_outside' | 'running' | 'loading_agents' | 'no_other_agent'

export type SwitchAgentAvailability =
  | { available: true; alternativeCount: number }
  | { available: false; reason: SwitchAgentBlockedReason; alternativeCount: 0 }

/** Whether `entryId` is the latest error notice on an idle session (where LimitContinueLine renders). */
export function isLatestLimitContinueNotice(
  state: ThreadState | null | undefined,
  entryId: string,
): boolean {
  if (!state) return false
  if (state.session.status !== 'ready' && state.session.status !== 'closed') return false
  return latestErrorNotice(state)?.id === entryId
}

/** Resolved display state for the error-card auto-continue status line (`LimitContinueLine`). */
export type LimitContinueDisplayState =
  { kind: 'planned'; continuesAt: number; continuesBy?: AgentId } | { kind: 'off' }

/**
 * Resolves what the failed-turn card's auto-continue status line should display for `lastTurn`.
 */
export function resolveLimitContinueDisplay(
  lastTurn:
    | Pick<LastTurn, 'reason' | 'failureReason' | 'continuesAt' | 'continuesBy' | 'limit'>
    | null
    | undefined,
  now?: number,
  fallbackContextTokens?: number | null,
): LimitContinueDisplayState | null {
  void now
  void fallbackContextTokens
  if (!isQuotaLimitLastTurn(lastTurn)) return null
  if (typeof lastTurn?.continuesAt === 'number' && Number.isFinite(lastTurn.continuesAt)) {
    return {
      kind: 'planned',
      continuesAt: lastTurn.continuesAt,
      ...(lastTurn.continuesBy ? { continuesBy: lastTurn.continuesBy } : {}),
    }
  }
  if (lastTurn?.continuesAt === null) {
    return { kind: 'off' }
  }
  return null
}

function validFutureTime(at: number | null | undefined, now: number): number | null {
  return typeof at === 'number' && Number.isFinite(at) && at > now ? at : null
}

function firstNonEmpty(...values: (string | null | undefined)[]): string {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return ''
}

function isIdleStatus(status: SessionStatus, waitingBackground?: boolean): boolean {
  return (
    status === 'ready' ||
    status === 'closed' ||
    (status === 'running' && waitingBackground === true)
  )
}

function isActiveReachedLimit(limit: PlanLimit, now: number): boolean {
  if (limit.extraUsage) return false
  if (limit.resetsAt !== null && (!Number.isFinite(limit.resetsAt) || limit.resetsAt <= now)) {
    return false
  }
  const used = limit.usedPercent !== null ? Math.round(limit.usedPercent) : -1
  return limit.state === 'reached' || used >= 100
}

/**
 * Resolves the reached plan-limit notice to display at the end of a session thread.
 * Only a last turn that ended with `reason: 'limit'` counts as stopped: a used-up window the turn
 * finished under says nothing. The window comes from the live readings matching the session's active
 * model (the reached one that resets last), else from `lastTurn` when no fresher live reading has
 * cleared or covered that window. A used-up plan that does not count the model is told as such.
 */
export function resolveLimitReachedNotice(
  input: SessionLimitNoticeInput,
): ResolvedLimitReachedNotice | null {
  if (
    input.archived ||
    input.away ||
    input.unreadableWorktree ||
    input.locked ||
    input.hasPendingSwitch ||
    input.mustSwitch
  ) {
    return null
  }
  if (input.origin === 'subagent' || input.origin === 'bot_work') return null
  if (!isIdleStatus(input.status, input.waitingBackground)) return null
  // Sessions routed through a custom model provider are not blocked by official subscription limits.
  const effectiveProvider = input.pendingProvider
    ? input.pendingProvider.provider
    : (input.provider ?? null)
  if (effectiveProvider) return null

  const configModel = input.config?.find((o) => o.category === 'model' && o.type === 'select')
  const model = configModel ?? modelOptionForValue(undefined, input.summaryModel)
  const liveLimits = input.limits ?? []
  const modelLiveLimits = limitsHoldingModel(liveLimits, model)
  const account = firstNonEmpty(input.accountLabel, input.agentName)

  const uncounted = limitsForModel(liveLimits, model)
    .filter((limit) => !modelLiveLimits.includes(limit) && isActiveReachedLimit(limit, input.now))
    .sort(compareReachedLimits)[0]
  const otherModels: ResolvedLimitReachedNotice | null = uncounted
    ? {
        kind: 'other_models',
        source: 'live',
        window: uncounted.window,
        label: uncounted.label,
        account,
        resetsAt: validFutureTime(uncounted.resetsAt, input.now),
        continuesAt: null,
      }
    : null
  const lastTurn = input.lastTurn
  if (!isQuotaLimitLastTurn(lastTurn)) return otherModels

  const anyHasCapacity = modelLiveLimits.some(
    (limit) =>
      !limit.extraUsage &&
      (limit.resetsAt === null ||
        (Number.isFinite(limit.resetsAt) && limit.resetsAt > input.now)) &&
      limit.state !== 'reached' &&
      (limit.usedPercent === null || Math.round(limit.usedPercent) < 100),
  )
  const liveReached = modelLiveLimits
    .filter(
      (limit) =>
        isActiveReachedLimit(limit, input.now) && (!isResourcePackLimit(limit) || !anyHasCapacity),
    )
    .sort(compareReachedLimits)[0]

  const continuesAt = validFutureTime(lastTurn.continuesAt, input.now)
  const continuesBy = lastTurn.continuesBy

  if (liveReached) {
    return {
      kind: 'stopped',
      source: 'live',
      window: liveReached.window,
      label: liveReached.label,
      account,
      resetsAt: validFutureTime(liveReached.resetsAt, input.now),
      continuesAt,
      ...(continuesBy ? { continuesBy } : {}),
    }
  }

  if (!lastTurn.limit) {
    if (continuesAt !== null || lastTurn.continuesAt === null) {
      return {
        kind: 'stopped',
        source: 'last_turn',
        window: 'quota',
        label: '',
        account,
        resetsAt: null,
        continuesAt,
        ...(continuesBy ? { continuesBy } : {}),
      }
    }
    return otherModels
  }

  const turnLimit = lastTurn.limit
  const resetPassed =
    turnLimit.resetsAt !== null &&
    Number.isFinite(turnLimit.resetsAt) &&
    turnLimit.resetsAt <= input.now
  if (
    turnLimit.resetsAt !== null &&
    (!Number.isFinite(turnLimit.resetsAt) || turnLimit.resetsAt <= input.now)
  ) {
    if (continuesAt === null && lastTurn.continuesAt !== null) return null
    return {
      kind: 'stopped',
      source: 'last_turn',
      window: turnLimit.window,
      label: turnLimit.label,
      account: firstNonEmpty(input.accountLabel, turnLimit.account, input.agentName),
      resetsAt: null,
      continuesAt,
      ...(continuesBy ? { continuesBy } : {}),
      ...(resetPassed && continuesAt === null ? { resetPassed: true } : {}),
    }
  }

  const synthetic: PlanLimit = {
    window: turnLimit.window,
    label: turnLimit.label,
    usedPercent: 100,
    resetsAt: turnLimit.resetsAt,
    state: 'reached',
    observedAt: lastTurn.endedAt,
  }
  if (limitsHoldingModel([synthetic], model).length === 0) return otherModels

  const coveredByExtraUsage = liveLimits.some(
    (limit) =>
      limit.window === turnLimit.window &&
      limit.extraUsage === true &&
      (limit.resetsAt === null || limit.resetsAt > input.now),
  )
  if (coveredByExtraUsage) return null

  // A strictly newer live reading for this model with no reached windows means the quota recovered.
  const latestObservedAt = modelLiveLimits.reduce<number | null>(
    (max, limit) => (max === null || limit.observedAt > max ? limit.observedAt : max),
    null,
  )
  if (latestObservedAt !== null && latestObservedAt > lastTurn.endedAt) return null

  return {
    kind: 'stopped',
    source: 'last_turn',
    window: turnLimit.window,
    label: turnLimit.label,
    account: firstNonEmpty(input.accountLabel, turnLimit.account, input.agentName),
    resetsAt: validFutureTime(turnLimit.resetsAt, input.now),
    continuesAt,
    ...(continuesBy ? { continuesBy } : {}),
  }
}

/**
 * Formats a future reset timestamp for the limit-reached card in `locale`.
 * Returns null when the timestamp is missing, invalid, or already at/past `now`.
 */
export function formatLimitResetTime(
  resetsAt: number | null | undefined,
  now: number,
  locale: string,
): string | null {
  const future = validFutureTime(resetsAt, now)
  if (future === null) return null
  return resetTimeText(future, now, locale)
}

/**
 * Determines whether the "Switch agent" action on the limit-reached card can be used right now,
 * and counts how many startable alternative agents exist on the session's host.
 */
export function evaluateSwitchAgentAvailability(
  input: SwitchAgentAvailabilityInput,
): SwitchAgentAvailability {
  if (
    input.origin === 'subagent' ||
    input.origin === 'bot_work' ||
    input.archived ||
    input.away ||
    input.unreadableWorktree ||
    input.locked
  ) {
    return { available: false, reason: 'unavailable_session', alternativeCount: 0 }
  }
  if (input.heldOutside) {
    return { available: false, reason: 'held_outside', alternativeCount: 0 }
  }
  if (!isIdleStatus(input.status, input.waitingBackground)) {
    return { available: false, reason: 'running', alternativeCount: 0 }
  }

  const alternativeCount = input.candidates.filter(
    (candidate) =>
      candidate.id !== input.currentAgentId &&
      candidate.registered !== false &&
      !candidate.disabled &&
      !candidate.hidden &&
      candidate.startable,
  ).length

  if (alternativeCount > 0) {
    return { available: true, alternativeCount }
  }
  if (input.agentsLoaded === false) {
    return { available: false, reason: 'loading_agents', alternativeCount: 0 }
  }
  return { available: false, reason: 'no_other_agent', alternativeCount: 0 }
}
