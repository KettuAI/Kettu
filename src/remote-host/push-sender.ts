// Sends what the notifier decides through the push gateway: each push sealed to its device and
// signed with the host's key, posted with the account's access token, one device at a time so a
// withdrawal never overtakes the notification it withdraws. A newer push of the same subject
// replaces one still waiting; a gateway or network that fails is tried again later. The log says
// which device and why, never the content, the tokens or the target.

import {
  LIVE_ACTIVITY_V1,
  LIVE_ACTIVITY_V2,
  MAX_FOLLOW_LINES,
  MAX_PUSH_BODY_TEXT,
  MAX_PUSH_TITLE,
  MAX_RUNNING_ROWS,
  MAX_SEALED,
  MIN_ACTIVITY_STALE_S,
  PUSH_PATH,
  decodeActivityKey,
  encodeSealed,
  followSubjectKey,
  pushRequestHeaders,
  pushTag,
  sealPush,
  supportsBackgroundActivity,
  supportsRichLiveActivity,
  supportsRunningRowsActivity,
  type ApnsEnvironment,
  type DevicePush,
  type FollowPhase,
  type GatewayPush,
  type LiveQuickOptions,
  type PushActions,
  type PushContent,
  type PushEvent,
  type PushRefusal,
} from '@shared/remote/push'
import { partsWithoutReply } from '@shared/attention-parts'
import { writeLog } from '@shared/log/process-log'
import { logDevicePush } from '@shared/log/requests'
import type { RelayKey } from '@shared/remote/relay'
import { cutText } from '@shared/whole-text'
import type { LogFn } from '../agent-host/storage'
import { publicKeyBytes } from './devices'
import {
  ACTIVITY_SUBJECT,
  activityEndKey,
  followEndKey,
  followUpdateKey,
  isReminderSubject,
  type LiveActivityPayload,
  type PushJob,
} from './notifier'

export interface PushRetry {
  /** The first wait after a failure, doubling up to `maxMs`. */
  firstMs: number
  maxMs: number
  /** Tries of one push before it is given up. */
  attempts: number
}

const RETRY: PushRetry = { firstMs: 1000, maxMs: 60_000, attempts: 6 }

/** How long one request to the gateway may take. */
const REQUEST_TIMEOUT_MS = 15_000
const ROUTINE_SLOW_PUSH_MS = 2_000
/** Transient Live Activity pushes (`start`/`update`) older than this are dropped instead of retried. */
const MAX_TRANSIENT_ACTIVITY_AGE_MS = 45_000
/** APNs expiration TTL (seconds) for transient turn/routine completion alerts. */
export const TURN_ALERT_TTL_S = 10 * 60
/** APNs expiration TTL (seconds) for high-priority alerts (approvals, errors, limits, device requests). */
export const IMPORTANT_ALERT_TTL_S = 60 * 60
/** Default Live Activity stale-date horizon (seconds) for waiting/running updates. */
export const ACTIVE_ACTIVITY_STALE_S = 30 * 60
/** Shorter stale-date horizon (seconds) for remote push-to-start without an update token yet. */
export const START_ACTIVITY_STALE_S = 10 * 60
/** Live Activity stale-date horizon (seconds) for error states (matches host 15m window). */
export const ERROR_ACTIVITY_STALE_S = 15 * 60
/** Live Activity stale-date horizon (seconds) for turn-ended states (matches host 2m window). */
export const ENDED_ACTIVITY_STALE_S = 2 * 60
/** Maximum Live Activity stale-date horizon (seconds) for session-blocking plan limits. */
export const LIMIT_ACTIVITY_STALE_S = 30 * 60
/** Maximum age for a deferred `end` push awaiting an access token (matches iOS 8h Live Activity lifetime). */
export const DEFERRED_END_TTL_MS = 8 * 60 * 60_000
/** Maximum number of deferred `end` pushes retained across all devices while missing an access token. */
export const MAX_DEFERRED_ENDS = 64
/** Node.js setTimeout caps delays at 2^31 - 1 ms (~24.8 days); chain longer waits. */
const MAX_DEFERRED_TIMER_MS = 2_147_483_647

/** Chooses the APNs expiration window in seconds for an alert event. */
export function alertTtlSeconds(event: PushEvent): number {
  switch (event.kind) {
    case 'turn-ended':
    case 'routine-ended':
    case 'device-joined':
      return TURN_ALERT_TTL_S
    default:
      return IMPORTANT_ALERT_TTL_S
  }
}

/** A reminder's alert, a turn's end by kind, stays as long as a request's: it waits for the user. */
export function alertTtl(job: Pick<PushJob, 'subject'> & { event: PushEvent }): number {
  return isReminderSubject(job.subject) ? IMPORTANT_ALERT_TTL_S : alertTtlSeconds(job.event)
}

/** Chooses the APNs Live Activity `stale-date` offset in seconds so stale cards never linger indefinitely. */
export function activityStaleSeconds(
  payload: LiveActivityPayload | undefined,
  nowMs: number,
  action: 'start' | 'update' = 'update',
): number {
  if (!payload) return action === 'start' ? START_ACTIVITY_STALE_S : ACTIVE_ACTIVITY_STALE_S
  switch (payload.kind) {
    case 'turn-ended':
      return payload.waitsOnBackground ? ACTIVE_ACTIVITY_STALE_S : ENDED_ACTIVITY_STALE_S
    case 'error':
      return ERROR_ACTIVITY_STALE_S
    case 'limit': {
      const cap =
        payload.pausedAt !== undefined
          ? Math.ceil((payload.pausedAt + LIMIT_ACTIVITY_STALE_S * 1000 - nowMs) / 1000)
          : LIMIT_ACTIVITY_STALE_S
      const boundedCap = Math.min(LIMIT_ACTIVITY_STALE_S, Math.max(MIN_ACTIVITY_STALE_S, cap))
      if (payload.resetsAt === undefined) return boundedCap
      const remaining = Math.ceil((payload.resetsAt - nowMs) / 1000)
      return Math.min(boundedCap, Math.max(MIN_ACTIVITY_STALE_S, remaining))
    }
    case 'waiting':
      return action === 'start' ? START_ACTIVITY_STALE_S : ACTIVE_ACTIVITY_STALE_S
    case 'running':
      return ACTIVE_ACTIVITY_STALE_S
  }
}

/** Chooses the APNs `stale-date` offset for a followed card; absent for terminal/resting phases. */
export function followStaleSeconds(phase: FollowPhase): number | undefined {
  switch (phase) {
    case 'working':
    case 'needsYou':
    case 'background':
      return ACTIVE_ACTIVITY_STALE_S
    case 'done':
    case 'failed':
    case 'resting':
      return undefined
  }
}

/** Which of a device's tokens a push went to, which Apple may say is gone. */
export type PushTokenKind = 'device' | 'activity-start' | 'activity-update' | 'activity-follow'

/** Outcome returned synchronously by `PushSender.send`. */
export type PushSendResult =
  'queued' | 'deferred' | 'duplicate' | 'no-token' | 'signed-out' | 'dropped'

/** Why a deferred `end` push was dropped without being sent. */
export type DeferredEndDropReason = 'expired' | 'evicted' | 'signed-out'

export interface PushSenderOptions {
  /** The gateway's origin. */
  url: string
  key: RelayKey
  /** The host's id, derived from `key`. */
  hostId: string
  hostName(): string
  /** The account's access token, or null while the host is not signed in. */
  token(): string | null
  /** True when the user has explicitly signed out, so deferred `end` pushes are not kept or replayed. */
  signedOut?(): boolean
  /** A device's key and notifications, or null when it is gone. */
  device(id: string): { publicKey: string; push: DevicePush } | null
  /** Apple no longer takes one of the device's tokens. */
  unregistered(deviceId: string, token: PushTokenKind, tokenValue?: string): void
  /** Re-validates a job right before sending or retrying; returning false drops it. */
  shouldSend?(job: PushJob, ageMs: number): boolean
  /** Called when a Live Activity `start` job is dropped or cancelled before reaching APNs. */
  activityStartNotSent?(job: PushJob): void
  /** Called when a previously deferred `end` job is moved into the active send queue. */
  deferredEndQueued?(job: PushJob, tokenValue: string): void
  /** Called when a deferred `end` job expires, is evicted past the cap, or is cleared on sign-out. */
  deferredEndDropped?(job: PushJob, tokenValue: string, reason: DeferredEndDropReason): void
  log: LogFn
  fetch?: typeof fetch
  now?: () => number
  retry?: Partial<PushRetry>
}

interface Entry {
  job: PushJob
  /**
   * Cancellation key: notification subject tag, transient Live Activity (`activity`), or a
   * token-scoped Live Activity end (`activity-end:<token>`), which is never cancelled by newer
   * starts/updates.
   */
  key: string
  token: { kind: PushTokenKind; token: string; environment: ApnsEnvironment }
  /** Enqueue timestamp in ms, kept as the sealed content's `at` and latency baseline. */
  queuedAt: number
  cancelled: boolean
  /** True once the gateway accepted this entry with a 2xx response. */
  delivered: boolean
  /** True while a gateway fetch is in flight or terminated without a definitive HTTP refusal. */
  uncertainDelivery: boolean
  /** Ensures `activityStartNotSent` is invoked at most once for an entry. */
  notifiedNotSent: boolean
  /** Aborts an in-flight request or retry backoff when superseded or explicitly cancelled. */
  abort: AbortController
}

interface DeferredEnd {
  deviceId: string
  key: string
  job: PushJob
  token: Entry['token']
  queuedAt: number
  /** True when the job had already entered the active queue (and dropped its device token) before losing the access token. */
  tokenAlreadyDropped: boolean
}

const isEndJob = (job: PushJob): boolean =>
  (job.type === 'activity' || job.type === 'follow') && job.action === 'end'

const deferredMapKey = (deviceId: string, key: string): string => `${deviceId}\n${key}`

function isUnsupportedRichActivity(job: PushJob, push: DevicePush): boolean {
  if (job.type !== 'activity' || job.action === 'end' || !job.payload) return false
  if (job.payload.kind === 'waiting') return false
  const version = push.target?.activity?.version ?? LIVE_ACTIVITY_V1
  if (version < LIVE_ACTIVITY_V2) return true
  // v2 devices in needs-you-only mode (`liveActivityProgress === false`) still receive `error`
  // alongside `waiting`, while suppressing `running`, `turn-ended`, and `limit`.
  if (job.payload.kind === 'error') return false
  if (job.payload.kind === 'turn-ended' && job.payload.waitsOnBackground) {
    return !supportsBackgroundActivity(push)
  }
  return !supportsRichLiveActivity(push)
}

function clipActions(actions: PushActions, maxLabel: number): PushActions {
  return {
    allow: { optionId: actions.allow.optionId, label: clip(actions.allow.label, maxLabel) },
    ...(actions.deny
      ? { deny: { optionId: actions.deny.optionId, label: clip(actions.deny.label, maxLabel) } }
      : {}),
  }
}

function clipQuickOptions(quick: LiveQuickOptions, maxLabel: number): LiveQuickOptions {
  return {
    ...quick,
    items: quick.items.map((item) => ({ ...item, label: clip(item.label, maxLabel) })),
  }
}

/** Why a try failed: to try again, maybe after a wait the gateway asked for, or to give up. */
type Failure = { retry: true; afterMs: number | null; reason: string } | { retry: false }

export function clip(text: string, max: number): string {
  return text.length > max ? `${cutText(text, max - 1)}…` : text
}

const REFUSALS: readonly string[] = [
  'malformed',
  'unauthorized',
  'signed_out',
  'unregistered',
  'too_big',
  'too_many',
  'apns',
  'unavailable',
] satisfies PushRefusal[]

export class PushSender {
  private readonly queues = new Map<string, Entry[]>()
  /** 每台设备当前正在发送或退避重试中的在途条目，支持被同键新推送立即中止。 */
  private readonly active = new Map<string, Entry>()
  private readonly deferredEnds = new Map<string, DeferredEnd>()
  private deferredExpiryTimer: NodeJS.Timeout | null = null
  private readonly running = new Set<string>()
  private readonly retry: PushRetry
  private readonly now: () => number
  private readonly fetch: typeof fetch
  private signedOutLogged = false
  private stopped = false
  private readonly timers = new Set<NodeJS.Timeout>()

  constructor(private readonly options: PushSenderOptions) {
    this.retry = { ...RETRY, ...options.retry }
    this.now = options.now ?? Date.now
    this.fetch = options.fetch ?? fetch
  }

  /** Queues a push for its device; the token it goes to is the one the device has now. */
  send(job: PushJob): PushSendResult {
    const notifyStartNotSent = (): void => {
      if (job.type === 'activity' && job.action === 'start') {
        this.options.activityStartNotSent?.(job)
      }
    }
    if (this.stopped) {
      notifyStartNotSent()
      return 'dropped'
    }
    const device = this.options.device(job.deviceId)
    const token = device && tokenOf(device.push, job)
    if (!device || !token || isUnsupportedRichActivity(job, device.push)) {
      notifyStartNotSent()
      return 'dropped'
    }
    // Resuming active work for an activity or followed card supersedes any deferred `end` on the same token.
    if (job.type === 'activity' && job.action === 'update') {
      this.dropDeferredKey(job.deviceId, activityEndKey(token.token))
    } else if (job.type === 'follow' && job.action === 'update') {
      this.dropDeferredKey(job.deviceId, followEndKey(token.token))
    }
    if (!this.options.token()) {
      if (!this.signedOutLogged) {
        this.options.log(
          'info',
          'Not signed in to a Kettu account, so devices get no notifications',
        )
        this.signedOutLogged = true
      }
      notifyStartNotSent()
      if (this.isSignedOut()) {
        if (this.deferredEnds.size > 0) this.clearDeferred('signed-out')
        return 'signed-out'
      }
      if (isEndJob(job)) {
        this.cancel(
          job.deviceId,
          job.type === 'activity' ? ACTIVITY_SUBJECT : followUpdateKey(token.token),
        )
        const key =
          job.type === 'activity' ? activityEndKey(token.token) : followEndKey(token.token)
        if (this.hasPendingKey(job.deviceId, key)) return 'duplicate'
        if (this.deferEnd(job.deviceId, key, job, token, this.now(), false)) {
          return 'deferred'
        }
      }
      return 'no-token'
    }
    this.signedOutLogged = false
    if (this.deferredEnds.size > 0) this.flushDeferred()
    return this.enqueue(job.deviceId, job, token)
  }

  /** Replays deferred `end` pushes once an access token is available again. */
  tokenChanged(): void {
    if (this.stopped) return
    if (this.isSignedOut()) {
      this.clearDeferred('signed-out')
      return
    }
    this.pruneDeferredEnds()
    if (!this.options.token()) return
    this.signedOutLogged = false
    this.flushDeferred()
  }

  /** Discards deferred `end` pushes when the user signs out or switches accounts. */
  accountChanged(): void {
    this.clearDeferred('signed-out')
  }

  /** Removes deferred `end` pushes for a removed device without invoking drop callbacks. */
  forget(deviceId: string): void {
    const prefix = `${deviceId}\n`
    let changed = false
    for (const key of [...this.deferredEnds.keys()]) {
      if (key.startsWith(prefix)) {
        this.deferredEnds.delete(key)
        changed = true
      }
    }
    if (changed) this.scheduleDeferredExpiry()
  }

  /** Drops deferred `end` pushes whose tokens are no longer registered on `deviceId`. */
  pruneDeviceDeferred(deviceId: string): void {
    const device = this.options.device(deviceId)
    let changed = false
    for (const [mapKey, entry] of [...this.deferredEnds]) {
      if (entry.deviceId !== deviceId || entry.tokenAlreadyDropped) continue
      const current = device && tokenOf(device.push, entry.job)
      if (!current || current.token !== entry.token.token) {
        this.deferredEnds.delete(mapKey)
        changed = true
      }
    }
    if (changed) this.scheduleDeferredExpiry()
  }

  /** Immediately cancels queued and in-flight entries matching `key` for a device. */
  cancel(deviceId: string, key: string): void {
    this.dropDeferredKey(deviceId, key)
    const queue = this.queues.get(deviceId)
    if (queue) {
      for (const entry of queue) {
        if (entry.key === key && !entry.cancelled) {
          entry.cancelled = true
          entry.abort.abort()
          // Queued entries have never started a gateway request, so unsent starts can be cleared now.
          if (
            entry.job.type === 'activity' &&
            entry.job.action === 'start' &&
            !entry.notifiedNotSent
          ) {
            entry.notifiedNotSent = true
            this.options.activityStartNotSent?.(entry.job)
          }
        }
      }
    }
    const current = this.active.get(deviceId)
    if (current?.key === key && !current.cancelled) {
      current.cancelled = true
      current.abort.abort()
    }
  }

  private enqueue(deviceId: string, job: PushJob, token: Entry['token']): 'queued' | 'duplicate' {
    let key: string
    if (job.type === 'activity') {
      if (job.action === 'end') {
        // An end supersedes pending transient activity pushes, but never aborts an earlier end.
        this.cancel(deviceId, ACTIVITY_SUBJECT)
        key = activityEndKey(token.token)
        if (this.hasPendingKey(deviceId, key)) return 'duplicate'
      } else {
        // Newer start/update replaces older transient activity pushes without touching in-flight ends.
        key = ACTIVITY_SUBJECT
        this.cancel(deviceId, ACTIVITY_SUBJECT)
      }
    } else if (job.type === 'follow') {
      const updateKey = followUpdateKey(token.token)
      if (job.action === 'end') {
        this.cancel(deviceId, updateKey)
        key = followEndKey(token.token)
        if (this.hasPendingKey(deviceId, key)) return 'duplicate'
      } else {
        key = updateKey
        this.cancel(deviceId, updateKey)
      }
    } else {
      key = `tag:${job.subject}`
      this.cancel(deviceId, key)
    }
    const queue = this.queues.get(deviceId) ?? []
    queue.push({
      job,
      key,
      token,
      queuedAt: this.now(),
      cancelled: false,
      delivered: false,
      uncertainDelivery: false,
      notifiedNotSent: false,
      abort: new AbortController(),
    })
    this.queues.set(deviceId, queue)
    void this.run(deviceId)
    return 'queued'
  }

  private isSignedOut(): boolean {
    return this.options.signedOut?.() === true
  }

  private dropDeferredKey(deviceId: string, key: string): void {
    if (this.deferredEnds.delete(deferredMapKey(deviceId, key))) {
      this.scheduleDeferredExpiry()
    }
  }

  private deferEnd(
    deviceId: string,
    key: string,
    job: PushJob,
    token: Entry['token'],
    queuedAt: number,
    tokenAlreadyDropped: boolean,
  ): boolean {
    const mapKey = deferredMapKey(deviceId, key)
    const hadBeforePrune = this.deferredEnds.has(mapKey)
    this.pruneDeferredEnds()
    if (this.stopped || this.isSignedOut()) return false
    // If this very entry just expired during pruning, do not re-defer it with a fresh timestamp.
    if (hadBeforePrune && !this.deferredEnds.has(mapKey)) return false
    const existing = this.deferredEnds.get(mapKey)
    if (existing) {
      // Keep original queuedAt so repeated triggers cannot extend TTL indefinitely.
      existing.job = job
      existing.tokenAlreadyDropped = existing.tokenAlreadyDropped || tokenAlreadyDropped
      return true
    }
    if (!tokenAlreadyDropped) {
      const device = this.options.device(deviceId)
      const current = device && tokenOf(device.push, job)
      if (!current || current.token !== token.token) return false
    }
    while (this.deferredEnds.size >= MAX_DEFERRED_ENDS) {
      const oldestKey = this.deferredEnds.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.deferredEnds.get(oldestKey)!
      this.deferredEnds.delete(oldestKey)
      if (!oldest.tokenAlreadyDropped) {
        this.options.deferredEndDropped?.(oldest.job, oldest.token.token, 'evicted')
      }
    }
    this.deferredEnds.set(mapKey, {
      deviceId,
      key,
      job,
      token,
      queuedAt,
      tokenAlreadyDropped,
    })
    this.scheduleDeferredExpiry()
    return true
  }

  private pruneDeferredEnds(): void {
    if (this.deferredEnds.size === 0) {
      this.clearDeferredExpiryTimer()
      return
    }
    const now = this.now()
    for (const [mapKey, entry] of [...this.deferredEnds]) {
      if (now - entry.queuedAt >= DEFERRED_END_TTL_MS) {
        this.deferredEnds.delete(mapKey)
        if (!entry.tokenAlreadyDropped) {
          this.options.deferredEndDropped?.(entry.job, entry.token.token, 'expired')
        }
      }
    }
    this.scheduleDeferredExpiry()
  }

  private clearDeferred(reason: DeferredEndDropReason): void {
    if (this.deferredEnds.size === 0) {
      this.clearDeferredExpiryTimer()
      return
    }
    const entries = [...this.deferredEnds.values()]
    this.deferredEnds.clear()
    this.clearDeferredExpiryTimer()
    for (const entry of entries) {
      if (!entry.tokenAlreadyDropped) {
        this.options.deferredEndDropped?.(entry.job, entry.token.token, reason)
      }
    }
  }

  private flushDeferred(): void {
    if (this.stopped || !this.options.token()) return
    if (this.isSignedOut()) {
      this.clearDeferred('signed-out')
      return
    }
    this.pruneDeferredEnds()
    if (this.deferredEnds.size === 0) return
    const entries = [...this.deferredEnds.values()]
    this.deferredEnds.clear()
    this.clearDeferredExpiryTimer()
    for (const deferred of entries) {
      const device = this.options.device(deferred.deviceId)
      if (!device) continue
      if (!deferred.tokenAlreadyDropped) {
        const currentToken = tokenOf(device.push, deferred.job)
        if (!currentToken || currentToken.token !== deferred.token.token) continue
      }
      const result = this.enqueue(deferred.deviceId, deferred.job, deferred.token)
      if ((result === 'queued' || result === 'duplicate') && !deferred.tokenAlreadyDropped) {
        this.options.deferredEndQueued?.(deferred.job, deferred.token.token)
      }
    }
  }

  private clearDeferredExpiryTimer(): void {
    if (!this.deferredExpiryTimer) return
    clearTimeout(this.deferredExpiryTimer)
    this.deferredExpiryTimer = null
  }

  private scheduleDeferredExpiry(): void {
    this.clearDeferredExpiryTimer()
    if (this.stopped || this.deferredEnds.size === 0) return
    let earliest = Infinity
    for (const entry of this.deferredEnds.values()) {
      const expiresAt = entry.queuedAt + DEFERRED_END_TTL_MS
      if (expiresAt < earliest) earliest = expiresAt
    }
    if (!Number.isFinite(earliest)) return
    const delay = Math.min(Math.max(0, earliest - this.now()), MAX_DEFERRED_TIMER_MS)
    const timer = setTimeout(() => {
      this.deferredExpiryTimer = null
      this.pruneDeferredEnds()
    }, delay)
    timer.unref?.()
    this.deferredExpiryTimer = timer
  }

  private hasPendingKey(deviceId: string, key: string): boolean {
    const current = this.active.get(deviceId)
    if (current && !current.cancelled && current.key === key) return true
    const queue = this.queues.get(deviceId)
    return Boolean(queue?.some((entry) => !entry.cancelled && entry.key === key))
  }

  /** Ends every wait; what is queued is dropped. */
  stop(): void {
    this.stopped = true
    for (const entry of this.active.values()) {
      entry.cancelled = true
      entry.abort.abort()
    }
    this.active.clear()
    this.clearDeferredExpiryTimer()
    this.deferredEnds.clear()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    this.queues.clear()
  }

  private async run(deviceId: string): Promise<void> {
    if (this.running.has(deviceId)) return
    this.running.add(deviceId)
    try {
      for (;;) {
        const queue = this.queues.get(deviceId)
        const entry = queue?.shift()
        if (!entry) break
        if (!entry.cancelled) await this.deliver(deviceId, entry)
      }
    } finally {
      this.running.delete(deviceId)
      if (this.queues.get(deviceId)?.length === 0) this.queues.delete(deviceId)
    }
  }

  private async deliver(deviceId: string, entry: Entry): Promise<void> {
    this.active.set(deviceId, entry)
    try {
      for (let attempt = 1; ; attempt++) {
        if (entry.cancelled || this.stopped) return
        const ageMs = Math.max(0, this.now() - entry.queuedAt)
        // Drop stale transient progress updates so delayed retries never overwrite newer cards.
        const isTransientActivity =
          (entry.job.type === 'activity' && entry.job.action !== 'end') ||
          (entry.job.type === 'follow' &&
            entry.job.action === 'update' &&
            entry.job.payload?.phase === 'working')
        if (isTransientActivity && ageMs > MAX_TRANSIENT_ACTIVITY_AGE_MS) {
          return
        }
        if (this.options.shouldSend && !this.options.shouldSend(entry.job, ageMs)) return
        const failure = await this.attempt(deviceId, entry, attempt).catch(
          (error: unknown): Failure => {
            if (entry.cancelled || this.stopped || entry.abort.signal.aborted) {
              return { retry: false }
            }
            return {
              retry: true,
              afterMs: null,
              reason: (error as Error)?.name === 'TimeoutError' ? 'no answer' : 'unreachable',
            }
          },
        )
        if (!failure) return
        if (!failure.retry || entry.cancelled || this.stopped) return
        if (attempt >= this.retry.attempts) {
          this.options.log(
            'warn',
            `Gave up a notification for device ${deviceId} after ${attempt} tries: ${failure.reason}`,
          )
          return
        }
        const backoff = Math.min(this.retry.maxMs, this.retry.firstMs * 2 ** (attempt - 1))
        await this.wait(Math.min(this.retry.maxMs, failure.afterMs ?? backoff), entry.abort.signal)
      }
    } finally {
      if (this.active.get(deviceId) === entry) this.active.delete(deviceId)
      if (
        !this.stopped &&
        entry.job.type === 'activity' &&
        entry.job.action === 'start' &&
        !entry.delivered &&
        !entry.uncertainDelivery &&
        !entry.notifiedNotSent
      ) {
        entry.notifiedNotSent = true
        this.options.activityStartNotSent?.(entry.job)
      }
    }
  }

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.timers.delete(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      this.timers.add(timer)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  /** One try: null once the gateway took it, or why not. */
  private async attempt(
    deviceId: string,
    entry: Entry,
    attemptNumber: number,
  ): Promise<Failure | null> {
    const device = this.options.device(deviceId)
    const accessToken = this.options.token()
    if (!device || isUnsupportedRichActivity(entry.job, device.push)) {
      return { retry: false }
    }
    if (!accessToken) {
      if (isEndJob(entry.job) && !this.isSignedOut()) {
        this.deferEnd(deviceId, entry.key, entry.job, entry.token, entry.queuedAt, true)
      }
      return { retry: false }
    }
    const devicePublicKey = publicKeyBytes(device.publicKey)
    if (!devicePublicKey) return { retry: false }
    const push = await this.gatewayPush(entry.job, device.push, devicePublicKey, entry.queuedAt)
    if (entry.cancelled || this.stopped) return { retry: false }
    if (!push) {
      this.options.log('warn', `A notification for device ${deviceId} is too long to send`)
      return { retry: false }
    }
    const { url, key, hostId } = this.options
    const body = JSON.stringify({
      time: this.now(),
      token: entry.token.token,
      environment: entry.token.environment,
      push,
    })
    const headers = await pushRequestHeaders(key, url, hostId, body, accessToken)
    if (entry.cancelled || this.stopped) return { retry: false }
    const sentAt = this.now()
    entry.uncertainDelivery = true
    const response = await this.fetch(`${url}${PUSH_PATH}`, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), entry.abort.signal]),
    })
    if (response.ok) {
      entry.delivered = true
      entry.uncertainDelivery = false
      const acceptedAt = this.now()
      const timing = {
        device: deviceId,
        kind: entry.job.type === 'follow' ? ('activity' as const) : entry.job.type,
        ms: Math.max(0, Math.round(acceptedAt - entry.queuedAt)),
        gatewayMs: Math.max(0, Math.round(acceptedAt - sentAt)),
        attempts: attemptNumber,
      }
      if (entry.job.type === 'alert' || attemptNumber > 1 || timing.ms >= ROUTINE_SLOW_PUSH_MS) {
        logDevicePush(timing)
      } else {
        writeLog('debug', 'request', 'push accepted', timing)
      }
      return null
    }
    entry.uncertainDelivery = false
    const refusal = await refusalOf(response)
    if (response.status === 410 || refusal === 'unregistered') {
      this.options.log('info', `Apple no longer takes a push token of device ${deviceId}`)
      this.options.unregistered(deviceId, entry.token.kind, entry.token.token)
      return { retry: false }
    }
    if (refusal === 'signed_out') {
      this.clearDeferred('signed-out')
    }
    const reason = refusal ?? `status ${response.status}`
    if (response.status === 429 || response.status >= 500) {
      return { retry: true, afterMs: retryAfter(response), reason }
    }
    this.options.log(
      'warn',
      `The push gateway refused a notification for device ${deviceId}: ${reason}`,
    )
    return { retry: false }
  }

  /** The push as the gateway takes it, its content sealed to the device; null when too long. */
  private async gatewayPush(
    job: PushJob,
    push: DevicePush,
    devicePublicKey: Uint8Array,
    at: number,
  ): Promise<GatewayPush | null> {
    const { hostId, key } = this.options
    const details = push.choices.details
    // Seal Live Activity envelopes (automatic and followed) to the device's dedicated Live
    // Activity X25519 key when advertised, falling back to the primary device key for older builds.
    const recipientKey =
      job.type === 'activity' || job.type === 'follow'
        ? (decodeActivityKey(push.target?.activity?.key) ?? devicePublicKey)
        : devicePublicKey
    const tag = await pushTag(recipientKey, hostId, job.subject)
    const contentAt = job.type === 'alert' ? (job.occurredAt ?? at) : at
    const base = {
      v: 1 as const,
      host: hostId,
      hostName: this.options.hostName(),
      at: contentAt,
      tag,
    }
    const seal = async (content: PushContent): Promise<string | null> => {
      const sealed = encodeSealed(await sealPush(content, recipientKey, key))
      return sealed.length <= MAX_SEALED ? sealed : null
    }
    switch (job.type) {
      case 'alert': {
        // Answering from a notification asks to see what it answers.
        const event = details ? job.event : withoutActions(job.event)
        // A text that is cut or left out no longer says what its Allow once would allow.
        const unsaid = withoutAllowing(event)
        const text = details
          ? { title: clip(job.title, MAX_PUSH_TITLE), body: clip(job.body, MAX_PUSH_BODY_TEXT) }
          : {}
        const said = job.body.length > MAX_PUSH_BODY_TEXT ? unsaid : event
        // The parts repeat the text, so they go first where both do not fit. A text too long once
        // sealed goes without it, as with details off.
        let sealed: string | null = null
        for (const next of fewerParts(said)) {
          sealed = await seal({ ...base, ...text, ...next })
          if (sealed) break
        }
        sealed ??= await seal({ ...base, ...withoutParts(unsaid) })
        return sealed ? { type: 'alert', sealed, collapse: tag, ttl: alertTtl(job) } : null
      }
      case 'background': {
        const sealed = await seal({ ...base, ...job.event })
        return sealed ? { type: 'background', sealed } : null
      }
      case 'activity': {
        if (job.action === 'end') {
          // APNs requires a content-state on `event: 'end'` alongside `dismissal-date`.
          // `{ kind: 'waiting', count: 0 }` is decoded as having no content by both older and
          // newer clients without falling back to an undecodable waiting state, and strips any
          // stale fields from the job.
          const sealed = await seal({ ...base, kind: 'waiting', count: 0 })
          return sealed ? { type: 'liveactivity', event: 'end', sealed } : null
        }
        // Graduated compression tiers (0 = full, 1 = trim text, 2 = trim option labels + drop
        // secondary metadata, 3 = drop body while preserving a question's options, 4 = drop quick
        // options while keeping requestId, 5 = minimal fallback). The answers that allow a request
        // go only with its whole body, which says what they allow.
        const buildState = (
          tier: 0 | 1 | 2 | 3 | 4 | 5,
          parts = false,
          includeRows = false,
        ): PushContent => {
          const p = job.payload
          if (!p) {
            return {
              ...base,
              ...(details && job.title ? { title: clip(job.title, MAX_PUSH_TITLE) } : {}),
              kind: 'waiting',
              count: job.count,
              ...(job.sessionId ? { sessionId: job.sessionId } : {}),
            }
          }
          const titleLimit = tier === 0 ? MAX_PUSH_TITLE : tier === 1 ? 80 : tier === 2 ? 50 : 40
          const bodyLimit = tier === 0 ? MAX_PUSH_BODY_TEXT : tier === 1 ? 140 : 80
          switch (p.kind) {
            case 'waiting': {
              const includeBody = details && tier <= 2 && Boolean(p.body)
              const includeSecondary = details && tier <= 1
              const includeRequest = details && tier <= 4 && Boolean(p.requestId)
              const wholeBody = includeBody && (p.body?.length ?? 0) <= bodyLimit
              const includeActions = wholeBody && Boolean(p.actions)
              const includeQuick =
                details && tier <= 3 && (wholeBody || p.quickOptions?.target === 'question')
              const labelLimit = tier <= 1 ? 64 : tier === 2 ? 24 : 16
              return {
                ...base,
                kind: 'waiting',
                count: p.count,
                ...(details && p.sessionId ? { sessionId: p.sessionId } : {}),
                ...(details && p.title ? { title: clip(p.title, titleLimit) } : {}),
                ...(includeBody && p.body ? { body: clip(p.body, bodyLimit) } : {}),
                ...(details && p.agentId ? { agentId: p.agentId } : {}),
                ...(includeRequest && p.requestId ? { requestId: p.requestId } : {}),
                ...(includeActions && p.actions
                  ? { actions: tier <= 1 ? p.actions : clipActions(p.actions, labelLimit) }
                  : {}),
                ...(includeSecondary && p.since !== undefined ? { since: p.since } : {}),
                ...(details && p.actionKind ? { actionKind: p.actionKind } : {}),
                ...(includeSecondary && p.diffAdded !== undefined
                  ? { diffAdded: p.diffAdded }
                  : {}),
                ...(includeSecondary && p.diffRemoved !== undefined
                  ? { diffRemoved: p.diffRemoved }
                  : {}),
                ...(includeQuick && p.quickOptions
                  ? {
                      quickOptions:
                        tier <= 1 ? p.quickOptions : clipQuickOptions(p.quickOptions, labelLimit),
                    }
                  : {}),
                ...(parts && wholeBody && p.parts ? { parts: p.parts } : {}),
              }
            }
            case 'running': {
              const planTextLimit = tier === 0 ? 120 : 64
              const canSendRows =
                details &&
                includeRows &&
                tier === 0 &&
                supportsRunningRowsActivity(push) &&
                Boolean(p.rows?.length)
              return {
                ...base,
                kind: 'running',
                sessionId: p.sessionId,
                ...(details && p.title ? { title: clip(p.title, titleLimit) } : {}),
                ...(details && tier <= 2 && p.body ? { body: clip(p.body, bodyLimit) } : {}),
                ...(details && p.agentId ? { agentId: p.agentId } : {}),
                ...(p.turnStartedAt !== undefined ? { turnStartedAt: p.turnStartedAt } : {}),
                ...(p.runningCount !== undefined ? { runningCount: p.runningCount } : {}),
                ...(details && p.phase ? { phase: p.phase } : {}),
                ...(details && tier <= 2 && p.activityKind ? { activityKind: p.activityKind } : {}),
                ...(details && p.plan
                  ? {
                      plan:
                        tier >= 3
                          ? { done: p.plan.done, total: p.plan.total }
                          : {
                              done: p.plan.done,
                              total: p.plan.total,
                              ...(p.plan.current
                                ? { current: clip(p.plan.current, planTextLimit) }
                                : {}),
                              ...(tier <= 1 && p.plan.lastCompleted
                                ? { lastCompleted: clip(p.plan.lastCompleted, planTextLimit) }
                                : {}),
                            },
                    }
                  : {}),
                ...(details && tier <= 1 && p.project ? { project: clip(p.project, 80) } : {}),
                ...(canSendRows && p.rows
                  ? {
                      rows: p.rows.slice(0, MAX_RUNNING_ROWS).map((row) => ({
                        kind: row.kind,
                        id: row.id,
                        name: clip(row.name, 60),
                        count: row.count,
                        ...(row.agentId ? { agentId: row.agentId } : {}),
                      })),
                      ...(p.rowCount !== undefined ? { rowCount: p.rowCount } : {}),
                    }
                  : {}),
              }
            }
            case 'error':
              return {
                ...base,
                kind: 'error',
                sessionId: p.sessionId,
                ...(details && p.title ? { title: clip(p.title, titleLimit) } : {}),
                ...(details && tier <= 2 && p.body ? { body: clip(p.body, bodyLimit) } : {}),
                ...(details && p.agentId ? { agentId: p.agentId } : {}),
                ...(details && p.exitCode !== undefined ? { exitCode: p.exitCode } : {}),
                ...(details && tier <= 1 && p.project ? { project: clip(p.project, 80) } : {}),
              }
            case 'turn-ended':
              return {
                ...base,
                kind: 'turn-ended',
                sessionId: p.sessionId,
                ...(details && p.title ? { title: clip(p.title, titleLimit) } : {}),
                ...(details && tier <= 2 && p.body ? { body: clip(p.body, bodyLimit) } : {}),
                ...(details && p.agentId ? { agentId: p.agentId } : {}),
                ...(details && p.workedMs !== undefined ? { workedMs: p.workedMs } : {}),
                ...(details && p.changedFiles !== undefined
                  ? { changedFiles: p.changedFiles }
                  : {}),
                ...(p.waitsOnBackground ? { waitsOnBackground: true as const } : {}),
                ...(p.backgroundTasks ? { backgroundTasks: p.backgroundTasks } : {}),
                ...(p.waitsOnBackground && !details ? { redacted: true as const } : {}),
                ...(details && tier <= 1 && p.project ? { project: clip(p.project, 80) } : {}),
              }
            case 'limit':
              return {
                ...base,
                kind: 'limit',
                agentId: p.agentId,
                ...(p.label ? { label: clip(p.label, 40) } : {}),
                ...(details && p.planLabel ? { planLabel: clip(p.planLabel, 60) } : {}),
                ...(p.resetsAt !== undefined ? { resetsAt: p.resetsAt } : {}),
                ...(p.pausedSessions ? { pausedSessions: p.pausedSessions } : {}),
              }
          }
        }
        // Drop parts and v4 grouped rows first before trimming text.
        let sealed = await seal(buildState(0, true, true))
        for (const tier of [0, 1, 2, 3, 4, 5] as const) {
          if (sealed) break
          sealed = await seal(buildState(tier, false, false))
        }
        if (!sealed) return null
        const staleAfter = activityStaleSeconds(job.payload, at, job.action)
        if (job.action !== 'start') {
          return { type: 'liveactivity', event: job.action, sealed, staleAfter }
        }
        const attributes = await seal({ ...base, kind: 'activity' })
        return attributes
          ? { type: 'liveactivity', event: 'start', sealed, attributes, staleAfter }
          : null
      }
      case 'follow': {
        if (job.action === 'end') {
          const sealed = await seal({
            ...base,
            kind: 'follow',
            phase: job.endPhase ?? 'resting',
            count: 0,
          })
          return sealed ? { type: 'liveactivity', event: 'end', sealed } : null
        }
        const p = job.payload
        if (!p) return null
        const staleAfter = followStaleSeconds(p.phase)
        if (!details) {
          // Privacy mode: emit only phase and count (never titles, lines, project names, or Bot names).
          const sealed = await seal({
            ...base,
            kind: 'follow',
            phase: p.phase,
            count: p.count,
            redacted: true,
          })
          if (!sealed) return null
          return staleAfter === undefined
            ? { type: 'liveactivity', event: 'update', sealed }
            : { type: 'liveactivity', event: 'update', sealed, staleAfter }
        }
        // Graduated compression tiers:
        // 0: full payload including up to 3 lines
        // 1: drop lines first, keep full summary line and metadata
        // 2: shorten line text (80) and drop secondary fields
        // 3: shorten line text (40)
        // 4: minimal fallback keeping phase and count
        const buildFollowState = (tier: 0 | 1 | 2 | 3 | 4): PushContent => {
          const lineLimit = tier <= 1 ? 160 : tier === 2 ? 80 : 40
          const includeLines = tier === 0 && Boolean(p.lines?.length)
          const includeLine = tier <= 3 && Boolean(p.line)
          const includeSecondary = tier <= 1
          const includeProgress = tier <= 3
          return {
            ...base,
            kind: 'follow',
            phase: p.phase,
            count: p.count,
            ...(includeLine && p.line ? { line: clip(p.line, lineLimit) } : {}),
            ...(tier <= 3 && p.since !== undefined ? { since: p.since } : {}),
            ...(includeLines && p.lines
              ? {
                  lines: p.lines.slice(0, MAX_FOLLOW_LINES).map((row) => ({
                    id: row.id,
                    title: clip(row.title, 80),
                    ...(row.detail ? { detail: clip(row.detail, 60) } : {}),
                    ...(row.agentId ? { agentId: row.agentId } : {}),
                    ...(row.botId ? { botId: row.botId } : {}),
                    ...(row.steps?.length ? { steps: row.steps } : {}),
                    ...(row.done !== undefined && row.total !== undefined
                      ? { done: row.done, total: row.total }
                      : {}),
                    ...(row.waits !== undefined ? { waits: row.waits } : {}),
                  })),
                }
              : {}),
            ...(includeProgress && p.done !== undefined && p.total !== undefined
              ? { done: p.done, total: p.total }
              : {}),
            ...(includeSecondary && p.steps?.length ? { steps: p.steps } : {}),
            ...(tier <= 2 && p.files !== undefined && p.files > 0 ? { files: p.files } : {}),
            ...(includeSecondary && p.added !== undefined ? { added: p.added } : {}),
            ...(includeSecondary && p.removed !== undefined ? { removed: p.removed } : {}),
            ...(includeSecondary && p.pullRequest !== undefined
              ? { pullRequest: p.pullRequest }
              : {}),
          }
        }
        let sealed: string | null = null
        for (const tier of [0, 1, 2, 3, 4] as const) {
          sealed = await seal(buildFollowState(tier))
          if (sealed) break
        }
        if (!sealed) return null
        return staleAfter === undefined
          ? { type: 'liveactivity', event: 'update', sealed }
          : { type: 'liveactivity', event: 'update', sealed, staleAfter }
      }
    }
  }
}

/** The event without the answers that allow a request, for a push that does not say all of it. */
function withoutAllowing(event: PushEvent): PushEvent {
  if (event.kind !== 'permission') return event
  const kept = { ...event }
  delete kept.actions
  if (kept.quickOptions?.target !== 'question') delete kept.quickOptions
  return kept
}

/** The event without what its text is made of. */
export function withoutParts(event: PushEvent): PushEvent {
  if (!('parts' in event)) return event
  const kept = { ...event }
  delete kept.parts
  return kept
}

/** The event with all of its parts, then with fewer, then with none, for the first that fits. */
function fewerParts(event: PushEvent): PushEvent[] {
  const without = withoutParts(event)
  if (!('parts' in event) || !event.parts) return [without]
  const parts = partsWithoutReply(event.parts)
  return parts ? [event, { ...event, parts }, without] : [event, without]
}

/** The event without details/answers that require showing content on the Lock Screen. */
export function withoutActions(event: PushEvent): PushEvent {
  switch (event.kind) {
    case 'permission': {
      const { kind, sessionId, requestId, actionKind } = event
      return {
        kind,
        sessionId,
        ...(requestId === undefined ? {} : { requestId }),
        // 仅保留提问类别标记以在隐私模式区分「等待审批」与「Agent 提问」，不暴露任何内容。
        ...(actionKind === 'question' ? { actionKind } : {}),
      }
    }
    case 'turn-ended':
      return { kind: 'turn-ended', sessionId: event.sessionId }
    case 'error':
      return { kind: 'error', sessionId: event.sessionId }
    case 'routine-ended':
      return { kind: 'routine-ended', sessionId: event.sessionId }
    default:
      return event
  }
}

/** The token a push goes to: the device's, or its Live Activity's; null when it has none. */
function tokenOf(push: DevicePush, job: PushJob): Entry['token'] | null {
  const target = push.target
  if (!target) return null
  const { environment } = target.apns
  if (job.type === 'follow') {
    const key = followSubjectKey(job.follow)
    const matched = target.activity?.follows?.find(
      (item) => item.token === job.token && followSubjectKey(item.subject) === key,
    )
    if (!matched) return null
    return { kind: 'activity-follow', token: matched.token, environment }
  }
  if (job.type !== 'activity') return { kind: 'device', token: target.apns.token, environment }
  const token = job.action === 'start' ? target.activity?.start : target.activity?.update
  if (!token) return null
  return { kind: job.action === 'start' ? 'activity-start' : 'activity-update', token, environment }
}

async function refusalOf(response: Response): Promise<PushRefusal | null> {
  try {
    const { error } = (await response.json()) as { error?: unknown }
    return typeof error === 'string' && REFUSALS.includes(error) ? (error as PushRefusal) : null
  } catch {
    return null
  }
}

/** The wait a 429 or 503 asks for in seconds, as milliseconds; null when it asks none. */
export function retryAfter(response: Response): number | null {
  const value = Number(response.headers.get('Retry-After'))
  return Number.isFinite(value) && value > 0 ? value * 1000 : null
}
