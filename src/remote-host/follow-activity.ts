// Per-device followed Live Activity state machine and v4 grouped automatic running-row builder.
// Kept separate from `notifier.ts` so followed cards manage their own per-token throttle, 20-minute
// background refresh, and persisted 10-minute post-completion dismissal timers without coupling to
// notification choices (`onlyAway`, `muted`, `liveActivityProgress`).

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
  type DevicePush,
  type FollowLine,
  type FollowPhase,
  type FollowStepState,
  type FollowSubject,
  type LiveActivityRunningRow,
  type PushFollowTarget,
  type StoredFollowEnd,
} from '@shared/remote/push'

/** How long a finished (`done` / `failed`) followed card stays up before APNs `end` dismisses it. */
export const FOLLOW_DONE_END_MS = 10 * 60_000
/** How often an unchanged background follow is sent again, inside the 30-minute stale window. */
const BACKGROUND_REFRESH_MS = 20 * 60_000
/** Failure visibility window matching `notifier.ts` (`ERROR_ACTIVITY_MS`). */
const ERROR_ACTIVITY_MS = 15 * 60_000
/** Node.js setTimeout caps delays at 2^31 - 1 ms (~24.8 days); chain longer waits. */
const MAX_ACTIVITY_TIMER_MS = 2_147_483_647
/** Sentinel fingerprint for a followed card restored in its post-completion window after restart. */
const RESTORED_FOLLOW_FINGERPRINT = '__restored__'

/** Tag subject for a followed Live Activity card (hashed before leaving the host). */
export const followTagSubject = (subject: FollowSubject): string =>
  `follow:${followSubjectKey(subject)}`

/** Sender cancellation key for transient followed-card updates (scoped to one token). */
export const followUpdateKey = (token: string): string => `follow:${token}`

/** Sender cancellation key for followed-card `end` pushes (scoped to one token). */
export const followEndKey = (token: string): string => `follow-end:${token}`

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

export interface FollowPushJob {
  deviceId: string
  subject: string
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

export interface FollowTrackerOptions {
  devices(): { id: string; push: DevicePush }[]
  foreground?(deviceId: string): boolean
  send(job: FollowPushJob): unknown
  cancel?(deviceId: string, key: string): void
  setFollowActive?(deviceId: string, entry: PushFollowTarget): void
  setFollowEnd?(deviceId: string, entry: StoredFollowEnd): void
  clearFollowEnd?(deviceId: string, token: string): void
  /** Pending waiting request IDs keyed by sessionId. */
  waiting(): ReadonlyMap<string, ReadonlySet<string>>
  /** Latest waiting attention text for `sessionId`, if known. */
  waitingAttention(
    sessionId: string,
  ): { title?: string; body?: string; agentId?: string } | undefined
  mergeMs: number
  runningUpdateMinIntervalMs: number
  now(): number
}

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
  /** Timestamp (ms) of the outcome that put this card into its terminal grace window. */
  terminalAt?: number
  /** Cached terminal payload kept across the 10-minute grace window after `snap.ended` expires. */
  terminalPayload?: FollowActivityPayload
}

interface OutcomeCandidate {
  at: number
  line?: string
  /** Breaks exact timestamp ties (for example, parent session over child or unread over read). */
  priority?: number
}

function pickLatestOutcome(candidates: readonly OutcomeCandidate[]): OutcomeCandidate | undefined {
  let best: OutcomeCandidate | undefined
  for (const item of candidates) {
    if (
      !best ||
      item.at > best.at ||
      (item.at === best.at && (item.priority ?? 0) > (best.priority ?? 0))
    ) {
      best = item
    }
  }
  return best
}

/**
 * Resolves terminal failure vs success uniformly across session, Bot, project, and task cards:
 * a recent failure wins unless a covered success finished strictly after it.
 */
function resolveTerminalOutcome(
  failures: readonly OutcomeCandidate[],
  successes: readonly OutcomeCandidate[],
):
  | { phase: 'failed'; at: number; line?: string }
  | { phase: 'resting'; at?: number; line?: string } {
  const latestFailure = pickLatestOutcome(failures)
  const latestSuccess = pickLatestOutcome(successes)
  if (latestFailure && (!latestSuccess || latestSuccess.at <= latestFailure.at)) {
    return {
      phase: 'failed',
      at: latestFailure.at,
      ...(latestFailure.line ? { line: latestFailure.line } : {}),
    }
  }
  return {
    phase: 'resting',
    ...(latestSuccess ? { at: latestSuccess.at } : {}),
    ...(latestSuccess?.line ? { line: latestSuccess.line } : {}),
  }
}

const followCardKey = (deviceId: string, token: string): string => `${deviceId}\n${token}`

function sessionMeta(snap: HostActivitySnapshot, sessionId: string): HostActivitySessionMeta {
  return snap.follow?.bySession[sessionId] ?? {}
}

/** Combines capped general `running` entries with follow overflow entries without duplicating ids. */
function allRunningOf(snap: HostActivitySnapshot): readonly HostActivityRunning[] {
  const extra = snap.follow?.running
  if (!extra?.length) return snap.running
  const seen = new Set(snap.running.map((item) => item.sessionId))
  const merged = [...snap.running]
  for (const item of extra) {
    if (!seen.has(item.sessionId)) {
      seen.add(item.sessionId)
      merged.push(item)
    }
  }
  return merged
}

/** Combines general `background` entries with follow-retained read/overflow entries newest first. */
function allBackgroundOf(snap: HostActivitySnapshot): readonly HostActivityBackground[] {
  const base = snap.background ?? []
  const extra = snap.follow?.background
  if (!extra?.length) return base
  const seen = new Set(base.map((item) => item.sessionId))
  const merged = [...base]
  for (const item of extra) {
    if (!seen.has(item.sessionId)) {
      seen.add(item.sessionId)
      merged.push(item)
    }
  }
  merged.sort((a, b) => b.endedAt - a.endedAt)
  return merged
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

/**
 * Groups active running sessions by Bot and project (plus ungrouped scratch sessions) for v4
 * multi-session automatic `running` pushes when the device follows nothing on this host.
 */
export function buildRunningRows(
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

export class FollowTracker {
  private readonly states = new Map<string, FollowStateTrack>()
  private readonly throttleTimers = new Map<string, NodeJS.Timeout>()
  private readonly endTimers = new Map<string, NodeJS.Timeout>()
  private hostActivity: HostActivitySnapshot | null = null

  constructor(private readonly options: FollowTrackerOptions) {
    this.hydratePersisted()
  }

  setActivity(activity: HostActivitySnapshot): void {
    this.hostActivity = activity
  }

  trackedDeviceIds(): string[] {
    const ids = new Set<string>()
    for (const key of this.states.keys()) {
      const sep = key.indexOf('\n')
      if (sep > 0) ids.add(key.slice(0, sep))
    }
    return [...ids]
  }

  isJobValid(job: FollowPushJob): boolean {
    const device = this.options.devices().find((entry) => entry.id === job.deviceId)
    if (!device || !device.push.target) return false
    if (job.action === 'end') return true
    if (this.options.foreground?.(job.deviceId)) return false
    const follows = device.push.target.activity?.follows
    if (!follows?.length) return false
    const key = followSubjectKey(job.follow)
    return follows.some(
      (item) => item.token === job.token && followSubjectKey(item.subject) === key,
    )
  }

  updateDevice(deviceId: string): void {
    const device = this.options.devices().find((entry) => entry.id === deviceId)
    const follows = device?.push.target?.activity?.follows ?? []
    const activeByToken = new Map<string, string>()
    for (const item of follows) activeByToken.set(item.token, followSubjectKey(item.subject))

    const prefix = `${deviceId}\n`
    for (const [cardKey, state] of [...this.states]) {
      if (!cardKey.startsWith(prefix)) continue
      const token = cardKey.slice(prefix.length)
      if (activeByToken.get(token) !== state.subjectKey) {
        this.dropTrack(deviceId, token)
      }
    }

    if (!device || follows.length === 0) return
    this.hydrateDevicePersisted(device, this.options.now(), false)
    const inForeground = Boolean(this.options.foreground?.(deviceId))
    for (const item of follows) {
      this.updateCard(deviceId, item.token, item.subject, inForeground)
    }
  }

  forget(deviceId: string): void {
    const prefix = `${deviceId}\n`
    for (const key of [...this.states.keys()]) {
      if (key.startsWith(prefix)) this.states.delete(key)
    }
    for (const [key, timer] of [...this.throttleTimers]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.throttleTimers.delete(key)
      }
    }
    for (const [key, timer] of [...this.endTimers]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer)
        this.endTimers.delete(key)
      }
    }
  }

  stop(): void {
    for (const timer of this.throttleTimers.values()) clearTimeout(timer)
    this.throttleTimers.clear()
    for (const timer of this.endTimers.values()) clearTimeout(timer)
    this.endTimers.clear()
  }

  /** Restores persisted active/post-completion follow states from `devices.json` on startup. */
  private hydratePersisted(): void {
    const now = this.options.now()
    for (const device of this.options.devices()) {
      this.hydrateDevicePersisted(device, now, true)
    }
  }

  private hydrateDevicePersisted(
    device: { id: string; push: DevicePush },
    now: number,
    initial: boolean,
  ): void {
    const follows = device.push.target?.activity?.follows
    if (!follows?.length) return
    for (const entry of device.push.followEnds ?? []) {
      const key = followSubjectKey(entry.subject)
      const matched = follows.find(
        (item) => item.token === entry.token && followSubjectKey(item.subject) === key,
      )
      if (!matched) continue
      const cardKey = followCardKey(device.id, entry.token)
      if (this.states.has(cardKey)) continue
      this.states.set(cardKey, {
        subject: matched.subject,
        subjectKey: key,
        seenActive: true,
        fingerprint: RESTORED_FOLLOW_FINGERPRINT,
        endAt: entry.endAt,
        endPhase: entry.phase ?? 'done',
        terminalAt: Math.max(0, entry.endAt - FOLLOW_DONE_END_MS),
      })
      this.scheduleEnd(device.id, entry.token, entry.endAt, now, initial)
    }
    for (const entry of device.push.followActive ?? []) {
      const key = followSubjectKey(entry.subject)
      const matched = follows.find(
        (item) => item.token === entry.token && followSubjectKey(item.subject) === key,
      )
      if (!matched) continue
      const cardKey = followCardKey(device.id, entry.token)
      if (this.states.has(cardKey)) continue
      // Empty fingerprint so the first post-restart snapshot always sends the real state (either
      // refreshing active work or transitioning stopped work to `done`/`failed` + 10m dismissal).
      this.states.set(cardKey, {
        subject: matched.subject,
        subjectKey: key,
        seenActive: true,
        fingerprint: '',
      })
    }
  }

  private clearThrottle(cardKey: string): void {
    const timer = this.throttleTimers.get(cardKey)
    if (!timer) return
    clearTimeout(timer)
    this.throttleTimers.delete(cardKey)
  }

  private clearEnd(cardKey: string): void {
    const timer = this.endTimers.get(cardKey)
    if (!timer) return
    clearTimeout(timer)
    this.endTimers.delete(cardKey)
  }

  /** Clears tracked state once a previously deferred `end` push is queued or discarded. */
  endSettled(deviceId: string, token: string): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearThrottle(cardKey)
    this.clearEnd(cardKey)
    this.states.delete(cardKey)
  }

  private dropTrack(deviceId: string, token: string): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearThrottle(cardKey)
    this.clearEnd(cardKey)
    this.states.delete(cardKey)
    this.options.cancel?.(deviceId, followUpdateKey(token))
    this.options.cancel?.(deviceId, followEndKey(token))
  }

  private updateCardIn(deviceId: string, token: string, waitMs: number): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearThrottle(cardKey)
    const delay = Math.min(Math.max(0, waitMs), MAX_ACTIVITY_TIMER_MS)
    const timer = setTimeout(() => {
      this.throttleTimers.delete(cardKey)
      const device = this.options.devices().find((entry) => entry.id === deviceId)
      const matched = device?.push.target?.activity?.follows?.find((item) => item.token === token)
      if (!device || !matched) {
        this.dropTrack(deviceId, token)
        return
      }
      this.updateCard(
        deviceId,
        matched.token,
        matched.subject,
        Boolean(this.options.foreground?.(deviceId)),
      )
    }, delay)
    timer.unref?.()
    this.throttleTimers.set(cardKey, timer)
  }

  private scheduleEnd(
    deviceId: string,
    token: string,
    endAt: number,
    now: number,
    initial = false,
  ): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearEnd(cardKey)
    const remaining = endAt - now
    // On startup, a past-due persisted deadline waits one merge tick so a synchronous snapshot
    // reporting resumed work can cancel it before firing `end`.
    const delay =
      remaining <= 0
        ? initial
          ? this.options.mergeMs
          : 0
        : Math.min(remaining, MAX_ACTIVITY_TIMER_MS)
    const timer = setTimeout(() => {
      this.endTimers.delete(cardKey)
      const currentNow = this.options.now()
      const state = this.states.get(cardKey)
      if (!state || state.endAt !== endAt) return
      if (currentNow < endAt) {
        this.scheduleEnd(deviceId, token, endAt, currentNow)
        return
      }
      this.fireEnd(deviceId, token)
    }, delay)
    timer.unref?.()
    this.endTimers.set(cardKey, timer)
  }

  private fireEnd(deviceId: string, token: string): void {
    const cardKey = followCardKey(deviceId, token)
    const state = this.states.get(cardKey)
    if (!state) return
    const device = this.options.devices().find((entry) => entry.id === deviceId)
    const matched = device?.push.target?.activity?.follows?.find(
      (item) => item.token === token && followSubjectKey(item.subject) === state.subjectKey,
    )
    if (!device || !matched) {
      this.dropTrack(deviceId, token)
      return
    }
    const inForeground = Boolean(this.options.foreground?.(deviceId))
    // If a snapshot already arrived showing the subject resumed work right before the deadline,
    // cancel the dismissal and transition back to active instead of ending the card.
    if (this.hostActivity) {
      const evaluated = this.evaluate(matched.subject, this.hostActivity, this.options.now(), true)
      if (
        !evaluated.gone &&
        (evaluated.payload.phase === 'working' ||
          evaluated.payload.phase === 'needsYou' ||
          evaluated.payload.phase === 'background')
      ) {
        this.updateCard(deviceId, matched.token, matched.subject, inForeground)
        return
      }
    }
    if (inForeground) {
      this.clearThrottle(cardKey)
      this.options.cancel?.(deviceId, followUpdateKey(token))
      state.fingerprint = ''
      return
    }
    this.sendEnd(deviceId, token, matched.subject, state.endPhase ?? 'done')
  }

  private sendEnd(
    deviceId: string,
    token: string,
    subject: FollowSubject,
    endPhase: 'done' | 'failed' | 'resting',
  ): void {
    const cardKey = followCardKey(deviceId, token)
    this.clearThrottle(cardKey)
    this.clearEnd(cardKey)
    const result = this.options.send({
      deviceId,
      subject: followTagSubject(subject),
      type: 'follow',
      action: 'end',
      token,
      follow: subject,
      endPhase,
    })
    if (result === 'deferred') return
    this.states.delete(cardKey)
    this.options.clearFollowEnd?.(deviceId, token)
  }

  private updateCard(
    deviceId: string,
    token: string,
    subject: FollowSubject,
    inForeground: boolean,
  ): void {
    const cardKey = followCardKey(deviceId, token)
    const subjectKey = followSubjectKey(subject)
    const now = this.options.now()
    const state = this.states.get(cardKey)
    const snap = this.hostActivity

    if (!snap) {
      if (state?.endAt !== undefined) {
        if (now >= state.endAt) this.fireEnd(deviceId, token)
        else this.scheduleEnd(deviceId, token, state.endAt, now)
      }
      return
    }

    const evaluated = this.evaluate(subject, snap, now, Boolean(state?.seenActive))
    if (evaluated.gone) {
      this.clearThrottle(cardKey)
      this.clearEnd(cardKey)
      if (inForeground) {
        this.options.cancel?.(deviceId, followUpdateKey(token))
        this.states.set(cardKey, {
          subject,
          subjectKey,
          seenActive: state?.seenActive ?? false,
          fingerprint: '',
          ...(state?.endPhase ? { endPhase: state.endPhase } : {}),
        })
        return
      }
      this.sendEnd(deviceId, token, subject, state?.endPhase ?? 'resting')
      return
    }

    const raw = evaluated.payload
    const isActive =
      raw.phase === 'working' || raw.phase === 'needsYou' || raw.phase === 'background'

    if (isActive) {
      const hadEnd = state?.endAt !== undefined
      if (hadEnd) {
        this.clearEnd(cardKey)
        this.options.cancel?.(deviceId, followEndKey(token))
        if (!this.options.setFollowActive) {
          this.options.clearFollowEnd?.(deviceId, token)
        }
      }
      if (!state?.seenActive || hadEnd) {
        this.options.setFollowActive?.(deviceId, { token, subject })
      }
      if (inForeground) {
        this.clearThrottle(cardKey)
        this.options.cancel?.(deviceId, followUpdateKey(token))
        this.states.set(cardKey, {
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
        if (refreshIn !== null) this.updateCardIn(deviceId, token, refreshIn)
        return
      }
      const minorWorkingChurn =
        raw.phase === 'working' &&
        Boolean(state?.fingerprint) &&
        state?.fingerprint !== RESTORED_FOLLOW_FINGERPRINT &&
        state?.endAt === undefined &&
        state?.urgentKey === urgentKey &&
        state?.lastSentAt !== undefined
      if (minorWorkingChurn && this.options.runningUpdateMinIntervalMs > 0) {
        const elapsed = now - state!.lastSentAt!
        if (elapsed < this.options.runningUpdateMinIntervalMs) {
          this.updateCardIn(deviceId, token, this.options.runningUpdateMinIntervalMs - elapsed)
          return
        }
      }
      this.clearThrottle(cardKey)
      this.options.send({
        deviceId,
        subject: followTagSubject(subject),
        type: 'follow',
        action: 'update',
        token,
        follow: subject,
        payload: raw,
      })
      this.states.set(cardKey, {
        subject,
        subjectKey,
        seenActive: true,
        fingerprint,
        urgentKey,
        lastSentAt: now,
      })
      if (raw.phase === 'background') {
        this.updateCardIn(deviceId, token, BACKGROUND_REFRESH_MS)
      }
      return
    }

    const enteringTerminal =
      raw.phase === 'failed' || state?.seenActive === true || state?.endAt !== undefined
    if (enteringTerminal) {
      const newerSuccess =
        raw.phase === 'resting' &&
        state?.endPhase === 'failed' &&
        evaluated.outcomeAt !== undefined &&
        state.terminalAt !== undefined &&
        evaluated.outcomeAt > state.terminalAt
      const finalPhase: 'done' | 'failed' =
        raw.phase === 'failed' ? 'failed' : newerSuccess ? 'done' : (state?.endPhase ?? 'done')
      const terminalAt =
        evaluated.outcomeAt ?? (raw.phase === 'failed' || newerSuccess ? now : state?.terminalAt)
      let endAt = newerSuccess ? undefined : state?.endAt
      if (endAt === undefined) {
        endAt = now + FOLLOW_DONE_END_MS
        this.options.setFollowEnd?.(deviceId, { token, subject, endAt, phase: finalPhase })
      } else if (finalPhase === 'failed' && state?.endPhase !== 'failed') {
        this.options.setFollowEnd?.(deviceId, { token, subject, endAt, phase: finalPhase })
      }

      if (now >= endAt) {
        if (inForeground) {
          this.clearThrottle(cardKey)
          this.options.cancel?.(deviceId, followUpdateKey(token))
          this.states.set(cardKey, {
            subject,
            subjectKey,
            seenActive: true,
            fingerprint: '',
            endAt,
            endPhase: finalPhase,
            ...(terminalAt !== undefined ? { terminalAt } : {}),
            ...(state?.terminalPayload && !newerSuccess
              ? { terminalPayload: state.terminalPayload }
              : {}),
          })
          return
        }
        this.sendEnd(deviceId, token, subject, finalPhase)
        return
      }

      const terminal: FollowActivityPayload =
        state?.endAt !== undefined &&
        !newerSuccess &&
        raw.phase === 'resting' &&
        state.terminalPayload
          ? { ...state.terminalPayload, phase: finalPhase }
          : { ...raw, phase: finalPhase }
      this.scheduleEnd(deviceId, token, endAt, now)

      if (inForeground) {
        this.clearThrottle(cardKey)
        this.options.cancel?.(deviceId, followUpdateKey(token))
        this.states.set(cardKey, {
          subject,
          subjectKey,
          seenActive: true,
          fingerprint: '',
          endAt,
          endPhase: finalPhase,
          ...(terminalAt !== undefined ? { terminalAt } : {}),
          terminalPayload: terminal,
        })
        return
      }

      const fingerprint = JSON.stringify(terminal)
      if (
        !newerSuccess &&
        state?.fingerprint === RESTORED_FOLLOW_FINGERPRINT &&
        finalPhase === state.endPhase
      ) {
        this.states.set(cardKey, {
          ...state,
          endAt,
          endPhase: finalPhase,
          ...(terminalAt !== undefined ? { terminalAt } : {}),
          terminalPayload: terminal,
        })
        return
      }
      if (state?.fingerprint === fingerprint) return

      this.clearThrottle(cardKey)
      this.options.send({
        deviceId,
        subject: followTagSubject(subject),
        type: 'follow',
        action: 'update',
        token,
        follow: subject,
        payload: terminal,
      })
      this.states.set(cardKey, {
        subject,
        subjectKey,
        seenActive: true,
        fingerprint,
        urgentKey: followUrgentKey(terminal),
        lastSentAt: now,
        endAt,
        endPhase: finalPhase,
        ...(terminalAt !== undefined ? { terminalAt } : {}),
        terminalPayload: terminal,
      })
      return
    }

    // Followed while already idle and never started working: stay resting, never treat as done.
    this.states.set(cardKey, {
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
      case 'project': {
        if (!meta.scratch && !meta.botMain && meta.projectPath === subject.path) return true
        const tasks = snap.follow?.tasks
        if (!tasks) return false
        if (meta.taskId && tasks[meta.taskId]?.projectPath === subject.path) return true
        if (tasks[sessionId]?.projectPath === subject.path) return true
        for (const task of Object.values(tasks)) {
          if (task.projectPath === subject.path && task.sessionIds?.includes(sessionId)) {
            return true
          }
        }
        return false
      }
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
          allRunningOf(snap).some((item) => item.sessionId === subject.sessionId) ||
          snap.error.some((item) => item.sessionId === subject.sessionId) ||
          snap.ended.some((item) => item.sessionId === subject.sessionId) ||
          allBackgroundOf(snap).some((item) => item.sessionId === subject.sessionId) ||
          Object.hasOwn(snap.waitingMeta, subject.sessionId) ||
          this.options.waiting().has(subject.sessionId)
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

  private evaluate(
    subject: FollowSubject,
    snap: HostActivitySnapshot,
    now: number,
    seenActive: boolean,
  ): { gone: true } | { gone: false; payload: FollowActivityPayload; outcomeAt?: number } {
    if (this.subjectGone(subject, snap)) return { gone: true }

    const waitingSessions: { sessionId: string; count: number; body?: string; title?: string }[] =
      []
    let waitingCount = 0
    for (const [sessionId, ids] of this.options.waiting()) {
      if (ids.size === 0 || !this.coversSession(subject, sessionId, snap)) continue
      const att = this.options.waitingAttention(sessionId)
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

    const running = allRunningOf(snap).filter(
      (item) =>
        !item.waitsOnBackground && this.coversSession(subject, item.sessionId, snap, item.parentId),
    )
    const background = allBackgroundOf(snap).filter((item) =>
      this.coversSession(subject, item.sessionId, snap),
    )
    const errors = snap.error.filter(
      (item) =>
        now - item.endedAt < ERROR_ACTIVITY_MS && this.coversSession(subject, item.sessionId, snap),
    )
    const ended = snap.ended.filter((item) => this.coversSession(subject, item.sessionId, snap))

    // Also inspect `bySession` for recently ended or failed covered sessions already read on desktop.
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

    const errorAtBySession = new Map<string, number>()
    for (const item of errors) {
      const prev = errorAtBySession.get(item.sessionId)
      if (prev === undefined || item.endedAt > prev)
        errorAtBySession.set(item.sessionId, item.endedAt)
    }
    const preferredSessionId = subject.kind === 'session' ? subject.sessionId : undefined
    const sessionFailures: OutcomeCandidate[] = [
      ...errors.map((item) => ({
        at: item.endedAt,
        line: item.body ?? item.title,
        priority: item.sessionId === preferredSessionId ? 3 : 2,
      })),
      ...readFailed.map(({ sessionId, meta }) => ({
        at: meta.endedAt ?? now,
        line: meta.lastLine,
        priority: sessionId === preferredSessionId ? 1 : 0,
      })),
    ]
    const sessionSuccesses = (preferTitle = false): OutcomeCandidate[] => [
      ...ended.map((item) => ({
        at: item.endedAt,
        line: preferTitle ? (item.title ?? item.body) : item.body,
        priority: 2,
      })),
      ...coveredMeta
        .filter(({ sessionId, meta }) => {
          if (meta.failed === true || meta.endedAt === undefined) return false
          const errAt = errorAtBySession.get(sessionId)
          return errAt === undefined || meta.endedAt > errAt
        })
        .map(({ meta }) => ({
          at: meta.endedAt!,
          line: meta.lastLine,
          priority: 1,
        })),
    ]

    const buildLine = (
      sessionId: string,
      waits: boolean,
      includeProjectDetail: boolean,
    ): FollowLine => {
      const run = running.find((item) => item.sessionId === sessionId)
      const wMeta = snap.waitingMeta[sessionId]
      const att = this.options.waitingAttention(sessionId)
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
        if (background.length > 0) {
          const tasks = background.reduce((sum, item) => sum + (item.backgroundTasks ?? 0), 0)
          const line = background[0]?.body ?? background[0]?.title ?? task?.line
          return {
            gone: false,
            payload: {
              phase: 'background',
              count: tasks,
              ...(line ? { line } : {}),
              ...progress,
            },
          }
        }
        const taskFailures: OutcomeCandidate[] = [
          ...sessionFailures,
          ...(task?.error === true
            ? [{ at: task.endedAt ?? now, line: task.line ?? task.title, priority: 4 }]
            : []),
        ]
        const taskSuccesses: OutcomeCandidate[] = [
          ...sessionSuccesses(false),
          ...(task && task.status === 'done' && !task.error && task.endedAt !== undefined
            ? [{ at: task.endedAt, line: task.line, priority: 3 }]
            : []),
        ]
        const resolved = resolveTerminalOutcome(taskFailures, taskSuccesses)
        if (resolved.phase === 'failed') {
          return {
            gone: false,
            outcomeAt: resolved.at,
            payload: {
              phase: 'failed',
              count: 0,
              ...(resolved.line ? { line: resolved.line } : {}),
              ...progress,
            },
          }
        }
        const line = resolved.line ?? firstEnded?.body ?? task?.line
        return {
          gone: false,
          ...(resolved.at !== undefined ? { outcomeAt: resolved.at } : {}),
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
        const resolved = resolveTerminalOutcome(sessionFailures, sessionSuccesses(false))
        if (resolved.phase === 'failed') {
          return {
            gone: false,
            outcomeAt: resolved.at,
            payload: {
              phase: 'failed',
              count: 0,
              ...(resolved.line ? { line: resolved.line } : {}),
            },
          }
        }
        const line = resolved.line ?? ended[0]?.body ?? parentMeta.lastLine
        return {
          gone: false,
          ...(resolved.at !== undefined ? { outcomeAt: resolved.at } : {}),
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
        const resolved = resolveTerminalOutcome(sessionFailures, sessionSuccesses(false))
        if (resolved.phase === 'failed') {
          return {
            gone: false,
            outcomeAt: resolved.at,
            payload: {
              phase: 'failed',
              count: 0,
              ...(resolved.line ? { line: resolved.line } : {}),
            },
          }
        }
        const latestMeta = [...coveredMeta]
          .filter((item) => item.meta.failed !== true && (item.meta.lastLine || item.meta.files))
          .sort((a, b) => (b.meta.endedAt ?? 0) - (a.meta.endedAt ?? 0))[0]
        const line = resolved.line ?? ended[0]?.body ?? latestMeta?.meta.lastLine
        const files = ended[0]?.changedFiles ?? latestMeta?.meta.files
        return {
          gone: false,
          ...(resolved.at !== undefined ? { outcomeAt: resolved.at } : {}),
          payload: {
            phase: 'resting',
            count: 0,
            ...(line ? { line } : {}),
            ...(files ? { files } : {}),
          },
        }
      }

      case 'project': {
        const projectTasks = Object.entries(snap.follow?.tasks ?? {}).filter(
          ([, task]) => task.projectPath === subject.path,
        )
        const waitingTaskRows: FollowLine[] = []
        const waitingTaskSessions = new Set<string>()
        let extraTaskNeeds = 0
        for (const [taskId, task] of projectTasks) {
          if (!task.needsYou) continue
          const alreadyWaiting =
            waitingSet.has(taskId) || (task.sessionIds ?? []).some((sid) => waitingSet.has(sid))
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
        const coveredRunningIds = new Set(running.map((item) => item.sessionId))
        const extraRunningTasks: [
          string,
          NonNullable<HostActivitySnapshot['follow']>['tasks'] extends
            Record<string, infer T> | undefined
            ? T
            : never,
        ][] = []
        const runningTaskRows: FollowLine[] = []
        for (const [taskId, task] of projectTasks) {
          if (task.status !== 'running' || task.error || task.needsYou) continue
          const alreadyTracked =
            coveredRunningIds.has(taskId) ||
            waitingSet.has(taskId) ||
            waitingTaskSessions.has(taskId) ||
            (task.sessionIds ?? []).some(
              (sid) =>
                coveredRunningIds.has(sid) || waitingSet.has(sid) || waitingTaskSessions.has(sid),
            )
          if (alreadyTracked) continue
          extraRunningTasks.push([taskId, task])
          runningTaskRows.push({
            id: taskId,
            title: task.title || 'Workflow',
            ...(task.steps ? { steps: task.steps } : {}),
            ...(task.done !== undefined && task.total !== undefined
              ? { done: task.done, total: task.total }
              : {}),
            waits: false,
          })
        }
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
            ...runningTaskRows,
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
        const totalRunning = running.length + extraRunningTasks.length
        if (totalRunning > 0) {
          const sinceCandidates = [
            ...running.map((item) => item.turnStartedAt),
            ...extraRunningTasks
              .map(([, task]) => task.since)
              .filter((val): val is number => val !== undefined),
          ]
          const since =
            sinceCandidates.length > 0
              ? sinceCandidates.reduce((min, val) => Math.min(min, val), sinceCandidates[0]!)
              : undefined
          const lines = [
            ...runningNotWaiting.map((item) => buildLine(item.sessionId, false, false)),
            ...runningTaskRows,
          ].slice(0, MAX_FOLLOW_LINES)
          const line =
            runningNotWaiting[0]?.title ??
            running[0]?.title ??
            extraRunningTasks[0]?.[1].title ??
            extraRunningTasks[0]?.[1].line
          return {
            gone: false,
            payload: {
              phase: 'working',
              count: totalRunning,
              ...(line ? { line } : {}),
              ...(since !== undefined ? { since } : {}),
              ...(lines.length > 0 ? { lines } : {}),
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
        const projectFailures: OutcomeCandidate[] = [
          ...sessionFailures,
          ...projectTasks
            .filter(
              ([, task]) =>
                task.error === true &&
                (task.endedAt === undefined || now - task.endedAt < ERROR_ACTIVITY_MS),
            )
            .map(([, task]) => ({
              at: task.endedAt ?? now,
              line: task.line ?? task.title,
              priority: 2,
            })),
        ]
        const projectSuccesses: OutcomeCandidate[] = [
          ...sessionSuccesses(true),
          ...projectTasks
            .filter(
              ([, task]) => task.status === 'done' && !task.error && task.endedAt !== undefined,
            )
            .map(([, task]) => ({
              at: task.endedAt!,
              line: task.line ?? task.title,
              priority: 1,
            })),
        ]
        const resolved = resolveTerminalOutcome(projectFailures, projectSuccesses)
        if (resolved.phase === 'failed') {
          return {
            gone: false,
            outcomeAt: resolved.at,
            payload: {
              phase: 'failed',
              count: 0,
              ...(resolved.line ? { line: resolved.line } : {}),
              ...extras,
            },
          }
        }
        const latestMeta = [...coveredMeta]
          .filter((item) => item.meta.failed !== true && item.meta.lastLine)
          .sort((a, b) => (b.meta.endedAt ?? 0) - (a.meta.endedAt ?? 0))[0]
        const line = resolved.line ?? ended[0]?.title ?? ended[0]?.body ?? latestMeta?.meta.lastLine
        return {
          gone: false,
          ...(resolved.at !== undefined ? { outcomeAt: resolved.at } : {}),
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
