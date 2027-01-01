import type { AgentId, SessionStatus, SessionView } from '@shared/thread'
import type { PendingSwitch } from '@renderer/stores/agent-switch'

/** Slow-changing session fields read by the composer body; fast meters live in leaf subscribers. */
export interface ComposerSessionSlice {
  /** The session is not here yet, its conversation still being read or not readable; else null. */
  opening: 'reading' | 'failed' | null
  id: string
  origin: SessionView['origin']
  agentId: AgentId
  projectPath: string
  status: SessionView['status']
  heldOutside: SessionView['heldOutside']
  waitingBackground: SessionView['waitingBackground']
  parentId: SessionView['parentId']
  title: SessionView['title']
  commands: SessionView['commands']
  config: SessionView['config']
  bot: SessionView['bot']
  pendingProvider: SessionView['pendingProvider']
  provider: SessionView['provider']
  role: SessionView['role']
  suggestion: SessionView['suggestion']
  rewound: SessionView['rewound']
  hasOptimisticSending: boolean
  turnStartedAt: SessionView['turnStartedAt']
  subagentModel: string | undefined
  subagentCanCancel: boolean | undefined
}

export interface ComposerRunInput {
  status: SessionStatus
  waitingBackground?: boolean
  heldOutside?: boolean
}

export interface ComposerRunState {
  starting: boolean
  /** Underlying prompt is held open only for background work; composer presents as idle. */
  waitingBackground: boolean
  /** Main turn is actively running or waiting on user approval/questions. */
  activeRunning: boolean
  awaiting: boolean
  idle: boolean
  /**
   * Whether the user can switch agents or stage a handoff now: between turns (`ready` / `closed`)
   * as well as stopped states where the current agent cannot continue (`auth_required` / `failed`),
   * unless an external terminal holds the session.
   */
  canSwitchAgent: boolean
  /** Whether pressing Escape cancels the turn (false while idle-waiting on background tasks). */
  escapeCancels: boolean
  /** Whether an empty composer shows the Stop button instead of a disabled Send button. */
  showStopWhenEmpty: boolean
}

/**
 * Derives the composer's interaction mode from session status and `waitingBackground`, ensuring
 * idle background wait matches Claude Code's stopped composer (idle placeholder, disabled Send
 * when empty, no accidental Esc cancellation, and immediate follow-up delivery).
 */
export function composerRunState({
  status,
  waitingBackground: rawWaiting,
  heldOutside = false,
}: ComposerRunInput): ComposerRunState {
  const starting = status === 'starting'
  const waitingBackground = status === 'running' && rawWaiting === true
  const activeRunning =
    (status === 'running' && !waitingBackground) || status === 'awaiting_permission'
  const awaiting = status === 'awaiting_permission'
  const idle = (status === 'ready' || status === 'closed') && !heldOutside
  const canSwitchAgent =
    (status === 'ready' ||
      status === 'closed' ||
      status === 'auth_required' ||
      status === 'failed') &&
    !heldOutside
  return {
    starting,
    waitingBackground,
    activeRunning,
    awaiting,
    idle,
    canSwitchAgent,
    escapeCancels: activeRunning,
    showStopWhenEmpty: activeRunning,
  }
}

export type PendingSwitchBlockDescriptor =
  | { key: 'switchAgent.waitForTurn'; params: { agent: string } }
  | { key: 'switchAgent.waitForTurnRole'; params: { role: string } }
  | { key: 'switchAgent.waitForTurnRoleExit'; params: { role: string } }
  | { key: 'switchAgent.waitForTurnGeneric'; params?: undefined }

/**
 * Returns the localized reason key when a staged agent or role switch is waiting for the current
 * turn to finish, so Enter, disabled-Send hover tooltips, and the composer placeholder all agree.
 */
export function pendingSwitchBlockDescriptor(
  pending: PendingSwitch | null,
  currentAgentId: AgentId,
  targetAgentName: string,
  blocked: boolean,
): PendingSwitchBlockDescriptor | null {
  if (!pending || !blocked) return null
  if (pending.agentId !== currentAgentId) {
    return { key: 'switchAgent.waitForTurn', params: { agent: targetAgentName } }
  }
  if (pending.role === null && pending.prevRoleTitle) {
    return { key: 'switchAgent.waitForTurnRoleExit', params: { role: pending.prevRoleTitle } }
  }
  if (pending.role) {
    return { key: 'switchAgent.waitForTurnRole', params: { role: pending.role.title } }
  }
  return { key: 'switchAgent.waitForTurnGeneric' }
}

export type ComposerPlaceholderDescriptor =
  | { literal: string }
  | { key: 'prompt.placeholder.starting'; params: { agent: string } }
  | { key: 'delegation.placeholder'; params: { agent: string } }
  | { key: 'prompt.placeholder.pickAgent' }
  | { key: 'prompt.placeholder.awaitingAnswer' | 'prompt.placeholder.awaiting' }
  | { key: 'prompt.placeholder.pendingSwitchEsc'; params: { reason: string } }
  | {
      key:
        | 'prompt.placeholder.limitExtraUsage'
        | 'prompt.placeholder.limitReachedContinue'
        | 'prompt.placeholder.limitReached'
      params: { limit: string; time: string }
    }
  | { key: 'prompt.placeholder.editWorkflow'; params: { agent: string } }
  | { key: 'prompt.placeholder.denied' }
  | { key: 'prompt.placeholder.taskRunning' | 'prompt.placeholder.taskChangeable' }

/** Picks the composer placeholder text or i18n key for the current turn state. */
export function composerPlaceholderDescriptor(params: {
  starting: boolean
  agentName: string
  delegateName: string | null
  mustSwitch: boolean
  hasPendingSwitch: boolean
  awaiting: boolean
  asked: boolean
  pendingSwitchBlockedReason: string | null
  activeRunning: boolean
  phone: boolean
  effectiveEscapeCancels: boolean
  limitReached: { extraUsage?: boolean; limit: string; time: string; continues: boolean } | null
  editingSuggestion: boolean
  rejected: boolean
  hasSide: boolean
  sideRunningLine: string | null
  runningPlaceholder: string
  /** A task the conversation started still runs, and whether its agent can change it. */
  startedTask: 'running' | 'changeable' | null
  idleLine: string
}): ComposerPlaceholderDescriptor {
  if (params.starting) {
    return { key: 'prompt.placeholder.starting', params: { agent: params.agentName } }
  }
  if (params.delegateName) {
    return { key: 'delegation.placeholder', params: { agent: params.delegateName } }
  }
  if (params.mustSwitch && !params.hasPendingSwitch) return { key: 'prompt.placeholder.pickAgent' }
  if (params.awaiting) {
    return {
      key: params.asked ? 'prompt.placeholder.awaitingAnswer' : 'prompt.placeholder.awaiting',
    }
  }
  if (params.pendingSwitchBlockedReason) {
    return params.activeRunning && !params.phone && params.effectiveEscapeCancels
      ? {
          key: 'prompt.placeholder.pendingSwitchEsc',
          params: { reason: params.pendingSwitchBlockedReason },
        }
      : { literal: params.pendingSwitchBlockedReason }
  }
  if (!params.activeRunning && params.limitReached) {
    return {
      key: params.limitReached.extraUsage
        ? 'prompt.placeholder.limitExtraUsage'
        : params.limitReached.continues
          ? 'prompt.placeholder.limitReachedContinue'
          : 'prompt.placeholder.limitReached',
      params: { limit: params.limitReached.limit, time: params.limitReached.time },
    }
  }
  if (!params.activeRunning && params.editingSuggestion) {
    return { key: 'prompt.placeholder.editWorkflow', params: { agent: params.agentName } }
  }
  if (!params.activeRunning && params.rejected && !params.hasSide) {
    return { key: 'prompt.placeholder.denied' }
  }
  if (params.activeRunning) {
    return { literal: params.hasSide ? (params.sideRunningLine ?? '') : params.runningPlaceholder }
  }
  if (params.startedTask === 'changeable') return { key: 'prompt.placeholder.taskChangeable' }
  if (params.startedTask) return { key: 'prompt.placeholder.taskRunning' }
  return { literal: params.idleLine }
}
