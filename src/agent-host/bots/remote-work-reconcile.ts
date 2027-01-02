// Strict remote missing-session detection and reconciliation for active Bot work requests.

import {
  BOT_TERMINAL_STATUSES,
  isBotRequestWaitingLimit,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotWorkSessionState,
} from '@shared/bots'
import { isPortError } from '@shared/port-rpc'
import { HostError } from '../errors'
import { SessionToolError } from '../session-tools/errors'
import { isLeftToUser, isQueuedResume, isReleased, updateTurnFailureError } from './resume-order'
import { plannedLimitContinueAt } from './work-state'
import { nextVisibilitySeq, tagVis } from './work-lifecycle'

/** Grace period after remote work launch before a missing probe may mark the request failed. */
export const REMOTE_MISSING_GRACE_MS = 15_000

/** Minimum interval between automatic background probes for the same remote request. */
export const REMOTE_RECONCILE_COOLDOWN_MS = 10_000

/** Max time `workOf` waits for remote reconciliation probes before returning current state. */
export const REMOTE_RECONCILE_WAIT_MS = 3_000

const NON_SESSION_NOT_FOUND_RE =
  /host\b.*\bnot found|computer\b.*\bnot found|method\b.*\bnot found|unknown method|not implemented|unsupported|outdated|permission|forbidden|unauthorized|not allowed|denied|restricted|offline|timed?\s*out/i

export type WorkStateProbe =
  | { kind: 'found'; state: BotWorkSessionState }
  | { kind: 'missing' }
  | { kind: 'offline'; message: string }
  | { kind: 'failed'; message: string }
  | { kind: 'unavailable' }

/**
 * Classifies a `BotRemoteAnswer` from a remote session lookup. Only an online host explicitly
 * returning `not_found` for the session itself (not offline, timeout, unsupported method, missing
 * host, or permission failure) counts as `missing`.
 */
export function classifyRemoteWorkProbe(res: BotRemoteAnswer, hostName: string): WorkStateProbe {
  if (res.ok) {
    if (res.data && typeof res.data === 'object') {
      return { kind: 'found', state: res.data as BotWorkSessionState }
    }
    return {
      kind: 'failed',
      message: `Invalid session state response from ${hostName}.`,
    }
  }
  if (res.code === 'offline' || res.code === 'timeout') {
    return { kind: 'offline', message: res.message }
  }
  if (res.code === 'outdated') {
    return { kind: 'failed', message: res.message }
  }
  if (res.code === 'not_found' && !NON_SESSION_NOT_FOUND_RE.test(res.message)) {
    return { kind: 'missing' }
  }
  return { kind: 'failed', message: res.message }
}

/**
 * Returns whether an error thrown by a remote session RPC explicitly proves the session itself
 * does not exist on an online peer (excluding offline, timeout, unsupported, or permission errors).
 */
export function isExplicitRemoteSessionMissingError(error: unknown): boolean {
  let code: string | undefined
  let message = ''
  if (error instanceof SessionToolError || error instanceof HostError) {
    code = error.code
    message = error.message
  } else if (isPortError(error)) {
    code = error.code
    message = error.message
  } else if (error && typeof error === 'object') {
    const raw = error as { code?: unknown; message?: unknown }
    if (typeof raw.code === 'string') code = raw.code
    if (typeof raw.message === 'string') message = raw.message
  }
  return code === 'not_found' && !NON_SESSION_NOT_FOUND_RE.test(message)
}

/** Clear failure message for a work request whose underlying session no longer exists. */
export function remoteMissingWorkError(
  request: Pick<BotRequest, 'targetHostId' | 'targetHostName'>,
): string {
  const host = request.targetHostName?.trim()
  return request.targetHostId !== null && host
    ? `Work session no longer exists on ${host}.`
    : 'Work session no longer exists.'
}

export interface RemoteWorkReconcilerHost {
  readonly requests: ReadonlyMap<string, BotRequest>
  readonly reconcilingRequestIds: Set<string>
  disposed(): boolean
  now(): number
  hasRemote(): boolean
  localWorkState(sessionId: string): BotWorkSessionState | null | undefined
  callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer>
  isProtectedFromMissing(request: BotRequest): boolean
  isProtectedFromLocalReconcile(request: BotRequest): boolean
  isLocalRunning(sessionId: string): boolean
  isLocalWaiting(sessionId: string): boolean
  hasHandlingWorkPermission(sessionId: string): boolean
  completedAfterReworkOrWake(
    requestId: string,
    activeInState: boolean,
    lastTurnEndedAt: number | null | undefined,
  ): 'none' | 'apply' | 'wait'
  hasOpenChildWork(request: BotRequest): boolean
  isStoppingSession(hostId: string | null, sessionId: string): boolean
  failMissingWork(request: BotRequest, errorMessage?: string): Promise<void>
  applySessionState(request: BotRequest, state: BotWorkSessionState): Promise<void>
  noteWorkerSeen(hostId: string, sessionId: string, state: BotWorkSessionState): void
  removeEndedRequestsForSession(
    hostId: string | null,
    sessionId: string,
    excludeIds?: ReadonlySet<string>,
  ): Promise<string[]>
  archiveSettledRequest(request: BotRequest): Promise<void>
  rememberIgnoredRemoteSession(request: BotRequest): void
}

export type ReconcileRemoteOutcome =
  | { kind: 'skipped' }
  | { kind: 'grace' }
  | { kind: 'failed_missing' }
  | { kind: 'found' }
  | { kind: 'offline' }
  | { kind: 'failed' }

/** Reconciles remote Bot work sessions against online hosts without false positives. */
export class RemoteWorkReconciler {
  private readonly lastProbedAt = new Map<string, number>()

  constructor(private readonly host: RemoteWorkReconcilerHost) {}

  clear(): void {
    this.lastProbedAt.clear()
  }

  /** Probes a local or remote work session, separating explicit missing from offline/errors. */
  async readWorkStateProbe(request: BotRequest): Promise<WorkStateProbe> {
    if (!request.sessionId) return { kind: 'missing' }
    if (request.targetHostId === null) {
      const state = this.host.localWorkState(request.sessionId)
      if (state === undefined) return { kind: 'unavailable' }
      return state ? { kind: 'found', state } : { kind: 'missing' }
    }
    const seq = nextVisibilitySeq()
    const res = await this.host.callRemote({
      kind: 'session_state',
      hostId: request.targetHostId,
      sessionId: request.sessionId,
    })
    if (res.ok && res.data && typeof res.data === 'object') tagVis(res.data, seq)
    return classifyRemoteWorkProbe(res, request.targetHostName)
  }

  /** Whether a freshly launched remote work request is still inside its registration grace window. */
  isWithinMissingGrace(request: BotRequest): boolean {
    if (request.targetHostId === null) return false
    const anchor =
      typeof request.startedAt === 'number' && Number.isFinite(request.startedAt)
        ? request.startedAt
        : request.createdAt
    if (typeof anchor !== 'number' || !Number.isFinite(anchor) || anchor <= 0) return false
    const age = this.host.now() - anchor
    return age >= 0 && age < REMOTE_MISSING_GRACE_MS
  }

  /** Reconciles one unfinished remote request against its online host. */
  async reconcileRemoteRequest(
    request: BotRequest,
    options: { force?: boolean; allowApplyFound?: boolean } = {},
  ): Promise<ReconcileRemoteOutcome> {
    if (this.host.disposed() || !this.host.hasRemote()) return { kind: 'skipped' }
    if (
      this.host.requests.get(request.id) !== request ||
      request.targetHostId === null ||
      request.sessionId === null ||
      request.archivedAt !== null ||
      request.supersededBy ||
      BOT_TERMINAL_STATUSES.has(request.status) ||
      this.host.reconcilingRequestIds.has(request.id) ||
      this.host.isProtectedFromMissing(request) ||
      this.host.isStoppingSession(request.targetHostId, request.sessionId) ||
      this.host.hasOpenChildWork(request)
    ) {
      return { kind: 'skipped' }
    }
    if (this.isWithinMissingGrace(request)) return { kind: 'grace' }
    const now = this.host.now()
    if (!options.force) {
      const prev = this.lastProbedAt.get(request.id)
      if (prev !== undefined && now - prev < REMOTE_RECONCILE_COOLDOWN_MS) {
        return { kind: 'skipped' }
      }
    }

    const expectedSessionId = request.sessionId
    const expectedHostId = request.targetHostId
    this.lastProbedAt.set(request.id, now)
    this.host.reconcilingRequestIds.add(request.id)
    try {
      const probe = await this.readWorkStateProbe(request)
      if (
        this.host.disposed() ||
        this.host.requests.get(request.id) !== request ||
        request.targetHostId !== expectedHostId ||
        request.sessionId !== expectedSessionId ||
        request.archivedAt !== null ||
        BOT_TERMINAL_STATUSES.has(request.status) ||
        this.host.isProtectedFromMissing(request) ||
        this.host.isStoppingSession(expectedHostId, expectedSessionId) ||
        this.host.hasOpenChildWork(request)
      ) {
        return { kind: 'skipped' }
      }
      if (probe.kind === 'missing') {
        if (this.isWithinMissingGrace(request)) return { kind: 'grace' }
        await this.host.failMissingWork(request, remoteMissingWorkError(request))
        return { kind: 'failed_missing' }
      }
      if (probe.kind === 'found') {
        this.host.noteWorkerSeen(expectedHostId, expectedSessionId, probe.state)
        if (options.allowApplyFound !== false) {
          await this.host.applySessionState(request, probe.state)
        }
        return { kind: 'found' }
      }
      return { kind: probe.kind === 'offline' ? 'offline' : 'failed' }
    } finally {
      this.host.reconcilingRequestIds.delete(request.id)
    }
  }

  /** Reconciles matching unfinished remote requests, optionally bounded by a wait budget. */
  reconcileRemoteActiveWork(
    options: {
      botId?: string
      hostId?: string
      requestId?: string
      force?: boolean
      waitMs?: number
    } = {},
  ): Promise<void> | null {
    if (this.host.disposed() || !this.host.hasRemote()) return null
    const candidates = [...this.host.requests.values()].filter(
      (r) =>
        r.targetHostId !== null &&
        r.sessionId !== null &&
        r.archivedAt === null &&
        !r.supersededBy &&
        !BOT_TERMINAL_STATUSES.has(r.status) &&
        (!options.botId || r.botId === options.botId) &&
        (!options.hostId || r.targetHostId === options.hostId) &&
        (!options.requestId || r.id === options.requestId),
    )
    if (candidates.length === 0) return null

    const run = Promise.all(
      candidates.map((request) =>
        this.reconcileRemoteRequest(request, { force: options.force }).catch(() => {}),
      ),
    ).then(() => undefined)

    if (options.waitMs !== undefined && options.waitMs > 0) {
      return (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, options.waitMs)
          timer.unref?.()
        })
        await Promise.race([run, timeout])
        clearTimeout(timer)
      })()
    }
    return run
  }

  /** Fails active remote work requests when the target host reports `session_removed`. */
  async onRemoteSessionRemoved(hostId: string, sessionId: string): Promise<void> {
    if (this.host.disposed()) return
    const affected = [...this.host.requests.values()].filter(
      (r) =>
        r.targetHostId === hostId &&
        r.sessionId === sessionId &&
        r.archivedAt === null &&
        !r.supersededBy &&
        !BOT_TERMINAL_STATUSES.has(r.status) &&
        !this.host.isProtectedFromMissing(r) &&
        !this.host.hasOpenChildWork(r),
    )
    const failedNow = new Set(affected.map((r) => r.id))
    for (const request of affected) {
      if (this.host.disposed()) return
      await this.host.failMissingWork(request, remoteMissingWorkError(request))
    }
    if (this.host.disposed()) return
    await this.host.removeEndedRequestsForSession(hostId, sessionId, failedNow)
  }

  /** Reconciles one local unfinished request against its live SessionManager snapshot. */
  async reconcileLocalRequest(
    request: BotRequest,
    options: { treatMissingAsFailed: boolean },
  ): Promise<void> {
    if (this.host.disposed()) return
    if (
      this.host.requests.get(request.id) !== request ||
      request.targetHostId !== null ||
      request.archivedAt !== null ||
      request.supersededBy ||
      BOT_TERMINAL_STATUSES.has(request.status) ||
      !request.sessionId ||
      request.cutAt !== undefined ||
      this.host.isProtectedFromLocalReconcile(request) ||
      this.host.reconcilingRequestIds.has(request.id) ||
      this.host.isStoppingSession(null, request.sessionId) ||
      this.host.hasOpenChildWork(request)
    ) {
      return
    }
    this.host.reconcilingRequestIds.add(request.id)
    try {
      const state = this.host.localWorkState(request.sessionId)
      if (state === undefined) return
      if (!state) {
        if (options.treatMissingAsFailed) await this.host.failMissingWork(request)
        return
      }
      if (state.archivedAt != null) {
        await this.host.applySessionState(request, state)
        return
      }
      const plannedContinueAt = plannedLimitContinueAt(state)
      const stateFailed = plannedContinueAt === null && updateTurnFailureError(state) !== null
      const activeInState =
        state.status === 'running' ||
        state.status === 'starting' ||
        state.status === 'awaiting_permission' ||
        state.permissionCount > 0 ||
        (!stateFailed && state.workPending === true)

      const boundary = this.host.completedAfterReworkOrWake(
        request.id,
        activeInState,
        state.lastTurnEndedAt,
      )
      if (boundary === 'apply') {
        await this.host.applySessionState(request, state)
        return
      }
      if (boundary === 'wait') return

      if (request.status === 'waiting_user' || isReleased(request)) {
        const settledIdle =
          (state.status === 'ready' || state.status === 'closed') &&
          state.permissionCount === 0 &&
          state.workPending !== true &&
          state.interrupted == null &&
          (state.lastTurnReason === 'cancelled' ||
            (state.lastTurnEndedAt !== null &&
              (!isLeftToUser(request) || state.lastTurnEndedAt > request.updatedAt)))
        if (
          state.status === 'running' ||
          state.status === 'starting' ||
          stateFailed ||
          settledIdle
        ) {
          await this.host.applySessionState(request, state)
        }
        return
      }

      if (
        request.status === 'running' ||
        request.status === 'received' ||
        (request.status === 'queued' && !isQueuedResume(request))
      ) {
        const waiting =
          this.host.isLocalWaiting(request.sessionId) ||
          state.status === 'awaiting_permission' ||
          state.permissionCount > 0
        if (waiting) {
          if (!this.host.hasHandlingWorkPermission(request.sessionId)) {
            await this.host.applySessionState(request, state)
          }
          return
        }
        if (this.host.isLocalRunning(request.sessionId)) {
          if (isBotRequestWaitingLimit(request)) {
            await this.host.applySessionState(request, state)
          }
          return
        }
        const limitContinueChanged = plannedContinueAt !== (request.continuesAt ?? null)
        const settledIdle =
          (state.status === 'ready' || state.status === 'closed') &&
          state.permissionCount === 0 &&
          state.workPending !== true &&
          state.interrupted == null &&
          (state.lastTurnReason === 'cancelled' ||
            state.lastTurnEndedAt !== null ||
            state.status === 'closed')
        if (stateFailed || settledIdle || limitContinueChanged) {
          await this.host.applySessionState(request, state)
        }
      }
    } finally {
      this.host.reconcilingRequestIds.delete(request.id)
    }
  }

  /** Stops a remote work session during cancelRequest and upgrades to failed if confirmed missing. */
  async stopOrMarkMissingRemote(request: BotRequest): Promise<void> {
    if (request.targetHostId === null || !request.sessionId) return
    const stopRes = await this.host
      .callRemote({
        kind: 'stop_session',
        hostId: request.targetHostId,
        sessionId: request.sessionId,
      })
      .catch(() => null)
    if (
      stopRes &&
      classifyRemoteWorkProbe(stopRes, request.targetHostName).kind === 'missing' &&
      !this.isWithinMissingGrace(request)
    ) {
      const probe = await this.readWorkStateProbe(request)
      if (probe.kind === 'missing') {
        request.status = 'failed'
        request.error = remoteMissingWorkError(request)
        this.host.rememberIgnoredRemoteSession(request)
        request.sessionId = null
      }
    }
  }

  /**
   * Verifies and settles unfinished remote Bot work linked to `(hostId, sessionId)` when a stop
   * or archive action receives an explicit remote session-not-found error.
   */
  async reconcileMissingRemoteWork(
    hostId: string,
    sessionId: string,
    options: { callerBotId?: string | null; archive?: boolean } = {},
  ): Promise<{ reconciled: number; requestIds: string[]; archived: boolean }> {
    if (this.host.disposed() || !this.host.hasRemote()) {
      return { reconciled: 0, requestIds: [], archived: false }
    }
    const matching = [...this.host.requests.values()].filter(
      (r) =>
        r.targetHostId === hostId &&
        r.sessionId === sessionId &&
        r.archivedAt === null &&
        !r.supersededBy &&
        !BOT_TERMINAL_STATUSES.has(r.status) &&
        (!options.callerBotId || r.botId === options.callerBotId),
    )
    const reconciledIds: string[] = []
    let archivedAny = false
    for (const request of matching) {
      const outcome = await this.reconcileRemoteRequest(request, {
        force: true,
        allowApplyFound: false,
      })
      if (outcome.kind !== 'failed_missing') continue
      reconciledIds.push(request.id)
      if (options.archive === true && request.archivedAt === null) {
        await this.host.archiveSettledRequest(request)
        archivedAny = true
      }
    }
    return {
      reconciled: reconciledIds.length,
      requestIds: reconciledIds,
      archived: archivedAny,
    }
  }
}
