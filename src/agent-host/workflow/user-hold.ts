// Helpers for user-held workflow rounds: retry prompts, remote user-turn watermarks, and
// transitions when the user stops or speaks into a local or remote step session.

import type { RemoteSessionInspect, RemoteSessionSummary } from '@shared/host-dispatch'
import {
  heldByUserForText,
  isStopIntent,
  type HeldByUser,
  type StuckReason,
} from '@shared/workflow'
import { questionIn, takeAnswer } from './ask-user'
import type { RoundRecord, TaskRecord } from './model'
import {
  carryOnPrompt,
  continueHeldPrompt,
  holdsWholeReport,
  parseRemoteStepReport,
  structuredCarryOnPrompt,
  structuredContinueHeldPrompt,
} from './prompts'
import { isInteractiveStep, isPathsStuck, isReportStuck } from './round-state'
import { WORKING } from './views'

/** Whether `round` is currently live and held by the user (`stopped` or `talking`). */
export function isUserHeldRound(round: Pick<RoundRecord, 'state' | 'heldByUser'>): boolean {
  return WORKING.has(round.state) && round.heldByUser !== undefined
}

/** Builds the continuation prompt sent when `tasks.retry` resumes a user-held round. */
export function continueHeldMessage(
  task: TaskRecord,
  round: RoundRecord,
  note: string | null,
): string {
  const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
  const body =
    round.hostId || round.structuredReport
      ? structuredContinueHeldPrompt(interactive)
      : continueHeldPrompt(round.state === 'picking', interactive)
  return [note, body].filter(Boolean).join('\n\n')
}

/** Builds the continuation message sent when `tasks.retry` resumes a user-held or limit-held round. */
export function resumableRetryMessage(
  task: TaskRecord,
  round: RoundRecord,
  wasUserHeld: boolean,
  note: string | null,
): string {
  if (wasUserHeld) return continueHeldMessage(task, round, note)
  const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
  const body = round.structuredReport
    ? structuredCarryOnPrompt(interactive)
    : carryOnPrompt(round.state === 'picking', interactive)
  return [note, body].filter(Boolean).join('\n\n')
}

/** Records the latest remote `userTurnAt` already accounted for by the coordinator. */
export function recordRemoteUserTurnHandled(
  round: RoundRecord,
  summary?: Pick<RemoteSessionSummary, 'userTurnAt'> | null,
): void {
  const seen =
    typeof summary?.userTurnAt === 'number'
      ? summary.userTurnAt
      : (round.remoteTurn?.userTurnAt ?? round.remoteTurn?.handledUserTurnAt ?? null)
  if (seen === null) return
  round.remoteTurn = {
    ...(round.remoteTurn ?? {}),
    handledUserTurnAt: Math.max(seen, round.remoteTurn?.handledUserTurnAt ?? 0),
  }
}

/** Whether `summary.userTurnAt` advanced past the last remote user turn handled for `round`. */
export function hasNewRemoteUserTurn(
  round: RoundRecord,
  summary: Pick<RemoteSessionSummary, 'userTurnAt'>,
): boolean {
  if (typeof summary.userTurnAt !== 'number') return false
  return summary.userTurnAt > (round.remoteTurn?.handledUserTurnAt ?? 0)
}

/** Whether a user message on the paired computer woke a stuck remote round. */
export function canUserWakeStuckRemoteRound(
  round: RoundRecord,
  summary: Pick<RemoteSessionSummary, 'userTurnAt'>,
): boolean {
  if (!isReportStuck(round) && !isPathsStuck(round)) return false
  if (typeof summary.userTurnAt !== 'number') return false
  const baseline = round.remoteTurn?.handledUserTurnAt ?? round.remoteTurn?.userTurnAt ?? 0
  return summary.userTurnAt > baseline
}

export interface UserTurnEndInput {
  byUser: boolean
  cancelled?: boolean
  cancelledByUser?: boolean
  userText?: string | null
  error?: string | null
  mcpDisconnected?: boolean
  stepToolError?: string
  output?: string | null
  structuredReport?: boolean
}

export interface UserTurnEndHost {
  pausedByQuestion: Set<string>
  resumedFromStuck: Map<string, { reason: StuckReason; detail: string | null }>
  userJoinedTurn: Map<string, string | null>
  turnUserText: Map<string, string | null>
  holdByUser(round: RoundRecord, kind: HeldByUser): void
  stick(round: RoundRecord, reason: StuckReason, detail: string | null): void
  stickMcpDisconnected(task: TaskRecord, round: RoundRecord, error: string | null | undefined): void
  settleLocalStructuredTurn(
    taskId: string,
    roundId: string,
    sessionId: string,
    output: string,
  ): void
  maybeGenerateStepTitle(task: TaskRecord, round: RoundRecord, output: string): void
  save(task: TaskRecord): void
  pump(): void
}

/** Settles a user-initiated (`byUser: true`) turn end on a live working/picking round. */
export function settleUserTurnEnd(
  host: UserTurnEndHost,
  task: TaskRecord,
  round: RoundRecord,
  sessionId: string,
  turn: UserTurnEndInput,
): void {
  const prior = host.resumedFromStuck.get(round.id)
  if (task.status !== 'running' || (round.state !== 'working' && round.state !== 'picking')) {
    host.resumedFromStuck.delete(round.id)
    host.userJoinedTurn.delete(round.id)
    host.turnUserText.delete(round.id)
    return
  }
  const userText =
    turn.userText ?? host.userJoinedTurn.get(round.id) ?? host.turnUserText.get(round.id) ?? null
  if (turn.cancelled) {
    if (turn.cancelledByUser) {
      round.asking = false
      host.holdByUser(round, 'stopped')
    } else {
      host.pausedByQuestion.delete(round.id)
      host.resumedFromStuck.delete(round.id)
      const reason = prior?.reason ?? (round.state === 'picking' ? 'no_pick' : 'no_report')
      host.stick(round, reason, prior?.detail ?? null)
    }
    host.save(task)
    host.pump()
    return
  }
  const interactiveWorking = round.state === 'working' && isInteractiveStep(task, round.stepId)
  const structured = round.structuredReport === true || turn.structuredReport === true
  if (turn.mcpDisconnected && !structured) {
    host.stickMcpDisconnected(task, round, turn.error)
    return
  }
  const reported =
    structured && round.state === 'working' && holdsWholeReport(turn.output, interactiveWorking)
  if (turn.error && !reported) {
    host.pausedByQuestion.delete(round.id)
    host.resumedFromStuck.delete(round.id)
    host.stick(round, round.state === 'picking' ? 'no_pick' : 'no_report', turn.error)
    host.save(task)
    host.pump()
    return
  }
  if (round.asking) {
    delete round.awaitingUser
    if (interactiveWorking) host.resumedFromStuck.delete(round.id)
    host.pausedByQuestion.add(round.id)
    return
  }
  if (structured && round.state === 'working') {
    round.structuredReport = true
    const parsed = parseRemoteStepReport(turn.output ?? '')
    if (
      questionIn(turn.output) !== null ||
      parsed.ok ||
      (interactiveWorking && parsed.reason !== 'missing')
    ) {
      host.pausedByQuestion.delete(round.id)
      host.resumedFromStuck.delete(round.id)
      host.settleLocalStructuredTurn(task.id, round.id, sessionId, turn.output ?? '')
      return
    }
  }
  if (turn.stepToolError && !structured && round.state === 'working') {
    host.stickMcpDisconnected(task, round, turn.stepToolError)
    return
  }
  if (interactiveWorking) {
    if (isStopIntent(userText)) {
      host.holdByUser(round, 'stopped')
    } else {
      host.pausedByQuestion.delete(round.id)
      host.resumedFromStuck.delete(round.id)
      host.userJoinedTurn.delete(round.id)
      host.turnUserText.delete(round.id)
      delete round.heldByUser
      round.awaitingUser = true
      round.reminded = false
    }
  } else {
    host.holdByUser(round, heldByUserForText(userText))
  }
  if (turn.output && turn.output.trim().length >= 12) {
    host.maybeGenerateStepTitle(task, round, turn.output)
  }
  host.save(task)
  host.pump()
}

export interface OwnTurnEndHost extends UserTurnEndHost {
  answering: Set<string>
  finishUnreportedTurn(task: TaskRecord, round: RoundRecord, sessionId: string): void
}

/** Settles a non-user (or question-answering) turn end on a live working/picking round. */
export function settleOwnTurnEnd(
  host: OwnTurnEndHost,
  task: TaskRecord,
  round: RoundRecord,
  sessionId: string,
  turn: UserTurnEndInput,
): void {
  if (task.status !== 'running') return
  if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
  if (round.state !== 'working' && round.state !== 'picking') return
  const joined = host.userJoinedTurn.has(round.id)
  const joinedText = host.userJoinedTurn.get(round.id) ?? turn.userText ?? null
  host.userJoinedTurn.delete(round.id)
  host.turnUserText.delete(round.id)
  host.answering.delete(round.id)
  if (round.question) {
    host.pausedByQuestion.delete(round.id)
    host.resumedFromStuck.delete(round.id)
    return
  }
  const structured = round.structuredReport === true || turn.structuredReport === true
  if (round.heldByUser !== undefined && !joined) {
    host.pausedByQuestion.delete(round.id)
    host.resumedFromStuck.delete(round.id)
    if (turn.cancelledByUser) {
      round.asking = false
      host.holdByUser(round, 'stopped')
      host.save(task)
      host.pump()
      return
    }
    if (
      structured &&
      round.state === 'working' &&
      !turn.cancelled &&
      !turn.error &&
      !turn.mcpDisconnected &&
      parseRemoteStepReport(turn.output ?? '').ok
    ) {
      round.structuredReport = true
      host.settleLocalStructuredTurn(task.id, round.id, sessionId, turn.output ?? '')
    }
    return
  }
  if (turn.cancelled) {
    if (turn.cancelledByUser) {
      round.asking = false
      host.holdByUser(round, 'stopped')
    } else {
      host.pausedByQuestion.delete(round.id)
      host.resumedFromStuck.delete(round.id)
      host.stick(round, round.state === 'picking' ? 'no_pick' : 'no_report', null)
    }
    host.save(task)
    host.pump()
    return
  }
  const interactiveWorking = round.state === 'working' && isInteractiveStep(task, round.stepId)
  if (turn.mcpDisconnected && !structured) {
    host.stickMcpDisconnected(task, round, turn.error)
    return
  }
  const reported =
    structured && round.state === 'working' && holdsWholeReport(turn.output, interactiveWorking)
  if (turn.error && !reported) {
    host.pausedByQuestion.delete(round.id)
    host.resumedFromStuck.delete(round.id)
    host.stick(round, round.state === 'picking' ? 'no_pick' : 'no_report', turn.error)
    host.save(task)
    host.pump()
    return
  }
  if (round.asking) {
    delete round.awaitingUser
    if (joined) host.userJoinedTurn.set(round.id, joinedText)
    host.pausedByQuestion.add(round.id)
    return
  }
  host.pausedByQuestion.delete(round.id)
  if (structured && round.state === 'working') {
    round.structuredReport = true
    const parsed = parseRemoteStepReport(turn.output ?? '')
    if (joined && questionIn(turn.output) === null && !parsed.ok) {
      if (interactiveWorking) {
        if (isStopIntent(joinedText)) {
          host.holdByUser(round, 'stopped')
        } else {
          delete round.heldByUser
          round.awaitingUser = true
          round.reminded = false
        }
      } else {
        host.holdByUser(round, heldByUserForText(joinedText))
      }
      host.save(task)
      host.pump()
      return
    }
    if (interactiveWorking && !parsed.ok && parsed.reason === 'missing') {
      delete round.heldByUser
      round.awaitingUser = true
      round.reminded = false
      host.save(task)
      host.pump()
      return
    }
    host.settleLocalStructuredTurn(task.id, round.id, sessionId, turn.output ?? '')
    return
  }
  if (turn.stepToolError && !structured && round.state === 'working') {
    host.stickMcpDisconnected(task, round, turn.stepToolError)
    return
  }
  if (turn.output && turn.output.trim().length >= 12) {
    host.maybeGenerateStepTitle(task, round, turn.output)
  }
  if (interactiveWorking) {
    if (joined && isStopIntent(joinedText)) {
      host.holdByUser(round, 'stopped')
    } else {
      delete round.heldByUser
      round.awaitingUser = true
      round.reminded = false
    }
    host.save(task)
    host.pump()
    return
  }
  if (joined) {
    host.holdByUser(round, heldByUserForText(joinedText))
    host.save(task)
    host.pump()
    return
  }
  host.finishUnreportedTurn(task, round, sessionId)
}

export interface RemoteInspectHoldInput {
  task: TaskRecord
  round: RoundRecord
  inspect: RemoteSessionInspect
  parsedOk: boolean
  documentError: string | null
  question: string | null
  remoteInteractive: boolean
}

/**
 * Evaluates user-cancel and user-spoke hold conditions during remote round inspection.
 * Returns `'held'` or `'stuck'` when the round is already settled, or `'continue'` to proceed.
 */
export function evaluateRemoteInspectHold(
  host: {
    holdByUser(round: RoundRecord, kind: HeldByUser): void
    stick(round: RoundRecord, reason: StuckReason, detail: string | null): void
  },
  input: RemoteInspectHoldInput,
): 'held' | 'stuck' | 'continue' {
  const { round, inspect, parsedOk, documentError, question, remoteInteractive } = input
  const summary = inspect.summary
  const alreadyHeld = round.heldByUser !== undefined
  const newUserTurn = hasNewRemoteUserTurn(round, summary)
  if (summary.lastTurn?.reason === 'cancelled') {
    if (summary.lastTurn.cancelledByUser === true) {
      round.asking = false
      host.holdByUser(round, 'stopped')
      recordRemoteUserTurnHandled(round, summary)
      return 'held'
    }
    if (alreadyHeld && !newUserTurn) return 'held'
    host.stick(round, 'no_report', null)
    return 'stuck'
  }
  if (
    !holdsWholeReport(inspect.lastReply, remoteInteractive) &&
    (summary.status === 'failed' || summary.lastTurn?.reason === 'failed')
  ) {
    if (alreadyHeld && !newUserTurn) return 'held'
    const detail = summary.lastTurn?.error ?? 'Remote step failed'
    host.stick(round, 'no_report', detail)
    return 'stuck'
  }
  const hadQuestion = round.question !== undefined
  if (hadQuestion) {
    takeAnswer(round)
    recordRemoteUserTurnHandled(round, summary)
    if (isStopIntent(inspect.lastUserText) && (!parsedOk || documentError !== null) && !question) {
      host.holdByUser(round, 'stopped')
      return 'held'
    }
    return 'continue'
  }
  if (!question && (!parsedOk || documentError !== null) && newUserTurn) {
    recordRemoteUserTurnHandled(round, summary)
    if (remoteInteractive) {
      if (isStopIntent(inspect.lastUserText)) {
        host.holdByUser(round, 'stopped')
      } else {
        delete round.heldByUser
        round.awaitingUser = true
        round.reminded = false
      }
      return 'held'
    }
    host.holdByUser(round, heldByUserForText(inspect.lastUserText))
    return 'held'
  }
  if ((!parsedOk || documentError !== null) && alreadyHeld && !newUserTurn) {
    return 'held'
  }
  return 'continue'
}
