// Helpers for extracting the user's own message text from prompts and session threads.

import type { LastTurn } from '@shared/agent-host'
import type { RemoteSessionInspect } from '@shared/host-dispatch'
import type { StopReason, ThreadEntry, UserContent } from '@shared/thread'
import { cutText } from '@shared/whole-text'
import type { SessionToolStatus } from '../artifacts/service'
import { t } from '../i18n'
import { REPORT_TOOL } from '../workflow/prompts'

const MAX_INSPECT_USER_TEXT = 200

/** Joins plain text parts of a user prompt, returning null when empty. */
export function userContentText(content: readonly UserContent[] | undefined): string | null {
  if (!content || content.length === 0) return null
  const parts = content.flatMap((item) => (item.type === 'text' ? [item.text] : []))
  const joined = parts.join('\n').trim()
  return joined ? joined : null
}

/** Extracts the latest own-user (non-Kettu, non-approval, non-delegated) text in `entries`. */
export function latestOwnUserText(entries: readonly ThreadEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (!entry || entry.kind !== 'user' || entry.kettu || entry.approval || entry.from) continue
    const text = userContentText(entry.content)
    if (text) return cutText(text, MAX_INSPECT_USER_TEXT)
  }
  return null
}

/** Whether a step turn was immediately preempted by a queued send-now / inter-session / step-stop prompt. */
export function isPreemptedCancelledStep(
  stopReason: string,
  chosen: boolean,
  chosenInterSession: boolean,
  queueLen: number,
  interLen: number,
  preemptedByStepStop = false,
): boolean {
  if (preemptedByStepStop && (stopReason === 'cancelled' || stopReason === 'end_turn')) {
    return true
  }
  return (
    stopReason === 'cancelled' && ((chosen && queueLen > 0) || (chosenInterSession && interLen > 0))
  )
}

/** Builds `record.lastTurn` for a completed turn, preserving user-initiated cancel metadata. */
export function buildFinishedLastTurn(
  stopReason: StopReason,
  turn: { startedAt: number; userCancelled?: boolean },
  endedAt: number,
): LastTurn {
  return {
    reason: stopReason,
    ...(stopReason === 'cancelled' && turn.userCancelled ? { cancelledByUser: true as const } : {}),
    endedAt,
    workedMs: Math.max(0, endedAt - turn.startedAt),
  }
}

/** Resolves step turn-end notification parameters for `endTurn`. */
export function stepTurnEndFlags(
  stopReason: StopReason,
  chosen: boolean,
  chosenInterSession: boolean,
  queueLen: number,
  interLen: number,
  userCancelled?: boolean,
  preemptedByStepStop = false,
): { skip: boolean; cancelled: boolean; cancelledByUser: boolean } {
  const skip = isPreemptedCancelledStep(
    stopReason,
    chosen,
    chosenInterSession,
    queueLen,
    interLen,
    preemptedByStepStop,
  )
  const cancelled = stopReason === 'cancelled' && !chosen && !chosenInterSession
  return { skip, cancelled, cancelledByUser: cancelled && Boolean(userCancelled) }
}

/** Builds the `RemoteSessionInspect` payload returned by `sessions.toolInspect`. */
export function buildRemoteSessionInspect(fields: {
  summary: RemoteSessionInspect['summary']
  lastReply: string | null
  lastUserText: string | null
  mode: RemoteSessionInspect['mode']
  permission: RemoteSessionInspect['permission']
  choices: RemoteSessionInspect['choices']
  held: boolean
  outside: boolean
  remoteStartedBy: RemoteSessionInspect['remoteStartedBy']
  runningWork: NonNullable<RemoteSessionInspect['runningWork']>
}): RemoteSessionInspect {
  return {
    summary: fields.summary,
    lastReply: fields.lastReply,
    ...(fields.lastUserText ? { lastUserText: fields.lastUserText } : {}),
    mode: fields.mode,
    ...(fields.permission ? { permission: fields.permission } : {}),
    choices: fields.choices,
    held: fields.held,
    outside: fields.outside,
    remoteStartedBy: fields.remoteStartedBy ?? null,
    ...(fields.runningWork.length > 0 ? { runningWork: fields.runningWork } : {}),
  }
}

/** Builds the `TaskSessionHooks.turnEnded` payload for a workflow step session. */
export function buildStepTurnEndedPayload(
  live: {
    id: string
    userTurn: boolean
    stepStructuredReport?: boolean
    record: { agentId: import('@shared/thread').AgentId }
  },
  turn: { lastUserText?: string | null } | null | undefined,
  cancelled: boolean,
  error: string | null | undefined,
  cancelledByUser: boolean,
  deps: {
    stepTools?: SessionToolStatus | null
    didMcpFallback: (sessionId: string) => boolean
    fallbackDescription: (agentId: import('@shared/thread').AgentId) => string
    limit: Parameters<import('../workflow/engine').TaskSessionHooks['turnEnded']>[1]['limit']
    output: string | null
  },
): Parameters<import('../workflow/engine').TaskSessionHooks['turnEnded']>[1] {
  const structuredReport = Boolean(live.stepStructuredReport)
  const mcpDisconnected = !cancelled && !error && !structuredReport && deps.didMcpFallback(live.id)
  const effectiveError =
    error || (mcpDisconnected ? deps.fallbackDescription(live.record.agentId) : null)
  const tools = deps.stepTools
  let stepToolError: string | undefined
  if (!cancelled && !effectiveError && !structuredReport && tools && !tools.shared) {
    if (!tools.connected) stepToolError = t('notice.mcp.stepDisconnected')
    else if (
      tools.listedTools &&
      !tools.listedTools.includes(REPORT_TOOL) &&
      !tools.reportViaGateway
    ) {
      stepToolError = t('notice.mcp.stepReportMissing')
    }
  }
  return {
    byUser: live.userTurn,
    ...(stepToolError ? { stepToolError } : {}),
    ...(cancelled ? { cancelled: true } : {}),
    ...(cancelledByUser ? { cancelledByUser: true } : {}),
    ...(turn?.lastUserText ? { userText: turn.lastUserText } : {}),
    ...(effectiveError ? { error: effectiveError } : {}),
    ...(mcpDisconnected ? { mcpDisconnected: true } : {}),
    limit: deps.limit,
    ...(deps.output !== null ? { output: deps.output } : {}),
    ...(structuredReport ? { structuredReport: true } : {}),
  }
}

/** Records own-user message text onto an active turn and notifies the workflow task engine. */
export function notifyStepUserJoin(
  live: { id: string; turn?: { ended: boolean; lastUserText?: string | null } | null },
  content: readonly UserContent[] | undefined,
  task: { userJoined?: (sessionId: string, text?: string | null) => void } | null | undefined,
): void {
  const text = userContentText(content)
  if (text && live.turn && !live.turn.ended) live.turn.lastUserText = text
  task?.userJoined?.(live.id, text)
}

/** Reads the latest own-user text from a live thread or a stored session when `userTurnAt` is set. */
export async function readLatestOwnUserText(
  liveEntries: readonly ThreadEntry[] | null,
  hasUserTurn: boolean,
  readStored: () => Promise<{ entries: { entry: ThreadEntry }[] } | null>,
): Promise<string | null> {
  if (liveEntries) return latestOwnUserText(liveEntries)
  if (!hasUserTurn) return null
  const stored = await readStored()
  return stored ? latestOwnUserText(stored.entries.map((item) => item.entry)) : null
}
