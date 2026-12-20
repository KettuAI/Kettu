// Web client coordinator for host update restarts and timing confirmations (`updates.restart` ->
// `awaiting_confirmation` -> `updates.confirm`). Keeps Web UpdateDialog behavior aligned with
// Desktop while guarding legacy hosts, ownership boundaries, and unseen unsaved desktop files.

import type { HostInfo } from '@shared/remote/host-admin'
import {
  canAnswerUpdateConfirmation,
  isConfirmationOutcomeSatisfied,
  UpdateRestartError,
  type UpdateConfirmationAction,
  type UpdateConfirmationRequest,
  type UpdateStatus,
} from '@shared/updates'
import type { AdminCall } from './themes'

const DEFAULT_TRANSITION_TIMEOUT_MS = 15_000
const DEFAULT_POLL_INTERVAL_MS = 500
const DEFAULT_CONFIRM_TIMEOUT_MS = 25_000

export interface WebUpdateControllerDeps {
  admin: AdminCall
  onAdminChanged: (listener: (status: UpdateStatus) => void) => () => void
  getHostInfo: () => Promise<HostInfo | null>
  getCachedHostInfo: () => HostInfo | null
  getSelfDeviceId: () => string | null
  /** Maximum wait for `accepted` to settle into `awaiting_confirmation` or a terminal/next phase. */
  transitionTimeoutMs?: number
  /** Fallback `updates.status` poll interval while still in `accepted`. */
  pollIntervalMs?: number
  /** Maximum wait for `updates.confirm` to reply. */
  confirmTimeoutMs?: number
}

export interface WebUpdateController {
  getStatus(): Promise<UpdateStatus>
  check(): Promise<UpdateStatus>
  download(): Promise<void>
  cancel(): Promise<void>
  restart(): Promise<void>
  restartConfirmed(): Promise<void>
  restartWhenIdle(): Promise<void>
  cancelRestartWhenIdle(): Promise<void>
  onChanged(listener: (status: UpdateStatus) => void): () => void
}

function isPostConfirmationPhase(phase: UpdateStatus['phase']): boolean {
  return (
    phase === 'waiting_for_idle' ||
    phase === 'awaiting_host_confirmation' ||
    phase === 'restarting' ||
    phase === 'cancelled' ||
    phase === 'failed'
  )
}

function isStaleReturnedStatus(
  returned: UpdateStatus,
  current: UpdateStatus | null,
  allowAcceptedOverConfirmation = false,
): boolean {
  if (!current) return false
  if (
    returned.phase === 'accepted' &&
    returned.requestId &&
    current.requestId === returned.requestId &&
    ((!allowAcceptedOverConfirmation && current.phase === 'awaiting_confirmation') ||
      isPostConfirmationPhase(current.phase))
  ) {
    return true
  }
  if (
    returned.phase === 'awaiting_confirmation' &&
    returned.confirmation?.requestId &&
    current.requestId === returned.confirmation.requestId &&
    !current.confirmation &&
    isPostConfirmationPhase(current.phase)
  ) {
    return true
  }
  return false
}

function rpcErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code?: unknown }).code ?? '')
  }
  return ''
}

function statusFailureMessage(status: UpdateStatus, fallback: string): string {
  if (status.outcome?.message) return status.outcome.message
  if (status.state.kind === 'error' && status.state.message) return status.state.message
  return fallback
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function isDownloadOrMovePhase(status: UpdateStatus): boolean {
  return (
    status.phase === 'downloading' ||
    status.phase === 'moving' ||
    status.state.kind === 'downloading' ||
    status.state.kind === 'moving'
  )
}

function isFailedStatus(status: UpdateStatus): boolean {
  return status.phase === 'failed' || status.state.kind === 'error'
}

export function createWebUpdateController(deps: WebUpdateControllerDeps): WebUpdateController {
  const transitionTimeoutMs = deps.transitionTimeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS

  let latestStatus: UpdateStatus | null = null
  let observedRemoteUpdateFlow = false
  const externalListeners = new Set<(status: UpdateStatus) => void>()
  const internalListeners = new Set<(status: UpdateStatus) => void>()

  const notifyAll = (status: UpdateStatus): void => {
    latestStatus = status
    if (status.phase !== undefined) observedRemoteUpdateFlow = true
    for (const listener of internalListeners) listener(status)
    for (const listener of externalListeners) listener(status)
  }

  const applyReturnedStatus = (
    status: UpdateStatus | null | undefined,
    options?: { emit?: boolean; allowAcceptedOverConfirmation?: boolean },
  ): void => {
    if (!status) return
    if (status.phase !== undefined) observedRemoteUpdateFlow = true
    if (isStaleReturnedStatus(status, latestStatus, options?.allowAcceptedOverConfirmation)) {
      return
    }
    latestStatus = status
    if (options?.emit !== false) {
      for (const listener of internalListeners) listener(status)
      for (const listener of externalListeners) listener(status)
    }
  }

  deps.onAdminChanged((status) => {
    notifyAll(status)
  })

  const subscribeInternal = (listener: (status: UpdateStatus) => void): (() => void) => {
    internalListeners.add(listener)
    return () => internalListeners.delete(listener)
  }

  const refreshStatusBestEffort = async (): Promise<UpdateStatus | null> => {
    try {
      const next = await deps.admin('updates.status')
      applyReturnedStatus(next)
      return next
    } catch {
      return null
    }
  }

  /**
   * Sends `updates.restart` while already subscribed to `updates.changed`, then waits for any
   * asynchronous `accepted` transition to settle into `awaiting_confirmation`, `restarting`,
   * `waiting_for_idle`, `downloading`, or a terminal state.
   */
  const initiateRestart = async (): Promise<UpdateStatus> => {
    const preReplyEvents: UpdateStatus[] = []
    let postReplyWaiter: ((status: UpdateStatus) => void) | null = null
    let replyReceived = false
    const unsubscribe = subscribeInternal((next) => {
      if (!replyReceived) {
        preReplyEvents.push(next)
      } else {
        postReplyWaiter?.(next)
      }
    })

    try {
      const reply = await deps.admin('updates.restart')
      replyReceived = true
      applyReturnedStatus(reply)

      // Legacy hosts omit `phase` entirely and perform restart directly on `updates.restart`.
      if (reply.phase === undefined) {
        return reply
      }

      const requestId = reply.requestId ?? reply.confirmation?.requestId ?? null
      const matchesPreReply = (ev: UpdateStatus): boolean => {
        if (ev.phase === 'accepted') return false
        if (!requestId) return true
        return ev.requestId === requestId || ev.confirmation?.requestId === requestId
      }

      for (let i = preReplyEvents.length - 1; i >= 0; i--) {
        const candidate = preReplyEvents[i]!
        if (matchesPreReply(candidate)) {
          return candidate
        }
      }

      if (reply.phase !== 'accepted') {
        return reply
      }

      // Check whether `latestStatus` already progressed during `applyReturnedStatus`.
      if (latestStatus && latestStatus.phase !== 'accepted' && matchesPreReply(latestStatus)) {
        return latestStatus
      }

      return await new Promise<UpdateStatus>((resolve, reject) => {
        let settled = false
        let polling = false

        const finish = (fn: () => void): void => {
          if (settled) return
          settled = true
          postReplyWaiter = null
          clearInterval(pollTimer)
          clearTimeout(timeoutTimer)
          fn()
        }

        const handleCandidate = (candidate: UpdateStatus): void => {
          if (candidate.phase === 'accepted') return
          finish(() => resolve(candidate))
        }

        postReplyWaiter = handleCandidate

        const pollTimer = setInterval(() => {
          if (settled || polling) return
          polling = true
          void deps
            .admin('updates.status')
            .then((polled) => {
              polling = false
              if (settled) return
              applyReturnedStatus(polled)
              handleCandidate(polled)
            })
            .catch(() => {
              polling = false
            })
        }, pollIntervalMs)

        const timeoutTimer = setTimeout(() => {
          finish(() =>
            reject(
              new UpdateRestartError(
                'confirmation_timeout',
                'Timed out waiting for the host to prepare update confirmation',
              ),
            ),
          )
        }, transitionTimeoutMs)
      })
    } finally {
      unsubscribe()
    }
  }

  type ConfirmResult = { status: 'done' } | { status: 'retry'; refreshed: UpdateStatus }

  const sendConfirm = async (
    confirmation: UpdateConfirmationRequest,
    action: Extract<UpdateConfirmationAction, 'now' | 'whenIdle'>,
    allowConflictFallback: boolean,
  ): Promise<ConfirmResult> => {
    const selfDeviceId = deps.getSelfDeviceId()
    if (!canAnswerUpdateConfirmation(confirmation, selfDeviceId)) {
      throw new UpdateRestartError(
        'confirmation_other_initiator',
        'Another device or the host computer is currently confirming this update',
      )
    }
    if (!confirmation.choices.includes(action)) {
      if (action === 'whenIdle') {
        throw new UpdateRestartError(
          'when_idle_disallowed',
          'The host cannot wait for running tasks to finish right now',
        )
      }
      throw new UpdateRestartError(
        'confirmation_not_applied',
        `Action "${action}" is not allowed for this update request`,
      )
    }

    try {
      const next = await withTimeout(
        deps.admin('updates.confirm', { requestId: confirmation.requestId, action }),
        confirmTimeoutMs,
        () =>
          new UpdateRestartError(
            'confirmation_timeout',
            'Timed out waiting for the host to apply the selected restart timing',
          ),
      )

      if (next) {
        if (isFailedStatus(next)) {
          applyReturnedStatus(next, { allowAcceptedOverConfirmation: true })
          throw new UpdateRestartError(
            'restart_failed',
            statusFailureMessage(next, 'Could not confirm update restart'),
          )
        }

        const returnedStaleConfirmation =
          next.phase === 'awaiting_confirmation' &&
          next.confirmation?.requestId === confirmation.requestId
        if (returnedStaleConfirmation) {
          const current = latestStatus
          if (
            current &&
            current.requestId === confirmation.requestId &&
            isConfirmationOutcomeSatisfied(action, current, false)
          ) {
            return { status: 'done' }
          }
          const refreshed = await deps.admin('updates.status')
          applyReturnedStatus(refreshed, { allowAcceptedOverConfirmation: true })
          if (isFailedStatus(refreshed)) {
            throw new UpdateRestartError(
              'restart_failed',
              statusFailureMessage(refreshed, 'Could not confirm update restart'),
            )
          }
          if (isConfirmationOutcomeSatisfied(action, refreshed, false)) {
            return { status: 'done' }
          }
          throw new UpdateRestartError(
            'confirmation_not_applied',
            statusFailureMessage(refreshed, 'The host did not apply the selected restart timing'),
          )
        }

        applyReturnedStatus(next, { allowAcceptedOverConfirmation: true })
      }

      const effective = latestStatus ?? next
      if (effective && isFailedStatus(effective)) {
        throw new UpdateRestartError(
          'restart_failed',
          statusFailureMessage(effective, 'Could not confirm update restart'),
        )
      }
      if (!isConfirmationOutcomeSatisfied(action, effective, false)) {
        throw new UpdateRestartError(
          'confirmation_not_applied',
          effective
            ? statusFailureMessage(effective, 'The host did not apply the selected restart timing')
            : 'The host did not apply the selected restart timing',
        )
      }
      return { status: 'done' }
    } catch (error) {
      if (error instanceof UpdateRestartError) throw error

      // If `updates.changed` already confirmed the transition (for example, the host immediately
      // dropped the socket to restart), treat the action as completed.
      if (
        latestStatus?.requestId === confirmation.requestId &&
        isConfirmationOutcomeSatisfied(action, latestStatus, false)
      ) {
        return { status: 'done' }
      }

      const code = rpcErrorCode(error)
      if (code === 'unknown_method' && action === 'whenIdle') {
        throw new UpdateRestartError(
          'when_idle_unsupported',
          'This host does not support restarting once sessions finish',
        )
      }
      if (code === 'forbidden') {
        const refreshed = await refreshStatusBestEffort()
        if (
          refreshed?.phase === 'awaiting_confirmation' &&
          refreshed.confirmation &&
          !canAnswerUpdateConfirmation(refreshed.confirmation, deps.getSelfDeviceId())
        ) {
          throw new UpdateRestartError(
            'confirmation_other_initiator',
            'Another device or the host computer is currently confirming this update',
          )
        }
        throw error
      }
      if (code === 'conflict') {
        const refreshed = await refreshStatusBestEffort()
        if (refreshed) {
          if (isConfirmationOutcomeSatisfied(action, refreshed, false)) {
            return { status: 'done' }
          }
          if (
            allowConflictFallback &&
            (refreshed.phase === 'ready' ||
              refreshed.phase === 'cancelled' ||
              (refreshed.phase === 'awaiting_confirmation' &&
                refreshed.confirmation &&
                refreshed.confirmation.requestId !== confirmation.requestId))
          ) {
            return { status: 'retry', refreshed }
          }
        }
        throw error
      }
      throw error
    }
  }

  const settleNowFromStatus = async (
    current: UpdateStatus,
    hadPendingUnsavedConfirmation: boolean,
  ): Promise<void> => {
    if (current.phase === undefined) return
    if (isConfirmationOutcomeSatisfied('now', current, false) || isDownloadOrMovePhase(current)) {
      return
    }
    if (isFailedStatus(current)) {
      throw new UpdateRestartError(
        'restart_failed',
        statusFailureMessage(current, 'Could not restart to update'),
      )
    }
    if (current.phase === 'cancelled') {
      throw new UpdateRestartError(
        'restart_failed',
        statusFailureMessage(current, 'Update restart was cancelled'),
      )
    }
    if (current.phase === 'awaiting_confirmation' && current.confirmation) {
      if (!canAnswerUpdateConfirmation(current.confirmation, deps.getSelfDeviceId())) {
        throw new UpdateRestartError(
          'confirmation_other_initiator',
          'Another device or the host computer is currently confirming this update',
        )
      }
      // Never silently discard unseen unsaved desktop files on the first click; surface the
      // host's confirmation snapshot in UpdateDialog so the user confirms explicitly.
      if (current.confirmation.busy.unsavedFiles > 0 && !hadPendingUnsavedConfirmation) {
        throw new UpdateRestartError(
          'unsaved_files_confirmation_required',
          'The host has unsaved files that require explicit confirmation before restarting',
        )
      }
      await sendConfirm(current.confirmation, 'now', false)
      return
    }
    throw new UpdateRestartError(
      'confirmation_not_applied',
      statusFailureMessage(current, 'The host did not start restarting to update'),
    )
  }

  const settleWhenIdleFromStatus = async (current: UpdateStatus): Promise<void> => {
    if (current.phase === undefined) {
      throw new UpdateRestartError(
        'when_idle_unsupported',
        'This host does not support restarting once sessions finish',
      )
    }
    if (
      isConfirmationOutcomeSatisfied('whenIdle', current, false) ||
      isDownloadOrMovePhase(current)
    ) {
      return
    }
    if (isFailedStatus(current)) {
      throw new UpdateRestartError(
        'restart_failed',
        statusFailureMessage(current, 'Could not schedule restart when idle'),
      )
    }
    if (current.phase === 'cancelled') {
      throw new UpdateRestartError(
        'restart_failed',
        statusFailureMessage(current, 'Update restart was cancelled'),
      )
    }
    if (current.phase === 'awaiting_confirmation' && current.confirmation) {
      await sendConfirm(current.confirmation, 'whenIdle', false)
      return
    }
    throw new UpdateRestartError(
      'confirmation_not_applied',
      statusFailureMessage(current, 'The host did not schedule waiting to restart'),
    )
  }

  return {
    async getStatus(): Promise<UpdateStatus> {
      const status = await deps.admin('updates.status')
      applyReturnedStatus(status, { emit: false })
      return status
    },

    async check(): Promise<UpdateStatus> {
      const status = await deps.admin('updates.check')
      applyReturnedStatus(status, { emit: false })
      return status
    },

    async download(): Promise<void> {
      const next = await deps.admin('updates.download')
      applyReturnedStatus(next)
    },

    async cancel(): Promise<void> {
      const activeConfirmation =
        latestStatus?.phase === 'awaiting_confirmation' ? latestStatus.confirmation : null
      if (
        activeConfirmation &&
        canAnswerUpdateConfirmation(activeConfirmation, deps.getSelfDeviceId())
      ) {
        try {
          const next = await deps.admin('updates.confirm', {
            requestId: activeConfirmation.requestId,
            action: 'cancel',
          })
          applyReturnedStatus(next, { allowAcceptedOverConfirmation: true })
          return
        } catch (error) {
          const code = rpcErrorCode(error)
          if (code === 'conflict') {
            await refreshStatusBestEffort()
            return
          }
          if (code !== 'unknown_method') throw error
        }
      }
      const next = await deps.admin('updates.cancel')
      applyReturnedStatus(next)
    },

    async restart(): Promise<void> {
      const current = await initiateRestart()
      if (current.phase === undefined) return
      if (isConfirmationOutcomeSatisfied('now', current, false) || isDownloadOrMovePhase(current)) {
        return
      }
      if (isFailedStatus(current)) {
        throw new UpdateRestartError(
          'restart_failed',
          statusFailureMessage(current, 'Could not restart to update'),
        )
      }
      if (current.phase === 'cancelled') {
        throw new UpdateRestartError(
          'restart_failed',
          statusFailureMessage(current, 'Update restart was cancelled'),
        )
      }
      if (current.phase === 'awaiting_confirmation' && current.confirmation) {
        if (!canAnswerUpdateConfirmation(current.confirmation, deps.getSelfDeviceId())) {
          throw new UpdateRestartError(
            'confirmation_other_initiator',
            'Another device or the host computer is currently confirming this update',
          )
        }
        throw new UpdateRestartError(
          'confirmation_required',
          'Running work on the host requires restart confirmation',
        )
      }
      if (current.phase === 'waiting_for_idle') {
        throw new UpdateRestartError(
          'confirmation_required',
          'Update restart is waiting for running work to finish',
        )
      }
      throw new UpdateRestartError(
        'confirmation_not_applied',
        statusFailureMessage(current, 'The host did not start restarting to update'),
      )
    },

    async restartConfirmed(): Promise<void> {
      const existing =
        latestStatus?.phase === 'awaiting_confirmation' ? latestStatus.confirmation : null
      const hadPendingUnsaved = Boolean(
        existing &&
        existing.busy.unsavedFiles > 0 &&
        canAnswerUpdateConfirmation(existing, deps.getSelfDeviceId()),
      )
      if (existing && canAnswerUpdateConfirmation(existing, deps.getSelfDeviceId())) {
        const result = await sendConfirm(existing, 'now', true)
        if (result.status === 'done') return
        if (result.refreshed.phase === 'awaiting_confirmation' && result.refreshed.confirmation) {
          await settleNowFromStatus(result.refreshed, hadPendingUnsaved)
          return
        }
      }

      let current = await initiateRestart()
      if (current.phase === 'waiting_for_idle') {
        // Older service daemons return `waiting_for_idle` unchanged on `updates.restart`; cancel
        // the active wait first and re-request restart so "Restart now" takes effect cleanly.
        const cancelled = await deps.admin('updates.cancel')
        applyReturnedStatus(cancelled)
        current = await initiateRestart()
      }
      await settleNowFromStatus(current, hadPendingUnsaved)
    },

    async restartWhenIdle(): Promise<void> {
      if (latestStatus?.phase === 'waiting_for_idle' || latestStatus?.restartWhenIdle != null) {
        return
      }
      const existing =
        latestStatus?.phase === 'awaiting_confirmation' ? latestStatus.confirmation : null
      if (existing && canAnswerUpdateConfirmation(existing, deps.getSelfDeviceId())) {
        const result = await sendConfirm(existing, 'whenIdle', true)
        if (result.status === 'done') return
        if (result.refreshed.phase === 'awaiting_confirmation' && result.refreshed.confirmation) {
          await settleWhenIdleFromStatus(result.refreshed)
          return
        }
      }

      // Guard before calling `updates.restart` so older hosts without `remoteUpdateFlow` are
      // never triggered into an immediate restart when the user asked to wait for idle.
      const info = deps.getCachedHostInfo() ?? (await deps.getHostInfo())
      const supportsFlow = info !== null ? info.remoteUpdateFlow === true : observedRemoteUpdateFlow
      if (!supportsFlow) {
        throw new UpdateRestartError(
          'when_idle_unsupported',
          'This host does not support restarting once sessions finish',
        )
      }

      const current = await initiateRestart()
      await settleWhenIdleFromStatus(current)
    },

    async cancelRestartWhenIdle(): Promise<void> {
      const next = await deps.admin('updates.cancel')
      applyReturnedStatus(next)
    },

    onChanged(listener: (status: UpdateStatus) => void): () => void {
      externalListeners.add(listener)
      return () => externalListeners.delete(listener)
    },
  }
}
