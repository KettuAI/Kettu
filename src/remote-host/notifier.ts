// When the host notifies its devices through the push gateway, decided from what the agent host
// reports: a request starts waiting, a turn ends out of view, a turn or a routine fails, a
// routine's run ends. Each device's choices decide what it hears; one that shows the session in
// front hears nothing of it; while the user is at the desktop app, its own notifications tell them
// and devices that want it only while the user is away wait until they leave. A session's
// notifications merge into one, and one that no longer applies, a request answered elsewhere or a
// turn seen since, is withdrawn. Requests that wait also drive each device's Live Activity.
// Devices joining the host are notices of their own: a device of the account that asks to be
// added, until it is answered, and a device that joined, to every device that is not in front.

import type { AttentionParts } from '@shared/attention-parts'
import type {
  HostActivityBackground,
  HostActivityRunning,
  HostActivitySessionMeta,
  HostActivitySnapshot,
} from '@shared/host-control'
import {
  MAX_FOLLOW_LINES,
  MAX_RUNNING_ROWS,
  followSubjectKey,
  supportsBackgroundActivity,
  supportsRichLiveActivity,
  supportsRunningRowsActivity,
  type DevicePush,
  type FollowLine,
  type FollowPhase,
  type FollowStepState,
  type FollowSubject,
  type LiveActivityPlan,
  type LiveActivityRunningRow,
  type LiveQuickOptions,
  type NotificationChoices,
  type PushActions,
  type PushEvent,
  type StoredFollowEnd,
} from '@shared/remote/push'

/** Multi-state semantic payload sent to mobile Live Activities and Lock Screen banners. */
export type LiveActivityPayload =
  | {
      kind: 'waiting'
      count: number
      sessionId: string | null
      title: string | null
      body?: string
      agentId?: string
      requestId?: string
      actions?: PushActions
      since?: number
      actionKind?: 'execute' | 'edit' | 'review' | 'question'
      diffAdded?: number
      diffRemoved?: number
      quickOptions?: LiveQuickOptions
      parts?: AttentionParts
    }
  | {
      kind: 'error'
      sessionId: string
      title: string | null
      body?: string
      agentId?: string
      exitCode?: number
      project?: string
    }
  | {
      kind: 'running'
      sessionId: string
      title: string | null
      body?: string
      agentId?: string
      turnStartedAt?: number
      phase?: string
      activityKind?: string
      runningCount?: number
      plan?: LiveActivityPlan
      project?: string
      /** v4+ only when multiple sessions run and nothing is followed on this host. */
      rows?: LiveActivityRunningRow[]
      /** Total number of distinct running groups corresponding to `rows` (v4+ only). */
      rowCount?: number
    }
  | {
      kind: 'turn-ended'
      sessionId: string
      title: string | null
      body?: string
      agentId?: string
      workedMs?: number
      changedFiles?: number
      project?: string
      waitsOnBackground?: true
      backgroundTasks?: number
    }
  | {
      kind: 'limit'
      agentId: string
      label?: string
      planLabel?: string
      resetsAt?: number
      pausedSessions?: number
      pausedAt?: number
    }

export type AttentionKind =
  'permission' | 'turn-ended' | 'error' | 'routine-ended' | 'routine-paused' | 'plan-limit'

/** What the agent host says needs the user, as the remote host hears it from its parent. */
export interface Attention {
  kind: AttentionKind
  /** Every kind except `routine-paused` and `plan-limit`, which name their agent instead. */
  sessionId?: string
  agentId?: string
  /** Number of modified files on turn completion for mobile subtitles. */
  changedFiles?: number
  /** Plan limit alert severity and deduplication key. */
  limitLevel?: 'warning' | 'reached' | 'reset'
  limitKey?: string
  /** A session's reminder came due: told as a request that waits is, until it is handled. */
  reminder?: boolean
  title: string
  body: string
  /** What the title and body are made of. */
  parts?: AttentionParts
  /** The request that waits, which the waiting list names until it is answered or withdrawn. */
  requestId?: string
  /** The one-time answers a notification may offer, when the request fits in one. */
  actions?: PushActions
  /** Request semantic kind and 2-3 quick options for mobile Live Activities and alerts. */
  actionKind?: 'execute' | 'edit' | 'review' | 'question'
  quickOptions?: LiveQuickOptions
  /** Line diff counts for file edit approvals. */
  diffAdded?: number
  diffRemoved?: number
  /** The session was in front of a window or a device when this happened. */
  inFront: boolean
  /** Whether a local desktop window (non-device port) had the session in front then. */
  localInFront?: boolean
  /** The devices that had it in front then. */
  devices: string[]
}

/** Semantic payload sent to a followed Live Activity card (`Activity<FollowAttributes>` on iOS). */
export interface FollowActivityPayload {
  phase: FollowPhase
  count: number
  line?: string
  since?: number
  lines?: FollowLine[]
  done?: number
  total?: number
  steps?: FollowStepState[]
  files?: number
  added?: number
  removed?: number
  pullRequest?: number
}

/** A push for the sender to seal, sign and send. */
export type PushJob = {
  deviceId: string
  /** What the notification's tag is made of: a session's id, `routines:<agent>`, `activity`, or `follow:<subject>`. */
  subject: string
} & (
  | { type: 'alert'; event: PushEvent; title: string; body: string; occurredAt?: number }
  | { type: 'background'; event: PushEvent }
  | {
      type: 'activity'
      action: 'start' | 'update' | 'end'
      count: number
      sessionId: string | null
      title: string | null
      payload?: LiveActivityPayload
    }
  | {
      type: 'follow'
      action: 'update' | 'end'
      /** APNs Live Activity update token bound strictly to this followed card. */
      token: string
      /** Subject followed by this card on this host. */
      follow: FollowSubject
      /** Semantic state for `update` (omitted for `end`). */
      payload?: FollowActivityPayload
      /** Final phase sealed inside `end` (`done`, `failed`, or `resting`). */
      endPhase?: 'done' | 'failed' | 'resting'
    }
)

export interface NotifierDevice {
  id: string
  push: DevicePush
}

export interface NotifierOptions {
  /** The paired devices that set notifications. */
  devices(): NotifierDevice[]
  /** Whether the device shows the session in front now. */
  showing(deviceId: string, sessionId: string): boolean
  /**
   * Whether the device shows the host's notifications itself now, as a browser's page does while
   * it is connected: it is pushed nothing meanwhile.
   */
  notifiesItself?(deviceId: string): boolean
  /** Whether the device is connected and in front, so it shows a notice in the app instead. */
  foreground?(deviceId: string): boolean
  /** Sessions the device last showed in front (retained while backgrounded) to prefer on its Live Activity. */
  focusedSessions?(deviceId: string): readonly string[]
  send(job: PushJob): void
  /** Cancels a queued or retrying push for the same device and key. */
  cancel?(deviceId: string, key: string): void
  /** Persists a followed card's post-completion end deadline with the device for restart survival. */
  setFollowEnd?(deviceId: string, entry: StoredFollowEnd): void
  /** Clears a persisted post-completion end deadline when work resumes or the card ends. */
  clearFollowEnd?(deviceId: string, token: string): void
  /** How long a device's notifications of one subject wait to merge into one. */
  mergeMs?: number
  /**
   * Minimum interval between minor in-flight `running` Live Activity updates (such as tool `body`,
   * `phase`, or `activityKind` churn). High-priority transitions (`kind`, `sessionId`, `plan`,
   * `runningCount`, `waiting`, `error`, `turn-ended`, `limit`, `end`) bypass this cooldown.
   */
  runningUpdateMinIntervalMs?: number
  /** Clock used for expiry and catch-up age checks; defaults to `Date.now`. */
  now?: () => number
}

/** The subject of the Live Activity's tag. */
export const ACTIVITY_SUBJECT = 'activity'

/** Tag subject for a followed Live Activity card (hashed before leaving the host). */
export const followTagSubject = (subject: FollowSubject): string =>
  `follow:${followSubjectKey(subject)}`

/** Sender cancellation key for transient followed-card updates (scoped to one token). */
export const followUpdateKey = (token: string): string => `follow:${token}`

/** The subject of the notice of a device of the account that asks to be added. */
export const DEVICE_REQUEST_SUBJECT = 'device-request'

const REMINDER_SUBJECT = 'reminder:'

const reminderSubject = (sessionId: string): string => `${REMINDER_SUBJECT}${sessionId}`

/** Whether a push is about a session's reminder, not a turn of it. */
export const isReminderSubject = (subject: string): boolean => subject.startsWith(REMINDER_SUBJECT)

/** A notice about devices, which goes out at once to each device that wants it. */
export interface DeviceNotice {
  subject: string
  event: PushEvent
  title: string
  body: string
}

const MERGE_MS = 1000
/** Minimum interval between minor running Live Activity refreshes (`body`/`phase`/`activityKind`). */
export const RUNNING_UPDATE_MIN_INTERVAL_MS = 20_000
const ERROR_ACTIVITY_MS = 15 * 60_000
const ENDED_ACTIVITY_MS = 2 * 60_000
const LIMIT_ACTIVITY_MS = 30 * 60_000
/** How long a finished (`done` / `failed`) followed card stays up before APNs `end` dismisses it. */
export const FOLLOW_DONE_END_MS = 10 * 60_000
/** How often an unchanged background wait is sent again, inside the 30 minutes until it is stale. */
const BACKGROUND_REFRESH_MS = 20 * 60_000
/** Sentinel fingerprint for a followed card restored in its post-completion window after restart. */
const RESTORED_FOLLOW_FINGERPRINT = '__restored__'
/** Maximum age for non-blocking terminal notices (`turn-ended`, `error`, `routine-ended`) when catching up on away transition. */
export const AWAY_CATCHUP_MAX_AGE_MS = 5 * 60_000
/** Maximum age after which non-blocking turn/routine completion alerts are dropped instead of delivered late. */
export const STALE_TURN_ALERT_MS = 15 * 60_000
/** Maximum retention window waiting for an update token to send a deferred Live Activity `end` (matches iOS 8h Live Activity lifetime). */
const PENDING_END_TTL_MS = 8 * 60 * 60_000
/** Node.js setTimeout caps delays at 2^31 - 1 ms (~24.8 days); chain longer waits. */
const MAX_ACTIVITY_TIMER_MS = 2_147_483_647

/**
 * Only actionable `waiting` requests may remotely push-to-start a new Live Activity when the device
 * has not reported an active update token. Starting a `running` activity via push-to-start while
 * the iOS app is suspended does not wake the app to report an update token, leaving the host
 * unable to remotely end the activity when work finishes or the user returns to the desktop.
 * Foreground-created local activities report an update token and receive all multi-state updates
 * (`running`, `waiting`, `error`, `turn-ended`, `limit`, and `end`) in the background.
 */
function canStartActivity(payload: LiveActivityPayload): boolean {
  return payload.kind === 'waiting'
}

/**
 * Computes the high-priority semantic key for a Live Activity payload. Changes to this key always
 * flush immediately (after `mergeMs`), while minor `running` text/phase churn (`body`, `phase`,
 * `activityKind`) is throttled to prevent repeated Dynamic Island icon bounce.
 */
function activityUrgentKey(payload: LiveActivityPayload): string {
  if (payload.kind !== 'running') return JSON.stringify(payload)
  return JSON.stringify({
    kind: payload.kind,
    sessionId: payload.sessionId,
    agentId: payload.agentId ?? null,
    title: payload.title,
    project: payload.project ?? null,
    runningCount: payload.runningCount ?? null,
    plan: payload.plan ?? null,
    ...(payload.rows ? { rows: payload.rows, rowCount: payload.rowCount ?? null } : {}),
  })
}

function followUrgentKey(payload: FollowActivityPayload): string {
  if (payload.phase !== 'working') return JSON.stringify(payload)
  return JSON.stringify({
    phase: payload.phase,
    count: payload.count,
    done: payload.done ?? null,
    total: payload.total ?? null,
    steps: payload.steps ?? null,
    lineIds:
      payload.lines?.map((item) => ({
        id: item.id,
        waits: item.waits === true,
        done: item.done ?? null,
        total: item.total ?? null,
        steps: item.steps ?? null,
      })) ?? null,
  })
}

const followCardKey = (deviceId: string, token: string): string => `${deviceId}\n${token}`

interface FollowStateTrack {
  subject: FollowSubject
  subjectKey: string
  /** True once this follow card observed active work (`working`, `needsYou`, or `background`). */
  seenActive: boolean
  /** Fingerprint of the last sent update; empty before first send or after foregrounding. */
  fingerprint: string
  urgentKey?: string
  lastSentAt?: number
  /** Scheduled ms timestamp when APNs `end` must dismiss this finished card. */
  endAt?: number
  endPhase?: 'done' | 'failed'
  /** Cached terminal payload kept across the 10-minute grace window after `snap.ended` expires. */
  terminalPayload?: FollowActivityPayload
}

function sessionMeta(snap: HostActivitySnapshot, sessionId: string): HostActivitySessionMeta {
  return snap.follow?.bySession[sessionId] ?? {}
}

function buildRunningRows(
  activeRunning: readonly HostActivityRunning[],
  snap: HostActivitySnapshot,
  focused: ReadonlySet<string>,
): { rows: LiveActivityRunningRow[]; rowCount: number } {
  interface Group {
    key: string
    kind: 'bot' | 'project' | 'session'
    id: string
    name: string
    count: number
    agentId?: string
    latestStartedAt: number
    isFocused: boolean
  }
  const groups = new Map<string, Group>()
  for (const item of activeRunning) {
    const meta = sessionMeta(snap, item.sessionId)
    let key: string
    let kind: 'bot' | 'project' | 'session'
    let id: string
    let name: string
    if (meta.botId) {
      key = `bot:${meta.botId}`
      kind = 'bot'
      id = meta.botId
      name = meta.botName || snap.follow?.bots?.[meta.botId]?.name || item.title
    } else if (!meta.scratch && !meta.botMain && (meta.projectPath || item.project)) {
      const projId = meta.projectPath ?? item.project!
      key = `project:${projId}`
      kind = 'project'
      id = projId
      name =
        (meta.projectPath ? snap.follow?.projects?.[meta.projectPath]?.name : undefined) ||
        item.project ||
        projId
    } else {
      key = `session:${item.sessionId}`
      kind = 'session'
      id = item.sessionId
      name = item.title
    }
    const itemFocused =
      focused.has(item.sessionId) || (item.parentId != null && focused.has(item.parentId))
    const existing = groups.get(key)
    if (existing) {
      existing.count++
      if (item.turnStartedAt >= existing.latestStartedAt) {
        existing.latestStartedAt = item.turnStartedAt
        existing.agentId = item.agentId
      }
      if (itemFocused) existing.isFocused = true
    } else {
      groups.set(key, {
        key,
        kind,
        id,
        name,
        count: 1,
        agentId: item.agentId,
        latestStartedAt: item.turnStartedAt,
        isFocused: itemFocused,
      })
    }
  }
  const ordered = [...groups.values()].sort((a, b) => {
    if (a.isFocused !== b.isFocused) return a.isFocused ? -1 : 1
    if (a.count !== b.count) return b.count - a.count
    if (a.latestStartedAt !== b.latestStartedAt) return b.latestStartedAt - a.latestStartedAt
    return a.key.localeCompare(b.key)
  })
  return {
    rows: ordered.slice(0, MAX_RUNNING_ROWS).map(({ kind, id, name, count, agentId }) => ({
      kind,
      id,
      name,
      count,
      ...(agentId ? { agentId } : {}),
    })),
    rowCount: ordered.length,
  }
}

const waitsOnBackground = (payload: LiveActivityPayload): boolean =>
  payload.kind === 'turn-ended' && payload.waitsOnBackground === true

function endedPayload(item: HostActivityBackground): LiveActivityPayload & { kind: 'turn-ended' } {
  return {
    kind: 'turn-ended',
    sessionId: item.sessionId,
    title: item.title,
    agentId: item.agentId,
    ...(item.body ? { body: item.body } : {}),
    ...(item.workedMs !== undefined ? { workedMs: item.workedMs } : {}),
    ...(item.changedFiles !== undefined ? { changedFiles: item.changedFiles } : {}),
    ...(item.project ? { project: item.project } : {}),
  }
}

function backgroundPayload(item: HostActivityBackground): LiveActivityPayload {
  return {
    ...endedPayload(item),
    waitsOnBackground: true,
    ...(item.backgroundTasks ? { backgroundTasks: item.backgroundTasks } : {}),
  }
}

/** What a device's notification of a subject is about now. */
interface Told {
  kind: AttentionKind
  requestId: string | undefined
}

interface Activity {
  running: boolean
  /** Last fingerprint sent to the gateway, used to decide whether an update is needed once a token arrives. */
  fingerprint: string
  /** High-priority semantic key of the last sent Live Activity payload. */
  urgentKey?: string
  /** Timestamp (ms) when the last remote Live Activity start/update was sent. */
  lastSentAt?: number
  /** Update token targeted by the last remote update so token rotation always triggers a fresh sync. */
  token?: string
  /** A push-to-start was issued and the device has not reported an update token yet. */
  awaitingToken?: boolean
  /** The exact start job awaiting delivery/token so unsent starts can clear `awaitingToken` safely. */
  startJob?: PushJob
  /** Activity cleared before an update token arrived; send `end` immediately once the token arrives. */
  pendingEnd?: boolean
  pendingEndAt?: number
}

/** Whether a push reaches the device: through APNs or Web Push. */
const reachable = (push: DevicePush): boolean => push.target !== null || push.web !== undefined

const subjectOf = (attention: Attention): string => {
  if (attention.kind === 'routine-paused') return `routines:${attention.agentId}`
  if (attention.kind === 'plan-limit') return `limit:${attention.limitKey ?? attention.agentId}`
  if (attention.reminder) return reminderSubject(attention.sessionId!)
  return attention.sessionId!
}

function wants(choices: NotificationChoices, attention: Attention): boolean {
  if (attention.reminder) return choices.permission
  switch (attention.kind) {
    case 'permission':
      return choices.permission
    case 'turn-ended':
      return choices.turnEnded
    case 'error':
      return choices.errors
    case 'routine-ended':
    case 'routine-paused':
      return choices.routines
    case 'plan-limit':
      return choices.planLimits === true
  }
}

function pushEvent(attention: Attention): PushEvent {
  switch (attention.kind) {
    case 'permission':
      return {
        kind: 'permission',
        sessionId: attention.sessionId!,
        ...(attention.agentId ? { agentId: attention.agentId } : {}),
        ...(attention.requestId ? { requestId: attention.requestId } : {}),
        ...(attention.actions ? { actions: attention.actions } : {}),
        ...(attention.actionKind ? { actionKind: attention.actionKind } : {}),
        ...(attention.quickOptions ? { quickOptions: attention.quickOptions } : {}),
        ...(attention.parts ? { parts: attention.parts } : {}),
      }
    case 'turn-ended':
      return {
        kind: 'turn-ended',
        sessionId: attention.sessionId!,
        ...(attention.agentId ? { agentId: attention.agentId } : {}),
        ...(attention.changedFiles ? { changedFiles: attention.changedFiles } : {}),
        ...(attention.parts ? { parts: attention.parts } : {}),
      }
    case 'error':
      return {
        kind: 'error',
        sessionId: attention.sessionId!,
        ...(attention.agentId ? { agentId: attention.agentId } : {}),
      }
    case 'routine-ended':
      return {
        kind: 'routine-ended',
        sessionId: attention.sessionId!,
        ...(attention.agentId ? { agentId: attention.agentId } : {}),
      }
    case 'routine-paused':
      return { kind: 'routine-paused', agentId: attention.agentId! }
    case 'plan-limit':
      return {
        kind: 'plan-limit',
        agentId: attention.agentId!,
        ...(attention.limitLevel ? { limitLevel: attention.limitLevel } : {}),
      }
  }
}

/** An unresolved attention entry kept in `open` alongside the timestamp when it occurred. */
interface OpenAttention {
  attention: Attention
  at: number
}

export class Notifier {
  /** Whether the user is at the desktop app; null where the host cannot tell, as the daemon. */
  private present: boolean | null = null
  /** What waits for an answer, by session: the ids the agent host listed. */
  private waiting = new Map<string, Set<string>>()
  /** Sessions by when a request in them last started waiting, the newest last. */
  private order: string[] = []
  /** Per subject, what a device may still need to hear: a request that waits or a recent turn not seen. */
  private readonly open = new Map<string, OpenAttention>()
  /** Per session, all unresolved permission requests keyed by `requestId` (insertion order = oldest first). */
  private readonly openRequests = new Map<string, Map<string, OpenAttention>>()
  /** Per device, what its notification of each subject is about. */
  private readonly told = new Map<string, Map<string, Told>>()
  /** Per device and subject, the notification waiting to merge with a newer one. */
  private readonly queued = new Map<
    string,
    { attention: Attention; occurredAt: number; timer: NodeJS.Timeout }
  >()
  private readonly activities = new Map<string, Activity>()
  private readonly activityTimers = new Map<string, NodeJS.Timeout>()
  /** Deferred trailing-edge timers for throttled minor `running` updates. */
  private readonly activityThrottleTimers = new Map<string, NodeJS.Timeout>()
  /** Per `(deviceId, token)` state for user-followed Live Activity cards. */
  private readonly followStates = new Map<string, FollowStateTrack>()
  /** Per `(deviceId, token)` throttle and background-refresh timers for followed cards. */
  private readonly followThrottleTimers = new Map<string, NodeJS.Timeout>()
  /** Per `(deviceId, token)` 10-minute post-completion dismissal timers for followed cards. */
  private readonly followEndTimers = new Map<string, NodeJS.Timeout>()
  /** Re-evaluates Live Activities when the earliest timed state (error / ended / limit) expires. */
  private activityExpiryTimer: NodeJS.Timeout | null = null
  /** Per device, the subjects of the device notices it was sent. */
  private readonly noticed = new Map<string, Set<string>>()
  /** Latest host session, error, completion, and limit snapshot driving Live Activities. */
  private hostActivity: HostActivitySnapshot | null = null
  private readonly mergeMs: number
  private readonly runningUpdateMinIntervalMs: number
  private readonly now: () => number

  constructor(private readonly options: NotifierOptions) {
    this.mergeMs = options.mergeMs ?? MERGE_MS
    this.runningUpdateMinIntervalMs =
      options.runningUpdateMinIntervalMs ?? RUNNING_UPDATE_MIN_INTERVAL_MS
    this.now = options.now ?? (() => Date.now())
    this.hydrateFollowEnds()
  }

  /** Something needs the user. */
  attention(attention: Attention): void {
    const agentScoped = attention.kind === 'routine-paused' || attention.kind === 'plan-limit'
    if (agentScoped ? !attention.agentId : !attention.sessionId) return
    // A turn that ended in front of a local window or an actively foregrounded device was seen there.
    if (attention.kind === 'turn-ended' && !attention.reminder && this.seenInFront(attention)) {
      return
    }
    const now = this.now()
    this.pruneStaleOpen(now)
    const subject = subjectOf(attention)
    if (!agentScoped) this.open.set(subject, { attention, at: now })
    if (attention.kind === 'permission') {
      if (attention.requestId) {
        const byReq = this.openRequests.get(subject) ?? new Map<string, OpenAttention>()
        byReq.delete(attention.requestId)
        byReq.set(attention.requestId, { attention, at: now })
        this.openRequests.set(subject, byReq)
      }
      this.order = [...this.order.filter((id) => id !== subject), subject]
    }
    for (const device of this.options.devices()) this.consider(device, subject, attention, now)
    if (attention.kind === 'permission') this.activitiesChanged()
  }

  /** What waits for an answer now, by session; requests answered or withdrawn are gone from it. */
  setWaiting(sessions: Record<string, string[]>): void {
    this.waiting = new Map(
      Object.entries(sessions)
        .filter(([, ids]) => ids.length > 0)
        .map(([sessionId, ids]) => [sessionId, new Set(ids)]),
    )
    this.order = this.order.filter((sessionId) => this.waiting.has(sessionId))
    for (const [sessionId, byReq] of this.openRequests) {
      const liveIds = this.waiting.get(sessionId)
      if (!liveIds) {
        this.openRequests.delete(sessionId)
        continue
      }
      for (const reqId of byReq.keys()) {
        if (!liveIds.has(reqId)) byReq.delete(reqId)
      }
      if (byReq.size === 0) this.openRequests.delete(sessionId)
    }
    for (const [subject, entry] of this.open) {
      if (entry.attention.kind === 'permission' && !this.stillWaiting(entry.attention)) {
        const remaining = this.latestOpenRequest(subject)
        if (remaining) {
          this.open.set(subject, remaining)
        } else {
          this.open.delete(subject)
        }
      }
    }
    for (const [key, queued] of this.queued) {
      if (queued.attention.kind === 'permission' && !this.stillWaiting(queued.attention)) {
        clearTimeout(queued.timer)
        this.queued.delete(key)
      }
    }
    for (const [deviceId, told] of this.told) {
      for (const [subject, what] of told) {
        // Another request of the session may still wait, whose answer finds out it was answered.
        if (what.kind === 'permission' && !this.waiting.has(subject)) {
          this.withdraw(deviceId, subject, told)
        }
      }
    }
    this.activitiesChanged()
  }

  /** A session was seen: its turn's notifications no longer apply. */
  seen(sessionId: string): void {
    for (const subject of [sessionId, reminderSubject(sessionId)]) {
      const entry = this.open.get(subject)
      if (entry && entry.attention.kind !== 'permission') this.open.delete(subject)
      for (const [key, queued] of this.queued) {
        if (subjectOf(queued.attention) === subject && queued.attention.kind !== 'permission') {
          clearTimeout(queued.timer)
          this.queued.delete(key)
        }
      }
      for (const [deviceId, told] of this.told) {
        const what = told.get(subject)
        if (what && what.kind !== 'permission') this.withdraw(deviceId, subject, told)
      }
    }
  }

  /**
   * Whether the user is at the desktop app now. Once they leave, still-waiting requests and
   * recent unseen terminal notices (within `AWAY_CATCHUP_MAX_AGE_MS`) reach held-back devices;
   * older unread turns that finished while the user was working at the host are not replayed.
   */
  setPresent(present: boolean): void {
    const was = this.present
    this.present = present
    if (present) {
      // User returned to the desktop: recompute Live Activities so background `onlyAway` devices end promptly.
      if (was !== true) this.activitiesChanged()
      return
    }
    if (was !== true) return
    const now = this.now()
    this.pruneStaleOpen(now)
    for (const [subject, entry] of this.open) {
      const { attention, at } = entry
      if (attention.kind === 'permission') {
        if (!this.stillWaiting(attention)) {
          this.open.delete(subject)
          continue
        }
      } else if (!attention.reminder && now - at > AWAY_CATCHUP_MAX_AGE_MS) {
        // Older unread terminal events happened while the user was at the host; do not replay hours later.
        continue
      }
      for (const device of this.options.devices()) {
        const what = this.told.get(device.id)?.get(subject)
        if (what?.kind === attention.kind && what.requestId === attention.requestId) continue
        this.consider(device, subject, attention, at)
      }
    }
    this.activitiesChanged()
  }

  /** Re-validates a push right before sending to the gateway so stale or resolved notices are dropped. */
  isJobValid(job: PushJob): boolean {
    const device = this.options.devices().find((entry) => entry.id === job.deviceId)
    if (!device || !reachable(device.push)) return false
    // Withdrawals and Live Activity ends are cleanup actions and are always allowed through.
    if (job.type === 'background') return true
    if ((job.type === 'activity' || job.type === 'follow') && job.action === 'end') return true
    if (job.type === 'follow') {
      if (this.options.foreground?.(job.deviceId)) return false
      const follows = device.push.target?.activity?.follows
      if (!follows?.length) return false
      const key = followSubjectKey(job.follow)
      return follows.some(
        (item) => item.token === job.token && followSubjectKey(item.subject) === key,
      )
    }
    const { choices } = device.push
    if (job.type === 'alert') {
      if (this.held(choices)) return false
      const { event } = job
      if (event.kind === 'permission') {
        const ids = this.waiting.get(event.sessionId)
        if (!ids) return false
        return event.requestId === undefined || ids.has(event.requestId)
      }
      if (event.kind === 'turn-ended' || event.kind === 'routine-ended') {
        if (
          !isReminderSubject(job.subject) &&
          job.occurredAt !== undefined &&
          this.now() - job.occurredAt > STALE_TURN_ALERT_MS
        ) {
          return false
        }
        return this.open.has(job.subject)
      }
      if (event.kind === 'error') {
        return this.open.has(job.subject)
      }
      return true
    }
    // `onlyAway` blocks remote push-to-start while the user is at the desktop, but lets an
    // already-active Live Activity (with an update token from the phone) keep updating until done.
    if (this.held(choices) && (job.action === 'start' || !device.push.target?.activity?.update)) {
      return false
    }
    // Suppress remote push-to-start and updates while the foreground app drives the Live Activity locally.
    if (this.options.foreground?.(job.deviceId)) return false
    const allowRich = supportsRichLiveActivity(device.push)
    const supportsV2 = Boolean(
      device.push.target?.activity?.version && device.push.target.activity.version >= 2,
    )
    if (job.payload && job.payload.kind !== 'waiting') {
      if (!supportsV2) return false
      if (job.payload.kind !== 'error' && !allowRich) return false
    }
    const hasFollows = Boolean(device.push.target?.activity?.follows?.length)
    const focusedSessions = this.options.focusedSessions?.(job.deviceId) ?? []
    const current = this.pickActivityPayload(
      choices,
      allowRich,
      supportsV2,
      focusedSessions,
      supportsBackgroundActivity(device.push),
      supportsRunningRowsActivity(device.push) && !hasFollows,
    )
    if (!current) return false
    if (job.action === 'start') {
      if (!canStartActivity(current)) return false
      if (job.payload && !canStartActivity(job.payload)) return false
    }
    const isWaitingJob = job.payload ? job.payload.kind === 'waiting' : job.count > 0
    if (isWaitingJob && current.kind !== 'waiting') return false
    return true
  }

  /**
   * Clears `awaitingToken` when `PushSender` confirms a `push-to-start` job was never sent to APNs
   * (e.g., cancelled while queued, signed out, or definitively refused by the gateway), preventing
   * the device from getting stuck waiting for an update token that will never arrive.
   */
  activityStartNotSent(job: PushJob): void {
    if (job.type !== 'activity' || job.action !== 'start') return
    const state = this.activities.get(job.deviceId)
    if (state?.awaitingToken && state.startJob === job) {
      this.activities.delete(job.deviceId)
    }
  }

  /** Tells every device that wants notices about devices, but `except`. */
  deviceNotice(notice: DeviceNotice, except?: string): void {
    for (const device of this.options.devices()) {
      if (device.id === except) continue
      const { push } = device
      if (!reachable(push) || !push.choices.device || this.held(push.choices)) continue
      if (this.options.notifiesItself?.(device.id)) continue
      if (this.options.foreground?.(device.id)) continue
      const { subject, event, title, body } = notice
      // Only a request is withdrawn later; a device that joined stays told.
      if (subject === DEVICE_REQUEST_SUBJECT) {
        const noticed = this.noticed.get(device.id) ?? new Set<string>()
        noticed.add(subject)
        this.noticed.set(device.id, noticed)
      }
      this.options.send({
        deviceId: device.id,
        subject,
        type: 'alert',
        event,
        title,
        body,
        occurredAt: this.now(),
      })
    }
  }

  /** A device notice no longer applies, as a request answered elsewhere: it is withdrawn. */
  withdrawNotice(subject: string): void {
    for (const [deviceId, noticed] of this.noticed) {
      if (!noticed.delete(subject)) continue
      this.options.send({ deviceId, subject, type: 'background', event: { kind: 'withdraw' } })
    }
  }

  /** A device changed its target or choices: its Live Activity follows. */
  deviceChanged(): void {
    this.activitiesChanged()
  }

  /** Syncs device Live Activities when the host's running, error, ended, or limit snapshot changes. */
  setActivity(activity: HostActivitySnapshot): void {
    this.hostActivity = activity
    this.scheduleActivityExpiry()
    this.activitiesChanged()
  }

  /** A device was removed: nothing more goes to it. */
  forget(deviceId: string): void {
    this.told.delete(deviceId)
    this.noticed.delete(deviceId)
    this.activities.delete(deviceId)
    const timer = this.activityTimers.get(deviceId)
    if (timer) clearTimeout(timer)
    this.activityTimers.delete(deviceId)
    this.clearActivityThrottle(deviceId)
    const prefix = `${deviceId}\n`
    for (const key of [...this.followStates.keys()]) {
      if (key.startsWith(prefix)) this.followStates.delete(key)
    }
    for (const [key, t] of [...this.followThrottleTimers]) {
      if (key.startsWith(prefix)) {
        clearTimeout(t)
        this.followThrottleTimers.delete(key)
      }
    }
    for (const [key, t] of [...this.followEndTimers]) {
      if (key.startsWith(prefix)) {
        clearTimeout(t)
        this.followEndTimers.delete(key)
      }
    }
    for (const [key, queued] of this.queued) {
      if (key.startsWith(prefix)) {
        clearTimeout(queued.timer)
        this.queued.delete(key)
      }
    }
  }

  stop(): void {
    for (const queued of this.queued.values()) clearTimeout(queued.timer)
    this.queued.clear()
    for (const timer of this.activityTimers.values()) clearTimeout(timer)
    this.activityTimers.clear()
    for (const timer of this.activityThrottleTimers.values()) clearTimeout(timer)
    this.activityThrottleTimers.clear()
    for (const timer of this.followThrottleTimers.values()) clearTimeout(timer)
    this.followThrottleTimers.clear()
    for (const timer of this.followEndTimers.values()) clearTimeout(timer)
    this.followEndTimers.clear()
    this.clearActivityExpiry()
  }

  private clearActivityThrottle(deviceId: string): void {
    const timer = this.activityThrottleTimers.get(deviceId)
    if (!timer) return
    clearTimeout(timer)
    this.activityThrottleTimers.delete(deviceId)
  }

  /**
   * Whether the session was genuinely in front of a local desktop window or an actively
   * foregrounded device when `attention` happened (ignoring stale backgrounded device ports
   * kept open by `agent-host` for quick resume).
   */
  private seenInFront(attention: Attention): boolean {
    if (attention.localInFront === true) return true
    if (
      attention.localInFront === undefined &&
      attention.inFront &&
      attention.devices.length === 0
    ) {
      return true
    }
    const { sessionId } = attention
    if (sessionId === undefined) return false
    if (
      attention.devices.some((deviceId) =>
        this.options.foreground
          ? this.options.foreground(deviceId)
          : this.options.showing(deviceId, sessionId),
      )
    ) {
      return true
    }
    return this.options.devices().some((device) => this.options.showing(device.id, sessionId))
  }

  private held(choices: NotificationChoices): boolean {
    return choices.onlyAway && this.present === true
  }

  private pruneStaleOpen(now: number): void {
    for (const [subject, entry] of this.open) {
      if (entry.attention.kind === 'permission' || entry.attention.reminder) continue
      if (now - entry.at > STALE_TURN_ALERT_MS) {
        this.open.delete(subject)
      }
    }
  }

  /** Queues the attention for a device that wants it now. */
  private consider(
    device: NotifierDevice,
    subject: string,
    attention: Attention,
    occurredAt: number,
  ): void {
    const { choices } = device.push
    if (!reachable(device.push) || !wants(choices, attention) || this.held(choices)) return
    if (this.options.notifiesItself?.(device.id)) return
    const { sessionId } = attention
    if (sessionId !== undefined) {
      if (choices.muted.includes(sessionId)) return
      // Agent-host `front.devices` stays populated while a backgrounded mobile session
      // waits to resume, so only suppress on it when the device is actually foregrounded.
      if (attention.devices.includes(device.id) && this.options.foreground?.(device.id)) return
      if (this.options.showing(device.id, sessionId)) return
    }
    const key = `${device.id}\n${subject}`
    const queued = this.queued.get(key)
    if (queued) clearTimeout(queued.timer)
    const timer = setTimeout(() => {
      this.queued.delete(key)
      this.deliver(device.id, subject, attention, occurredAt)
    }, this.mergeMs)
    timer.unref?.()
    this.queued.set(key, { attention, occurredAt, timer })
  }

  private deliver(
    deviceId: string,
    subject: string,
    attention: Attention,
    occurredAt: number,
  ): void {
    const device = this.options.devices().find((entry) => entry.id === deviceId)
    if (!device || !reachable(device.push) || this.held(device.push.choices)) return
    if (this.options.notifiesItself?.(deviceId)) return
    if (attention.sessionId !== undefined && this.options.showing(deviceId, attention.sessionId)) {
      return
    }
    if (!this.applies(subject, attention)) return
    let told = this.told.get(deviceId)
    if (!told) {
      told = new Map()
      this.told.set(deviceId, told)
    }
    told.set(subject, { kind: attention.kind, requestId: attention.requestId })
    this.options.send({
      deviceId,
      subject,
      type: 'alert',
      event: pushEvent(attention),
      title: attention.title,
      body: attention.body,
      occurredAt,
    })
  }

  /** Whether the attention still needs the user: its request waits, or its turn was not seen. */
  private applies(subject: string, attention: Attention): boolean {
    if (attention.kind === 'routine-paused' || attention.kind === 'plan-limit') return true
    if (attention.kind === 'permission') return this.stillWaiting(attention)
    return this.open.get(subject)?.attention === attention
  }

  private stillWaiting(attention: Attention): boolean {
    const ids = this.waiting.get(attention.sessionId!)
    if (!ids) return false
    // A routine's request names none: its session waiting is enough.
    return attention.requestId === undefined || ids.has(attention.requestId)
  }

  private withdraw(deviceId: string, subject: string, told: Map<string, Told>): void {
    told.delete(subject)
    const event: PushEvent = subject.startsWith('routines:')
      ? { kind: 'withdraw' }
      : {
          kind: 'withdraw',
          sessionId: isReminderSubject(subject) ? subject.slice(REMINDER_SUBJECT.length) : subject,
        }
    this.options.send({ deviceId, subject, type: 'background', event })
  }

  private clearActivityExpiry(): void {
    if (!this.activityExpiryTimer) return
    clearTimeout(this.activityExpiryTimer)
    this.activityExpiryTimer = null
  }

  /** Returns the latest still-waiting permission attention for `sessionId`, if any. */
  private latestOpenRequest(sessionId: string): OpenAttention | undefined {
    const byReq = this.openRequests.get(sessionId)
    if (!byReq || byReq.size === 0) return undefined
    let latest: OpenAttention | undefined
    for (const entry of byReq.values()) {
      if (this.stillWaiting(entry.attention)) latest = entry
    }
    return latest
  }

  private limitExpiry(
    limit: NonNullable<HostActivitySnapshot['limit']>,
    now: number,
  ): number | null {
    const cap = (limit.pausedAt ?? now) + LIMIT_ACTIVITY_MS
    if (limit.resetsAt === undefined) return cap
    return Math.min(cap, limit.resetsAt)
  }

  /** Earliest future timestamp at which a timed activity entry expires, or null if none remain. */
  private nextActivityExpiry(now: number): number | null {
    const snap = this.hostActivity
    if (!snap) return null
    let earliest: number | null = null
    const consider = (at: number): void => {
      if (!Number.isFinite(at) || at <= now) return
      if (earliest === null || at < earliest) earliest = at
    }
    for (const item of snap.error) consider(item.endedAt + ERROR_ACTIVITY_MS)
    for (const item of snap.ended) consider(item.endedAt + ENDED_ACTIVITY_MS)
    for (const item of snap.background ?? []) consider(item.endedAt + ENDED_ACTIVITY_MS)
    if (snap.limit && (snap.limit.pausedSessions ?? 0) > 0) {
      const limitEnd = this.limitExpiry(snap.limit, now)
      if (limitEnd !== null) consider(limitEnd)
    }
    return earliest
  }

  /** Schedules a single timer for the earliest upcoming expiry so idle hosts still end activities. */
  private scheduleActivityExpiry(): void {
    this.clearActivityExpiry()
    const now = this.now()
    const earliest = this.nextActivityExpiry(now)
    if (earliest === null) return
    const delay = Math.min(earliest - now, MAX_ACTIVITY_TIMER_MS)
    const timer = setTimeout(() => {
      this.activityExpiryTimer = null
      if (this.now() < earliest) {
        this.scheduleActivityExpiry()
        return
      }
      this.activitiesChanged()
      this.scheduleActivityExpiry()
    }, delay)
    timer.unref?.()
    this.activityExpiryTimer = timer
  }

  /** Each device's Live Activity catches up after a moment, so a burst sends one update. */
  private activitiesChanged(): void {
    const deviceIds = new Set<string>()
    for (const device of this.options.devices()) deviceIds.add(device.id)
    for (const key of this.followStates.keys()) {
      const sep = key.indexOf('\n')
      if (sep > 0) deviceIds.add(key.slice(0, sep))
    }
    for (const deviceId of deviceIds) {
      this.clearActivityThrottle(deviceId)
      if (this.activityTimers.has(deviceId)) continue
      const timer = setTimeout(() => {
        this.activityTimers.delete(deviceId)
        this.updateActivity(deviceId)
        this.updateFollows(deviceId)
      }, this.mergeMs)
      timer.unref?.()
      this.activityTimers.set(deviceId, timer)
    }
  }

  private pickActivityPayload(
    choices: NotificationChoices,
    allowRich: boolean,
    supportsV2 = allowRich,
    focusedSessions: readonly string[] = [],
    knowsBackground = false,
    allowRunningRows = false,
  ): LiveActivityPayload | null {
    const snap = this.hostActivity
    const now = this.now()
    const isMuted = (sessionId: string): boolean => choices.muted.includes(sessionId)
    const focused = new Set(focusedSessions)

    // P1: waiting permission / question requests (highest priority; supported by all iOS versions).
    if (choices.permission) {
      let count = 0
      for (const [sessionId, ids] of this.waiting) {
        if (!isMuted(sessionId)) count += ids.size
      }
      if (count > 0) {
        const focusedWaiting =
          focusedSessions.find((sessionId) => !isMuted(sessionId) && this.waiting.has(sessionId)) ??
          null
        const latest =
          focusedWaiting ??
          this.order.findLast((sessionId) => !isMuted(sessionId)) ??
          [...this.waiting.keys()].find((sessionId) => !isMuted(sessionId)) ??
          null
        const att = latest
          ? (this.latestOpenRequest(latest)?.attention ?? this.open.get(latest)?.attention)
          : undefined
        const meta = latest ? snap?.waitingMeta[latest] : undefined
        const body = att?.body
        const actionKind: 'execute' | 'edit' | 'review' | 'question' | undefined =
          att?.actionKind ??
          (body === undefined
            ? undefined
            : /^(?:Wants to run|Run)\b/i.test(body)
              ? 'execute'
              : /^(?:Wants to (?:edit|delete|move)|Edit)\b/i.test(body)
                ? 'edit'
                : 'review')
        return {
          kind: 'waiting',
          count,
          sessionId: latest,
          title: att?.title ?? meta?.title ?? null,
          ...(body ? { body } : {}),
          ...(meta?.agentId
            ? { agentId: meta.agentId }
            : att?.agentId
              ? { agentId: att.agentId }
              : {}),
          ...(att?.requestId ? { requestId: att.requestId } : {}),
          ...(att?.actions ? { actions: att.actions } : {}),
          ...(meta?.since ? { since: meta.since } : {}),
          ...(actionKind ? { actionKind } : {}),
          ...(att?.diffAdded !== undefined ? { diffAdded: att.diffAdded } : {}),
          ...(att?.diffRemoved !== undefined ? { diffRemoved: att.diffRemoved } : {}),
          ...(att?.quickOptions ? { quickOptions: att.quickOptions } : {}),
          ...(att?.parts ? { parts: att.parts } : {}),
        }
      }
    }

    if (!supportsV2 || !snap) return null

    // P2: recent unread error session within the 15-minute window (shown even in needs-you-only mode on v2 devices).
    if (choices.errors) {
      const recentErrors = snap.error.filter(
        (item) => !isMuted(item.sessionId) && now - item.endedAt < ERROR_ACTIVITY_MS,
      )
      const err = recentErrors.find((item) => focused.has(item.sessionId)) ?? recentErrors[0]
      if (err) {
        return {
          kind: 'error',
          sessionId: err.sessionId,
          title: err.title,
          agentId: err.agentId,
          ...(err.body ? { body: err.body } : {}),
          ...(err.exitCode !== undefined ? { exitCode: err.exitCode } : {}),
          ...(err.project ? { project: err.project } : {}),
        }
      }
    }

    if (!allowRich) return null

    // P3: running session (prefer the session the device left from, then its running child, then top-level)
    const activeRunning = snap.running.filter(
      (item) => !isMuted(item.sessionId) && !(knowsBackground && item.waitsOnBackground),
    )
    if (activeRunning.length > 0) {
      const top =
        activeRunning.find((item) => focused.has(item.sessionId)) ??
        activeRunning.find((item) => item.parentId != null && focused.has(item.parentId)) ??
        activeRunning.find((item) => !item.parentId) ??
        activeRunning[0]!
      const grouped =
        allowRunningRows && activeRunning.length > 1
          ? buildRunningRows(activeRunning, snap, focused)
          : null
      return {
        kind: 'running',
        sessionId: top.sessionId,
        title: top.title,
        agentId: top.agentId,
        turnStartedAt: top.turnStartedAt,
        runningCount: activeRunning.length,
        ...(top.body ? { body: top.body } : {}),
        ...(top.phase ? { phase: top.phase } : {}),
        ...(top.activityKind ? { activityKind: top.activityKind } : {}),
        ...(top.plan ? { plan: top.plan } : {}),
        ...(top.project ? { project: top.project } : {}),
        ...(grouped ? { rows: grouped.rows, rowCount: grouped.rowCount } : {}),
      }
    }

    const background = knowsBackground
      ? (snap.background ?? []).filter(
          (item) => !isMuted(item.sessionId) && (item.turnOpen || choices.turnEnded),
        )
      : []

    // P4: recently finished unread turn within the 2-minute window (outranks plan limits). A reply
    // that left background tasks is as new, and says that they still run.
    if (choices.turnEnded) {
      const waiting = new Set(background.filter((item) => !item.turnOpen))
      const recentEnded = [...snap.ended, ...waiting]
        .filter((item) => !isMuted(item.sessionId) && now - item.endedAt < ENDED_ACTIVITY_MS)
        .sort((a, b) => b.endedAt - a.endedAt)
      const done = recentEnded.find((item) => focused.has(item.sessionId)) ?? recentEnded[0]
      if (done) return waiting.has(done) ? backgroundPayload(done) : endedPayload(done)
    }

    // P5: plan limit only when at least one session was paused within the 30-minute window
    if (
      snap.limit &&
      (snap.limit.pausedSessions ?? 0) > 0 &&
      choices.planLimits !== false &&
      (snap.limit.resetsAt === undefined || snap.limit.resetsAt > now) &&
      (snap.limit.pausedAt === undefined || now - snap.limit.pausedAt < LIMIT_ACTIVITY_MS)
    ) {
      return {
        kind: 'limit',
        agentId: snap.limit.agentId,
        label: snap.limit.label,
        ...(snap.limit.planLabel ? { planLabel: snap.limit.planLabel } : {}),
        ...(snap.limit.resetsAt !== undefined ? { resetsAt: snap.limit.resetsAt } : {}),
        ...(snap.limit.pausedSessions ? { pausedSessions: snap.limit.pausedSessions } : {}),
        ...(snap.limit.pausedAt !== undefined ? { pausedAt: snap.limit.pausedAt } : {}),
      }
    }

    // P6: background tasks of an older reply, for as long as they run
    const left = background.find((item) => focused.has(item.sessionId)) ?? background[0]
    return left ? backgroundPayload(left) : null
  }

  /** Runs `updateActivity` again after a wait, unless something changes before. */
  private updateActivityIn(deviceId: string, waitMs: number): void {
    this.clearActivityThrottle(deviceId)
    const timer = setTimeout(() => {
      this.activityThrottleTimers.delete(deviceId)
      this.updateActivity(deviceId)
    }, waitMs)
    timer.unref?.()
    this.activityThrottleTimers.set(deviceId, timer)
  }

  private updateActivity(deviceId: string): void {
    this.clearActivityThrottle(deviceId)
    const now = this.now()
    const device = this.options.devices().find((entry) => entry.id === deviceId)
    let state = this.activities.get(deviceId)
    if (
      state?.pendingEnd &&
      state.pendingEndAt !== undefined &&
      now - state.pendingEndAt > PENDING_END_TTL_MS
    ) {
      this.activities.delete(deviceId)
      state = undefined
    }
    const target = device?.push.target
    const tokens = target?.activity
    const choices = device?.push.choices
    const enabled = Boolean(target && choices && (tokens?.start || tokens?.update))
    const held = Boolean(choices && this.held(choices))
    const inForeground = Boolean(this.options.foreground?.(deviceId))
    const allowRich = Boolean(device && supportsRichLiveActivity(device.push))
    const supportsV2 = Boolean(target?.activity?.version && target.activity.version >= 2)
    // D1: `onlyAway` blocks remote push-to-start while the user is at the desktop, but does not
    // forcibly end an already-active Live Activity with an update token started from the phone.
    const canKeepWhenHeld = Boolean(tokens?.update)
    const hasFollows = Boolean(tokens?.follows?.length)
    const focusedSessions = this.options.focusedSessions?.(deviceId) ?? []
    const rawPayload =
      enabled && choices && (!held || canKeepWhenHeld)
        ? this.pickActivityPayload(
            choices,
            allowRich,
            supportsV2,
            focusedSessions,
            Boolean(device && supportsBackgroundActivity(device.push)),
            Boolean(device && supportsRunningRowsActivity(device.push) && !hasFollows),
          )
        : null
    const payload = rawPayload

    if (inForeground) {
      // While foregrounded the app updates the Live Activity locally over the live channel.
      // Suppress remote start/update/end pushes so they never race local writes, and invalidate
      // host dedup state so backgrounding sends a fresh authoritative handover update (or end).
      if (state?.awaitingToken && !tokens?.update) {
        this.activities.set(deviceId, {
          running: Boolean(payload),
          fingerprint: '',
          awaitingToken: true,
          ...(state.startJob ? { startJob: state.startJob } : {}),
          pendingEnd: !payload,
          ...(payload ? {} : { pendingEndAt: state.pendingEndAt ?? now }),
        })
        this.options.cancel?.(deviceId, ACTIVITY_SUBJECT)
        return
      }
      if (state) {
        this.activities.delete(deviceId)
        this.options.cancel?.(deviceId, ACTIVITY_SUBJECT)
      }
      return
    }

    // Once a start was issued or the device reported an update token, treat the lifecycle as active.
    const hasLiveActivity = Boolean(state?.running || state?.awaitingToken || tokens?.update)

    const buildJob = (
      action: 'start' | 'update' | 'end',
      next: LiveActivityPayload | null,
    ): PushJob => ({
      deviceId,
      subject: ACTIVITY_SUBJECT,
      type: 'activity',
      action,
      count: next?.kind === 'waiting' ? next.count : 0,
      sessionId: next && 'sessionId' in next ? (next.sessionId ?? null) : null,
      title: next && 'title' in next ? (next.title ?? null) : null,
      ...(next ? { payload: next } : {}),
    })

    if (payload) {
      const fingerprint = JSON.stringify(payload)
      const urgentKey = activityUrgentKey(payload)
      if (!hasLiveActivity) {
        if (!tokens?.start || !canStartActivity(payload)) {
          return
        }
        const job = buildJob('start', payload)
        // Record awaitingToken before calling send() so a synchronous drop callback can clear it.
        this.activities.set(deviceId, {
          running: true,
          fingerprint,
          urgentKey,
          lastSentAt: now,
          awaitingToken: true,
          startJob: job,
          pendingEnd: false,
        })
        this.options.send(job)
        return
      }
      // A start is still awaiting the device's update token: do not burst duplicate starts.
      if (!tokens?.update) {
        this.activities.set(deviceId, {
          running: true,
          fingerprint: state?.fingerprint ?? fingerprint,
          ...(state?.urgentKey !== undefined ? { urgentKey: state.urgentKey } : {}),
          ...(state?.lastSentAt !== undefined ? { lastSentAt: state.lastSentAt } : {}),
          awaitingToken: true,
          ...(state?.startJob ? { startJob: state.startJob } : {}),
          pendingEnd: false,
        })
        return
      }
      const refreshIn = waitsOnBackground(payload)
        ? (state?.lastSentAt ?? now) + BACKGROUND_REFRESH_MS - now
        : null
      if (
        state?.running &&
        !state.pendingEnd &&
        fingerprint === state.fingerprint &&
        (state.awaitingToken || state.token === tokens.update) &&
        (refreshIn === null || refreshIn > 0)
      ) {
        if (refreshIn !== null) this.updateActivityIn(deviceId, refreshIn)
        if (state.awaitingToken) {
          this.activities.set(deviceId, {
            running: true,
            fingerprint,
            urgentKey,
            lastSentAt: state.lastSentAt ?? now,
            token: tokens.update,
          })
        }
        return
      }
      // Throttle minor in-flight `running` churn (e.g. tool `body`/`phase`/`activityKind` changes)
      // so APNs does not repeatedly bounce the Dynamic Island icon every 1-2 seconds.
      const minorRunningChurn =
        payload.kind === 'running' &&
        Boolean(state?.running) &&
        !state?.pendingEnd &&
        !state?.awaitingToken &&
        state?.token === tokens.update &&
        state?.urgentKey === urgentKey &&
        state?.lastSentAt !== undefined
      if (minorRunningChurn && this.runningUpdateMinIntervalMs > 0) {
        const elapsed = now - state!.lastSentAt!
        if (elapsed < this.runningUpdateMinIntervalMs) {
          const waitMs = this.runningUpdateMinIntervalMs - elapsed
          this.updateActivityIn(deviceId, waitMs)
          return
        }
      }
      this.options.send(buildJob('update', payload))
      this.activities.set(deviceId, {
        running: true,
        fingerprint,
        urgentKey,
        lastSentAt: now,
        token: tokens.update,
      })
      if (waitsOnBackground(payload)) this.updateActivityIn(deviceId, BACKGROUND_REFRESH_MS)
      return
    }

    if (!hasLiveActivity) return
    if (tokens?.update) {
      this.options.send(buildJob('end', null))
      this.activities.delete(deviceId)
      return
    }
    // State cleared before the device reported an update token: record pendingEnd before
    // cancelling so a synchronous unsent-start callback clears it cleanly, while an already-sent
    // start still ends as soon as the device reports its update token. Also send a best-effort
    // silent withdraw once so suspended iOS apps can dismiss orphan push-to-start islands early.
    const alreadyPendingEnd = Boolean(state?.pendingEnd)
    this.activities.set(deviceId, {
      running: false,
      fingerprint: state?.fingerprint ?? '',
      awaitingToken: true,
      ...(state?.startJob ? { startJob: state.startJob } : {}),
      pendingEnd: true,
      pendingEndAt: state?.pendingEndAt ?? now,
    })
    this.options.cancel?.(deviceId, ACTIVITY_SUBJECT)
    if (!alreadyPendingEnd && target?.apns) {
      this.options.send({
        deviceId,
        subject: ACTIVITY_SUBJECT,
        type: 'background',
        event: { kind: 'withdraw' },
      })
    }
  }

  /** Restores persisted post-completion end timers from `devices.json` on host/daemon startup. */
  private hydrateFollowEnds(): void {
    const now = this.now()
    for (const device of this.options.devices()) {
      this.hydrateDeviceFollowEnds(device, now, true)
    }
  }

  private hydrateDeviceFollowEnds(device: NotifierDevice, now: number, initial: boolean): void {
    const follows = device.push.target?.activity?.follows
    const ends = device.push.followEnds
    if (!follows?.length || !ends?.length) return
    for (const entry of ends) {
      const key = followSubjectKey(entry.subject)
      const matched = follows.find(
        (item) => item.token === entry.token && followSubjectKey(item.subject) === key,
      )
      if (!matched) continue
      const cardKey = followCardKey(device.id, entry.token)
      if (this.followStates.has(cardKey)) continue
      this.followStates.set(cardKey, {
        subject: matched.subject,
        subjectKey: key,
        seenActive: true,
        fingerprint: RESTORED_FOLLOW_FINGERPRINT,
        endAt: entry.endAt,
        endPhase: entry.phase ?? 'done',
      })
      this.scheduleFollowEnd(device.id, entry.token, entry.endAt, now, initial)
    }
  }

  private clearFollowThrottle(cardKey: string): void {
    const timer = this.followThrottleTimers.get(cardKey)
    if (!timer) return
    clearTimeout(timer)
    this.followThrottleTimers.delete(cardKey)
  }

  private clearFollowEnd(cardKey: string): void {
    const timer = this.followEndTimers.get(cardKey)
    if (!timer) return
    clearTimeout(timer)
    this.followEndTimers.delete(cardKey)
  }

  private dropFollowTrack(deviceId: string, token: string): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearFollowThrottle(cardKey)
    this.clearFollowEnd(cardKey)
    this.followStates.delete(cardKey)
    this.options.cancel?.(deviceId, followUpdateKey(token))
  }

  private updateFollowCardIn(deviceId: string, token: string, waitMs: number): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearFollowThrottle(cardKey)
    const delay = Math.min(Math.max(0, waitMs), MAX_ACTIVITY_TIMER_MS)
    const timer = setTimeout(() => {
      this.followThrottleTimers.delete(cardKey)
      const device = this.options.devices().find((entry) => entry.id === deviceId)
      const matched = device?.push.target?.activity?.follows?.find((item) => item.token === token)
      if (!device || !matched) {
        this.dropFollowTrack(deviceId, token)
        return
      }
      this.updateFollowCard(
        deviceId,
        matched.token,
        matched.subject,
        Boolean(this.options.foreground?.(deviceId)),
      )
    }, delay)
    timer.unref?.()
    this.followThrottleTimers.set(cardKey, timer)
  }

  private scheduleFollowEnd(
    deviceId: string,
    token: string,
    endAt: number,
    now: number,
    initial = false,
  ): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearFollowEnd(cardKey)
    const remaining = endAt - now
    // On startup, a past-due persisted deadline waits one merge tick so a synchronous snapshot
    // reporting resumed work can cancel it before firing `end`.
    const delay =
      remaining <= 0 ? (initial ? this.mergeMs : 0) : Math.min(remaining, MAX_ACTIVITY_TIMER_MS)
    const timer = setTimeout(() => {
      this.followEndTimers.delete(cardKey)
      const currentNow = this.now()
      const state = this.followStates.get(cardKey)
      if (!state || state.endAt !== endAt) return
      if (currentNow < endAt) {
        this.scheduleFollowEnd(deviceId, token, endAt, currentNow)
        return
      }
      this.fireFollowEnd(deviceId, token)
    }, delay)
    timer.unref?.()
    this.followEndTimers.set(cardKey, timer)
  }

  private fireFollowEnd(deviceId: string, token: string): void {
    const cardKey = followCardKey(deviceId, token)
    const state = this.followStates.get(cardKey)
    if (!state) return
    const device = this.options.devices().find((entry) => entry.id === deviceId)
    const matched = device?.push.target?.activity?.follows?.find(
      (item) => item.token === token && followSubjectKey(item.subject) === state.subjectKey,
    )
    if (!device || !matched) {
      this.dropFollowTrack(deviceId, token)
      return
    }
    const inForeground = Boolean(this.options.foreground?.(deviceId))
    // If a snapshot already arrived showing the subject resumed work right before the deadline,
    // cancel the dismissal and transition back to active instead of ending the card.
    if (this.hostActivity) {
      const evaluated = this.evaluateFollow(matched.subject, this.hostActivity, this.now(), true)
      if (
        !evaluated.gone &&
        (evaluated.payload.phase === 'working' ||
          evaluated.payload.phase === 'needsYou' ||
          evaluated.payload.phase === 'background')
      ) {
        this.updateFollowCard(deviceId, matched.token, matched.subject, inForeground)
        return
      }
    }
    if (inForeground) {
      this.clearFollowThrottle(cardKey)
      this.options.cancel?.(deviceId, followUpdateKey(token))
      state.fingerprint = ''
      return
    }
    this.sendFollowEnd(deviceId, token, matched.subject, state.endPhase ?? 'done')
  }

  private sendFollowEnd(
    deviceId: string,
    token: string,
    subject: FollowSubject,
    endPhase: 'done' | 'failed' | 'resting',
  ): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearFollowThrottle(cardKey)
    this.clearFollowEnd(cardKey)
    this.followStates.delete(cardKey)
    this.options.clearFollowEnd?.(deviceId, token)
    this.options.send({
      deviceId,
      subject: followTagSubject(subject),
      type: 'follow',
      action: 'end',
      token,
      follow: subject,
      endPhase,
    })
  }

  private updateFollows(deviceId: string): void {
    const device = this.options.devices().find((entry) => entry.id === deviceId)
    const follows = device?.push.target?.activity?.follows ?? []
    const activeByToken = new Map<string, string>()
    for (const item of follows) activeByToken.set(item.token, followSubjectKey(item.subject))

    const prefix = `${deviceId}\n`
    for (const [cardKey, state] of [...this.followStates]) {
      if (!cardKey.startsWith(prefix)) continue
      const token = cardKey.slice(prefix.length)
      if (activeByToken.get(token) !== state.subjectKey) {
        this.dropFollowTrack(deviceId, token)
      }
    }

    if (!device || follows.length === 0) return
    this.hydrateDeviceFollowEnds(device, this.now(), false)
    const inForeground = Boolean(this.options.foreground?.(deviceId))
    for (const item of follows) {
      this.updateFollowCard(deviceId, item.token, item.subject, inForeground)
    }
  }

  private updateFollowCard(
    deviceId: string,
    token: string,
    subject: FollowSubject,
    inForeground: boolean,
  ): void {
    const cardKey = followCardKey(deviceId, token)
    const subjectKey = followSubjectKey(subject)
    const now = this.now()
    const state = this.followStates.get(cardKey)
    const snap = this.hostActivity

    // Before the first snapshot arrives, only honor persisted end deadlines.
    if (!snap) {
      if (state?.endAt !== undefined) {
        if (now >= state.endAt) {
          this.fireFollowEnd(deviceId, token)
        } else {
          this.scheduleFollowEnd(deviceId, token, state.endAt, now)
        }
      }
      return
    }

    const evaluated = this.evaluateFollow(subject, snap, now, Boolean(state?.seenActive))
    if (evaluated.gone) {
      this.clearFollowThrottle(cardKey)
      this.clearFollowEnd(cardKey)
      if (inForeground) {
        this.options.cancel?.(deviceId, followUpdateKey(token))
        this.followStates.set(cardKey, {
          subject,
          subjectKey,
          seenActive: state?.seenActive ?? false,
          fingerprint: '',
          ...(state?.endPhase ? { endPhase: state.endPhase } : {}),
        })
        return
      }
      this.sendFollowEnd(deviceId, token, subject, state?.endPhase ?? 'resting')
      return
    }

    const raw = evaluated.payload
    const isActive =
      raw.phase === 'working' || raw.phase === 'needsYou' || raw.phase === 'background'

    if (isActive) {
      if (state?.endAt !== undefined) {
        this.clearFollowEnd(cardKey)
        this.options.clearFollowEnd?.(deviceId, token)
      }
      if (inForeground) {
        this.clearFollowThrottle(cardKey)
        this.options.cancel?.(deviceId, followUpdateKey(token))
        this.followStates.set(cardKey, {
          subject,
          subjectKey,
          seenActive: true,
          fingerprint: '',
        })
        return
      }
      const fingerprint = JSON.stringify(raw)
      const urgentKey = followUrgentKey(raw)
      const refreshIn =
        raw.phase === 'background' ? (state?.lastSentAt ?? now) + BACKGROUND_REFRESH_MS - now : null
      if (state && state.fingerprint === fingerprint && (refreshIn === null || refreshIn > 0)) {
        if (refreshIn !== null) this.updateFollowCardIn(deviceId, token, refreshIn)
        return
      }
      const minorWorkingChurn =
        raw.phase === 'working' &&
        Boolean(state?.fingerprint) &&
        state?.fingerprint !== RESTORED_FOLLOW_FINGERPRINT &&
        state?.endAt === undefined &&
        state?.urgentKey === urgentKey &&
        state?.lastSentAt !== undefined
      if (minorWorkingChurn && this.runningUpdateMinIntervalMs > 0) {
        const elapsed = now - state!.lastSentAt!
        if (elapsed < this.runningUpdateMinIntervalMs) {
          this.updateFollowCardIn(deviceId, token, this.runningUpdateMinIntervalMs - elapsed)
          return
        }
      }
      this.clearFollowThrottle(cardKey)
      this.options.send({
        deviceId,
        subject: followTagSubject(subject),
        type: 'follow',
        action: 'update',
        token,
        follow: subject,
        payload: raw,
      })
      this.followStates.set(cardKey, {
        subject,
        subjectKey,
        seenActive: true,
        fingerprint,
        urgentKey,
        lastSentAt: now,
      })
      if (raw.phase === 'background') {
        this.updateFollowCardIn(deviceId, token, BACKGROUND_REFRESH_MS)
      }
      return
    }

    // Terminal transition: `failed`, or `resting` after previously observing active work (`done`),
    // or continuing an already-started post-completion grace window (including after restart).
    const enteringTerminal =
      raw.phase === 'failed' || state?.seenActive === true || state?.endAt !== undefined
    if (enteringTerminal) {
      const finalPhase: 'done' | 'failed' =
        raw.phase === 'failed' ? 'failed' : (state?.endPhase ?? 'done')
      let endAt = state?.endAt
      if (endAt === undefined) {
        endAt = now + FOLLOW_DONE_END_MS
        this.options.setFollowEnd?.(deviceId, { token, subject, endAt, phase: finalPhase })
      } else if (finalPhase === 'failed' && state?.endPhase !== 'failed') {
        this.options.setFollowEnd?.(deviceId, { token, subject, endAt, phase: finalPhase })
      }

      if (now >= endAt) {
        if (inForeground) {
          this.clearFollowThrottle(cardKey)
          this.options.cancel?.(deviceId, followUpdateKey(token))
          this.followStates.set(cardKey, {
            subject,
            subjectKey,
            seenActive: true,
            fingerprint: '',
            endAt,
            endPhase: finalPhase,
            ...(state?.terminalPayload ? { terminalPayload: state.terminalPayload } : {}),
          })
          return
        }
        this.sendFollowEnd(deviceId, token, subject, finalPhase)
        return
      }

      const terminal: FollowActivityPayload =
        state?.endAt !== undefined && raw.phase === 'resting' && state.terminalPayload
          ? { ...state.terminalPayload, phase: finalPhase }
          : { ...raw, phase: finalPhase }
      this.scheduleFollowEnd(deviceId, token, endAt, now)

      if (inForeground) {
        this.clearFollowThrottle(cardKey)
        this.options.cancel?.(deviceId, followUpdateKey(token))
        this.followStates.set(cardKey, {
          subject,
          subjectKey,
          seenActive: true,
          fingerprint: '',
          endAt,
          endPhase: finalPhase,
          terminalPayload: terminal,
        })
        return
      }

      const fingerprint = JSON.stringify(terminal)
      if (state?.fingerprint === RESTORED_FOLLOW_FINGERPRINT && finalPhase === state.endPhase) {
        this.followStates.set(cardKey, {
          ...state,
          endAt,
          endPhase: finalPhase,
          terminalPayload: terminal,
        })
        return
      }
      if (state?.fingerprint === fingerprint) return

      this.clearFollowThrottle(cardKey)
      this.options.send({
        deviceId,
        subject: followTagSubject(subject),
        type: 'follow',
        action: 'update',
        token,
        follow: subject,
        payload: terminal,
      })
      this.followStates.set(cardKey, {
        subject,
        subjectKey,
        seenActive: true,
        fingerprint,
        urgentKey: followUrgentKey(terminal),
        lastSentAt: now,
        endAt,
        endPhase: finalPhase,
        terminalPayload: terminal,
      })
      return
    }

    // Followed while already idle and never started working: stay resting, never treat as done.
    this.followStates.set(cardKey, {
      subject,
      subjectKey,
      seenActive: false,
      fingerprint: state?.fingerprint ?? '',
    })
  }

  /** Whether a session belongs to `subject`, matching iOS `Follow.Subject.covers`. */
  private coversSession(
    subject: FollowSubject,
    sessionId: string,
    snap: HostActivitySnapshot,
    parentId?: string | null,
  ): boolean {
    const meta = sessionMeta(snap, sessionId)
    const resolvedParent = parentId ?? meta.parentId ?? null
    switch (subject.kind) {
      case 'bot':
        return (
          meta.botId === subject.botId ||
          snap.follow?.bots?.[subject.botId]?.mainSessionId === sessionId
        )
      case 'project':
        return !meta.scratch && !meta.botMain && meta.projectPath === subject.path
      case 'session':
        return sessionId === subject.sessionId || resolvedParent === subject.sessionId
      case 'task': {
        if (sessionId === subject.taskId || meta.taskId === subject.taskId) return true
        return Boolean(snap.follow?.tasks?.[subject.taskId]?.sessionIds?.includes(sessionId))
      }
    }
  }

  private subjectGone(subject: FollowSubject, snap: HostActivitySnapshot): boolean {
    const follow = snap.follow
    if (!follow) return false
    switch (subject.kind) {
      case 'session': {
        if (follow.sessions === undefined) return false
        if (follow.sessions.includes(subject.sessionId)) return false
        return !(
          snap.running.some((item) => item.sessionId === subject.sessionId) ||
          snap.error.some((item) => item.sessionId === subject.sessionId) ||
          snap.ended.some((item) => item.sessionId === subject.sessionId) ||
          (snap.background ?? []).some((item) => item.sessionId === subject.sessionId) ||
          Object.hasOwn(snap.waitingMeta, subject.sessionId) ||
          this.waiting.has(subject.sessionId)
        )
      }
      case 'bot':
        return follow.bots !== undefined && !Object.hasOwn(follow.bots, subject.botId)
      case 'project':
        return follow.projects !== undefined && !Object.hasOwn(follow.projects, subject.path)
      case 'task':
        return follow.tasks !== undefined && !Object.hasOwn(follow.tasks, subject.taskId)
    }
  }

  private evaluateFollow(
    subject: FollowSubject,
    snap: HostActivitySnapshot,
    now: number,
    seenActive: boolean,
  ): { gone: true } | { gone: false; payload: FollowActivityPayload } {
    if (this.subjectGone(subject, snap)) return { gone: true }

    const waitingSessions: { sessionId: string; count: number; body?: string; title?: string }[] =
      []
    let waitingCount = 0
    for (const [sessionId, ids] of this.waiting) {
      if (ids.size === 0 || !this.coversSession(subject, sessionId, snap)) continue
      const att =
        this.latestOpenRequest(sessionId)?.attention ?? this.open.get(sessionId)?.attention
      const meta = snap.waitingMeta[sessionId]
      waitingCount += ids.size
      waitingSessions.push({
        sessionId,
        count: ids.size,
        ...(att?.body ? { body: att.body } : {}),
        ...(att?.title ? { title: att.title } : meta?.title ? { title: meta.title } : {}),
      })
    }
    const waitingSet = new Set(waitingSessions.map((item) => item.sessionId))

    const running = snap.running.filter(
      (item) =>
        !item.waitsOnBackground && this.coversSession(subject, item.sessionId, snap, item.parentId),
    )
    const background = (snap.background ?? []).filter((item) =>
      this.coversSession(subject, item.sessionId, snap),
    )
    const errors = snap.error.filter(
      (item) =>
        now - item.endedAt < ERROR_ACTIVITY_MS && this.coversSession(subject, item.sessionId, snap),
    )
    const ended = snap.ended.filter((item) => this.coversSession(subject, item.sessionId, snap))

    // Also inspect `bySession` for recently ended or failed covered sessions that were already read
    // on desktop (so a followed card still gets its failure/summary even while the user is present).
    const coveredMeta: { sessionId: string; meta: HostActivitySessionMeta }[] = []
    if (snap.follow?.bySession) {
      for (const [sid, meta] of Object.entries(snap.follow.bySession)) {
        if (this.coversSession(subject, sid, snap, meta.parentId)) {
          coveredMeta.push({ sessionId: sid, meta })
        }
      }
    }
    const readFailed = seenActive
      ? coveredMeta
          .filter(
            ({ meta }) =>
              meta.failed === true &&
              (meta.endedAt === undefined || now - meta.endedAt < ERROR_ACTIVITY_MS),
          )
          .sort((a, b) => (b.meta.endedAt ?? 0) - (a.meta.endedAt ?? 0))
      : []

    const buildLine = (
      sessionId: string,
      waits: boolean,
      includeProjectDetail: boolean,
    ): FollowLine => {
      const run = running.find((item) => item.sessionId === sessionId)
      const wMeta = snap.waitingMeta[sessionId]
      const att =
        this.latestOpenRequest(sessionId)?.attention ?? this.open.get(sessionId)?.attention
      const meta = sessionMeta(snap, sessionId)
      const title = run?.title ?? att?.title ?? wMeta?.title ?? 'Session'
      const detail = includeProjectDetail ? (run?.project ?? wMeta?.project) : undefined
      const agentId = run?.agentId ?? wMeta?.agentId ?? att?.agentId
      return {
        id: sessionId,
        title,
        ...(detail ? { detail } : {}),
        ...(agentId ? { agentId } : {}),
        ...(meta.botId ? { botId: meta.botId } : {}),
        ...(meta.steps ? { steps: meta.steps } : {}),
        ...(run?.plan ? { done: run.plan.done, total: run.plan.total } : {}),
        waits,
      }
    }

    switch (subject.kind) {
      case 'task': {
        const task = snap.follow?.tasks?.[subject.taskId]
        const taskNeedsYou = waitingCount > 0 || task?.needsYou === true
        const taskRunning = running.filter((item) => !waitingSet.has(item.sessionId))
        const firstRun = running[0]
        const firstErr = errors[0]
        const firstEnded = ended[0]
        const steps =
          task?.steps ?? (firstRun ? sessionMeta(snap, firstRun.sessionId).steps : undefined)
        const done = firstRun?.plan?.done ?? task?.done
        const total = firstRun?.plan?.total ?? task?.total
        const progress = {
          ...(steps ? { steps } : {}),
          ...(done !== undefined && total !== undefined ? { done, total } : {}),
        }
        if (taskNeedsYou) {
          const line =
            waitingSessions[0]?.body ?? firstRun?.body ?? task?.line ?? waitingSessions[0]?.title
          return {
            gone: false,
            payload: {
              phase: 'needsYou',
              count: Math.max(1, waitingCount),
              ...(line ? { line } : {}),
              ...progress,
            },
          }
        }
        if (taskRunning.length === 0 && (firstErr || task?.error === true)) {
          const line = firstErr?.body ?? task?.line ?? firstErr?.title
          return {
            gone: false,
            payload: {
              phase: 'failed',
              count: 0,
              ...(line ? { line } : {}),
              ...progress,
            },
          }
        }
        if (taskRunning.length > 0 || (task?.status === 'running' && !task.error)) {
          const line = firstRun?.body ?? firstRun?.plan?.current ?? task?.line
          const since = firstRun?.turnStartedAt ?? task?.since
          return {
            gone: false,
            payload: {
              phase: 'working',
              count: Math.max(1, taskRunning.length),
              ...(line ? { line } : {}),
              ...(since !== undefined ? { since } : {}),
              ...progress,
            },
          }
        }
        const line = firstEnded?.body ?? task?.line
        return {
          gone: false,
          payload: {
            phase: 'resting',
            count: 0,
            ...(line ? { line } : {}),
            ...progress,
          },
        }
      }

      case 'session': {
        const parentWait = waitingSessions.find((item) => item.sessionId === subject.sessionId)
        const activeWait = parentWait ?? waitingSessions[0]
        const parentRun = running.find((item) => item.sessionId === subject.sessionId)
        const activeRun = parentRun ?? running[0]
        const parentMeta = sessionMeta(snap, subject.sessionId)
        const progress = activeRun?.plan
          ? { done: activeRun.plan.done, total: activeRun.plan.total }
          : {}
        const outcome = {
          ...(ended[0]?.changedFiles
            ? { files: ended[0].changedFiles }
            : parentMeta.files
              ? { files: parentMeta.files }
              : {}),
          ...(parentMeta.pullRequest ? { pullRequest: parentMeta.pullRequest } : {}),
        }
        if (activeWait) {
          const line = activeWait.body ?? activeWait.title
          return {
            gone: false,
            payload: {
              phase: 'needsYou',
              count: Math.max(1, waitingCount),
              ...(line ? { line } : {}),
              ...progress,
            },
          }
        }
        if (activeRun) {
          const line = activeRun.plan?.current ?? activeRun.body
          return {
            gone: false,
            payload: {
              phase: 'working',
              count: running.length,
              ...(line ? { line } : {}),
              since: activeRun.turnStartedAt,
              ...progress,
              ...(parentMeta.pullRequest ? { pullRequest: parentMeta.pullRequest } : {}),
            },
          }
        }
        if (errors.length > 0 || readFailed.length > 0) {
          const err = errors.find((item) => item.sessionId === subject.sessionId) ?? errors[0]
          const line = err?.body ?? err?.title ?? readFailed[0]?.meta.lastLine
          return {
            gone: false,
            payload: {
              phase: 'failed',
              count: 0,
              ...(line ? { line } : {}),
            },
          }
        }
        if (background.length > 0) {
          const tasks = background.reduce((sum, item) => sum + (item.backgroundTasks ?? 0), 0)
          const line = background[0]?.body ?? background[0]?.title
          return {
            gone: false,
            payload: {
              phase: 'background',
              count: tasks,
              ...(line ? { line } : {}),
            },
          }
        }
        const line = ended[0]?.body ?? parentMeta.lastLine
        return {
          gone: false,
          payload: {
            phase: 'resting',
            count: 0,
            ...(line ? { line } : {}),
            ...outcome,
          },
        }
      }

      case 'bot': {
        const runningNotWaiting = running.filter((item) => !waitingSet.has(item.sessionId))
        if (waitingCount > 0) {
          const lines: FollowLine[] = [
            ...waitingSessions.map((item) => buildLine(item.sessionId, true, true)),
            ...runningNotWaiting.map((item) => buildLine(item.sessionId, false, true)),
          ].slice(0, MAX_FOLLOW_LINES)
          const line = waitingSessions[0]?.body ?? waitingSessions[0]?.title
          return {
            gone: false,
            payload: {
              phase: 'needsYou',
              count: Math.max(1, waitingCount),
              ...(line ? { line } : {}),
              ...(lines.length > 0 ? { lines } : {}),
            },
          }
        }
        if (running.length > 0) {
          const workRunning = running.filter((item) => !sessionMeta(snap, item.sessionId).botMain)
          const newest = workRunning[0] ?? running[0]!
          const since = running.reduce(
            (min, item) => Math.min(min, item.turnStartedAt),
            running[0]!.turnStartedAt,
          )
          const line =
            workRunning.length > 0
              ? newest.title
              : (newest.plan?.current ?? newest.body ?? newest.title)
          // Match iOS `Following.swift`: a single working job is already described by `line`.
          const lines =
            running.length >= 2
              ? running
                  .slice(0, MAX_FOLLOW_LINES)
                  .map((item) => buildLine(item.sessionId, false, true))
              : []
          return {
            gone: false,
            payload: {
              phase: 'working',
              count: running.length,
              ...(line ? { line } : {}),
              since,
              ...(lines.length > 0 ? { lines } : {}),
            },
          }
        }
        if (errors.length > 0 || readFailed.length > 0) {
          const line = errors[0]?.body ?? errors[0]?.title ?? readFailed[0]?.meta.lastLine
          return {
            gone: false,
            payload: {
              phase: 'failed',
              count: 0,
              ...(line ? { line } : {}),
            },
          }
        }
        if (background.length > 0) {
          const tasks = background.reduce((sum, item) => sum + (item.backgroundTasks ?? 0), 0)
          const line = background[0]?.body ?? background[0]?.title
          return {
            gone: false,
            payload: {
              phase: 'background',
              count: tasks,
              ...(line ? { line } : {}),
            },
          }
        }
        const latestMeta = [...coveredMeta]
          .filter((item) => item.meta.lastLine || item.meta.files)
          .sort((a, b) => (b.meta.endedAt ?? 0) - (a.meta.endedAt ?? 0))[0]
        const line = ended[0]?.body ?? latestMeta?.meta.lastLine
        const files = ended[0]?.changedFiles ?? latestMeta?.meta.files
        return {
          gone: false,
          payload: {
            phase: 'resting',
            count: 0,
            ...(line ? { line } : {}),
            ...(files ? { files } : {}),
          },
        }
      }

      case 'project': {
        // Project workflow tasks waiting on user review/input also count as needsYou.
        const projectTasks = Object.entries(snap.follow?.tasks ?? {}).filter(
          ([, task]) => task.projectPath === subject.path,
        )
        const waitingTaskRows: FollowLine[] = []
        const waitingTaskSessions = new Set<string>()
        let extraTaskNeeds = 0
        for (const [taskId, task] of projectTasks) {
          if (!task.needsYou) continue
          const alreadyWaiting = (task.sessionIds ?? []).some((sid) => waitingSet.has(sid))
          if (alreadyWaiting) continue
          extraTaskNeeds++
          waitingTaskSessions.add(taskId)
          for (const sid of task.sessionIds ?? []) waitingTaskSessions.add(sid)
          waitingTaskRows.push({
            id: taskId,
            title: task.title || 'Workflow',
            ...(task.steps ? { steps: task.steps } : {}),
            ...(task.done !== undefined && task.total !== undefined
              ? { done: task.done, total: task.total }
              : {}),
            waits: true,
          })
        }
        const totalNeeds = waitingCount + extraTaskNeeds
        const runningNotWaiting = running
          .filter(
            (item) => !waitingSet.has(item.sessionId) && !waitingTaskSessions.has(item.sessionId),
          )
          .sort((a, b) => {
            const aTop = a.parentId ? 1 : 0
            const bTop = b.parentId ? 1 : 0
            if (aTop !== bTop) return aTop - bTop
            return b.turnStartedAt - a.turnStartedAt
          })
        const filesTotal =
          ended.reduce((sum, item) => sum + (item.changedFiles ?? 0), 0) ||
          coveredMeta.reduce((sum, item) => sum + (item.meta.files ?? 0), 0)
        const pullRequest = [...coveredMeta]
          .filter((item) => item.meta.pullRequest !== undefined)
          .sort((a, b) => (b.meta.endedAt ?? 0) - (a.meta.endedAt ?? 0))[0]?.meta.pullRequest
        const extras = {
          ...(filesTotal > 0 ? { files: filesTotal } : {}),
          ...(pullRequest !== undefined ? { pullRequest } : {}),
        }

        if (totalNeeds > 0) {
          const lines: FollowLine[] = [
            ...waitingSessions.map((item) => buildLine(item.sessionId, true, false)),
            ...waitingTaskRows,
            ...runningNotWaiting.map((item) => buildLine(item.sessionId, false, false)),
          ].slice(0, MAX_FOLLOW_LINES)
          const line =
            waitingSessions[0]?.body ??
            waitingSessions[0]?.title ??
            projectTasks.find(([, task]) => task.needsYou)?.[1].line
          return {
            gone: false,
            payload: {
              phase: 'needsYou',
              count: Math.max(1, totalNeeds),
              ...(line ? { line } : {}),
              ...(lines.length > 0 ? { lines } : {}),
              ...extras,
            },
          }
        }
        if (running.length > 0) {
          const since = running.reduce(
            (min, item) => Math.min(min, item.turnStartedAt),
            running[0]!.turnStartedAt,
          )
          const lines = runningNotWaiting
            .slice(0, MAX_FOLLOW_LINES)
            .map((item) => buildLine(item.sessionId, false, false))
          const line = runningNotWaiting[0]?.title ?? running[0]!.title
          return {
            gone: false,
            payload: {
              phase: 'working',
              count: running.length,
              ...(line ? { line } : {}),
              since,
              ...(lines.length > 0 ? { lines } : {}),
              ...extras,
            },
          }
        }
        if (errors.length > 0 || readFailed.length > 0) {
          const line = errors[0]?.body ?? errors[0]?.title ?? readFailed[0]?.meta.lastLine
          return {
            gone: false,
            payload: {
              phase: 'failed',
              count: 0,
              ...(line ? { line } : {}),
              ...extras,
            },
          }
        }
        if (background.length > 0) {
          const tasks = background.reduce((sum, item) => sum + (item.backgroundTasks ?? 0), 0)
          const line = background[0]?.body ?? background[0]?.title
          return {
            gone: false,
            payload: {
              phase: 'background',
              count: tasks,
              ...(line ? { line } : {}),
              ...extras,
            },
          }
        }
        const latestMeta = [...coveredMeta]
          .filter((item) => item.meta.lastLine)
          .sort((a, b) => (b.meta.endedAt ?? 0) - (a.meta.endedAt ?? 0))[0]
        const line = ended[0]?.title ?? ended[0]?.body ?? latestMeta?.meta.lastLine
        return {
          gone: false,
          payload: {
            phase: 'resting',
            count: 0,
            ...(line ? { line } : {}),
            ...extras,
          },
        }
      }
    }
  }
}
