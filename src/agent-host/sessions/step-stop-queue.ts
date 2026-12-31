// Immediate stop handling when the user sends a plain-text stop message via `sessions.queue`
// into a running local workflow step session, plus queued send-now / cancel-to-send-next orchestration.

import type { QueuedPrompt, UserContent } from '@shared/thread'
import { isStopIntent } from '@shared/workflow-stop-intent'
import { HostError } from '../errors'
import { t } from '../i18n'
import { canSend } from './agent-tasks'
import type { Live, Turn } from './live'
import { notQueued } from './prompt-queue'
import { isOwnPrompt } from './prompt-sender'
import { userContentText } from './step-user-text'

export interface StepStopQueueHost {
  onUserPrompt?(sessionId: string): void
  resolveInboxOnContinuation(sessionId: string, excludeTurnId: string | undefined): void
  stopSuggesting(sessionId: string): void
  clearInterrupted(sessionId: string): boolean
  isAutoReportItem(item: QueuedPrompt): boolean
  update(live: Live, changes: Record<string, unknown>): void
  persist(live: Live): void
  writeIndexNow(): void
  touch(sessionId: string): void
  flushPatches(live: Live): void
  pauseQueue(live: Live): void
  prioritizeQueuedItem(live: Live, item: QueuedPrompt, itemId: string, drain?: boolean): void
  drainQueue(live: Live, chosen?: boolean): void
  drainNextAfterTurn(live: Live): void
  supportsSteering(live: Live): boolean
  activatePort?(
    portId: string | undefined,
    sessionId: string,
    expectedEpoch?: number,
  ): number | undefined
  logDeferredSteerWarn?(sessionId: string, itemId: string, error: unknown): void
  steerItemWithOutcome(
    live: Live,
    itemId: string,
    byUser: boolean,
    options?: { quickReply?: true },
    portId?: string,
    portEpoch?: number,
  ): Promise<'steered' | 'cancelled' | 'promptRequired' | 'blocked' | 'deferred'>
  cancel(sessionId: string, options?: { byUser?: boolean }): Promise<void>
}

/** True when `content` is a plain-text stop request with no attachments or comment batches. */
export function isPlainTextStopPrompt(
  content: readonly UserContent[],
  comments?: unknown,
  commentBatch?: unknown,
): boolean {
  if (comments !== undefined || commentBatch !== undefined) return false
  if (content.length === 0 || content.some((block) => block.type !== 'text')) return false
  return isStopIntent(userContentText(content))
}

/**
 * Whether an incoming `sessions.queue` call should immediately stop an active local workflow step
 * instead of sitting in the FIFO queue until the current turn ends.
 */
export function isActiveStepStopPrompt(params: {
  sessionId: string
  content: readonly UserContent[]
  options?: { kettu?: true; from?: unknown; channel?: unknown; commentBatch?: unknown }
  comments?: unknown
  workflowStepActive?: (sessionId: string) => boolean
}): boolean {
  const { sessionId, content, options, comments, workflowStepActive } = params
  if (!isOwnPrompt(options as Parameters<typeof isOwnPrompt>[0])) return false
  if (!workflowStepActive?.(sessionId)) return false
  return isPlainTextStopPrompt(content, comments, options?.commentBatch)
}

/** Whether an ending turn is handing off directly to a queued step-stop prompt. */
export function isPreemptedByStepStop(live: Live, chosen: boolean): boolean {
  return (
    chosen &&
    Boolean(live.stepStopItemId && live.thread.session.queue[0]?.id === live.stepStopItemId)
  )
}

/** Transfers step-stop tracking from the queued item onto the newly opened follow-up turn. */
export function markStepStopTurn(live: Live, itemId: string): void {
  if (live.stepStopItemId !== itemId) return
  live.stepStopItemId = null
  if (live.turn) live.turn.stepStopped = true
}

async function cancelToSendNext(
  host: StepStopQueueHost,
  live: Live,
  byUser = false,
  item?: QueuedPrompt,
  portId?: string,
  activate = true,
  portEpoch?: number,
): Promise<'interrupted'> {
  const actingPort = portId ?? (item ? live.queuedBy.get(item.id) : undefined)
  const isUserItem = Boolean(item && !item.approval && !item.kettu && !item.from)
  const resolvedEpoch =
    activate && isUserItem
      ? (portEpoch ??
        (host.activatePort ? (host.activatePort(actingPort, live.id) ?? 0) : undefined))
      : portEpoch
  live.sendNext = true
  try {
    await host.cancel(live.id, { byUser })
  } catch (error) {
    live.sendNext = false
    throw error
  }
  if (activate && isUserItem) {
    host.activatePort?.(actingPort, live.id, resolvedEpoch)
  }
  return 'interrupted'
}

export async function fallbackCancelForQueuedItem(
  host: StepStopQueueHost,
  live: Live,
  itemId: string,
  portId?: string,
  activate = true,
  portEpoch?: number,
): Promise<'interrupted' | 'queued'> {
  const item = live.thread.session.queue.find((i) => i.id === itemId)
  if (!live.turn || live.turn.ended || canSend(live.thread.session.status) || !item) {
    return 'queued'
  }
  return cancelToSendNext(host, live, false, item, portId, activate, portEpoch)
}

export async function steerQueuedOrInterrupt(
  host: StepStopQueueHost,
  live: Live,
  itemId: string,
  options?: { quickReply?: true },
  portId?: string,
  portEpoch?: number,
): Promise<void> {
  let resolvedEpoch = portEpoch
  if (resolvedEpoch === undefined && host.activatePort) {
    const item = live.thread.session.queue.find((i) => i.id === itemId)
    if (item && live.turn && !live.turn.ended && !item.approval && !item.kettu && !item.from) {
      const due = live.kettuQueued.get(itemId)?.due
      if (!due || due()) {
        resolvedEpoch = host.activatePort(portId ?? live.queuedBy.get(itemId), live.id) ?? 0
      }
    }
  }
  const outcome = await host.steerItemWithOutcome(
    live,
    itemId,
    true,
    options,
    portId,
    resolvedEpoch,
  )
  if (outcome === 'promptRequired') {
    await fallbackCancelForQueuedItem(host, live, itemId, portId, true, resolvedEpoch)
  } else if (outcome === 'deferred' && live.turn && !live.turn.ended) {
    ;(live.turn.deferredSteers ??= new Map()).set(itemId, {
      ...(options ?? {}),
      ...(portId ? { portId } : {}),
      ...(resolvedEpoch !== undefined ? { portEpoch: resolvedEpoch } : {}),
    })
  }
}

export function drainDeferredQueuedSteers(host: StepStopQueueHost, live: Live, turn: Turn): void {
  const entries = [...(turn.deferredSteers?.entries() ?? [])]
  turn.deferredSteers?.clear()
  void (async () => {
    for (const [itemId, options] of entries) {
      if (live.turn !== turn || turn.ended) return
      if (!live.thread.session.queue.some((item) => item.id === itemId)) continue
      try {
        await steerQueuedOrInterrupt(
          host,
          live,
          itemId,
          options.quickReply ? { quickReply: true } : undefined,
          options.portId,
          options.portEpoch,
        )
        host.flushPatches(live)
      } catch (error) {
        host.logDeferredSteerWarn?.(live.id, itemId, error)
      }
    }
  })()
}

/** Send now on a live session; `queued` when the turn was ending and the prompt stays first. */
export async function sendQueuedItemNow(
  host: StepStopQueueHost,
  live: Live,
  itemId: string,
  portId?: string,
  byUser = true,
  entryEpoch?: number,
): Promise<'steered' | 'interrupted' | 'queued'> {
  const entryItem = byUser ? live.thread.session.queue.find((i) => i.id === itemId) : undefined
  let portEpoch = entryEpoch
  if (
    entryItem &&
    live.turn &&
    !live.turn.ended &&
    !entryItem.approval &&
    !entryItem.kettu &&
    !entryItem.from
  ) {
    const due = live.kettuQueued.get(itemId)?.due
    if (!due || due()) {
      portEpoch = host.activatePort
        ? (host.activatePort(portId ?? live.queuedBy.get(itemId), live.id, portEpoch) ?? 0)
        : portEpoch
    }
  }
  if (live.applyingPendingSwitch) await live.applyingPendingSwitch.catch(() => {})
  const hasPendingSwitch = live.pendingModelSwitch !== null || live.pendingProviderSwitch !== null
  if (!hasPendingSwitch && host.supportsSteering(live)) {
    const steerOutcome = await host.steerItemWithOutcome(
      live,
      itemId,
      byUser,
      undefined,
      portId,
      portEpoch,
    )
    if (steerOutcome === 'steered') return 'steered'
    if (steerOutcome === 'cancelled') return 'queued'
    return fallbackCancelForQueuedItem(host, live, itemId, portId, byUser, portEpoch)
  }
  const item = live.thread.session.queue.find((i) => i.id === itemId)
  if (!item) throw notQueued()
  if (!live.turn || live.turn.ended) throw new HostError('busy', t('session.noTurn'))
  if (byUser && !item.approval && !item.kettu && !item.from && host.activatePort) {
    portEpoch = host.activatePort(portId ?? live.queuedBy.get(item.id), live.id, portEpoch) ?? 0
  }
  host.prioritizeQueuedItem(live, item, itemId, false)
  return cancelToSendNext(host, live, false, item, portId, byUser, portEpoch)
}

/**
 * Appends `item` into `live`'s queue and either immediately dispatches it as an active workflow
 * step stop (pausing any trailing queued items) or drains normally when the session is free.
 */
export async function enqueueQueuedPrompt(
  host: StepStopQueueHost,
  live: Live,
  item: QueuedPrompt,
  params: {
    kettu?: true
    from?: unknown
    portId?: string
    portEpoch?: number
    language?: string
    stepStop: boolean
  },
): Promise<{ itemId: string | null }> {
  const { kettu, from, portId, language, stepStop } = params
  let resolvedEpoch = params.portEpoch
  if (!kettu && !from) {
    if (!item.approval && host.activatePort) {
      resolvedEpoch = host.activatePort(portId, live.id, resolvedEpoch) ?? 0
    }
    host.onUserPrompt?.(live.id)
    const excludeTurnId = live.turn && !live.turn.ended ? live.turn.turnId : undefined
    host.resolveInboxOnContinuation(live.id, excludeTurnId)
  }
  if (portId !== undefined) live.queuedBy.set(item.id, portId)
  if (language !== undefined) live.queuedLanguages.set(item.id, language)
  host.stopSuggesting(live.id)
  const clearedInterrupted = host.clearInterrupted(live.id)
  const { queue } = live.thread.session
  // Keep user-initiated messages ahead of any legacy completion reports already in queue.
  const insertAt = !kettu && !from ? queue.findIndex((queued) => host.isAutoReportItem(queued)) : -1
  const nextQueue =
    insertAt === -1
      ? [...queue, item]
      : [...queue.slice(0, insertAt), item, ...queue.slice(insertAt)]
  host.update(live, {
    queue: nextQueue,
    ...(live.thread.session.suggestion ? { suggestion: null } : {}),
    ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
    ...(clearedInterrupted ? { interrupted: null } : {}),
  })
  host.persist(live)
  if (clearedInterrupted) host.writeIndexNow()
  host.touch(live.id)
  const stillQueued = () => live.thread.session.queue.some((queued) => queued.id === item.id)
  if (!stepStop) {
    if (canSend(live.thread.session.status) && !live.thread.session.queuePaused) {
      host.drainNextAfterTurn(live)
      if (!stillQueued()) return { itemId: null }
    }
    return { itemId: item.id }
  }
  // Active local workflow step stop: always interrupt (never steer, since steering waits for the
  // active tool call to finish), send the stop message next, and keep remaining queue paused.
  if (live.thread.session.queue.length > 1) host.pauseQueue(live)
  live.stepStopItemId = item.id
  if (live.applyingPendingSwitch) await live.applyingPendingSwitch.catch(() => {})
  if (live.turn && !live.turn.ended && stillQueued()) {
    try {
      host.prioritizeQueuedItem(live, item, item.id, false)
      await cancelToSendNext(host, live, true, item, portId, !kettu && !from, resolvedEpoch)
      if (stillQueued()) {
        if (live.thread.session.queue.length > 1) host.pauseQueue(live)
        if (canSend(live.thread.session.status)) {
          host.prioritizeQueuedItem(live, item, item.id, false)
          host.drainQueue(live, true)
        }
      }
      host.persist(live)
      host.touch(live.id)
      host.flushPatches(live)
      return { itemId: stillQueued() ? item.id : null }
    } catch (error) {
      if (!stillQueued() || !canSend(live.thread.session.status)) {
        if (live.stepStopItemId === item.id) live.stepStopItemId = null
        throw error
      }
    }
  }
  if (canSend(live.thread.session.status) && stillQueued()) {
    host.prioritizeQueuedItem(live, item, item.id, false)
    if (live.thread.session.queue.length > 1) host.pauseQueue(live)
    host.drainQueue(live, true)
    host.persist(live)
    host.touch(live.id)
    host.flushPatches(live)
    return { itemId: stillQueued() ? item.id : null }
  }
  return { itemId: stillQueued() ? item.id : null }
}
