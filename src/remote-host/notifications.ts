// A host's notifications to its devices: what each device set over the channel, kept with it in
// the device file, what the agent host reports through the host's parent, and the notifier and the
// senders between them, the push gateway's for APNs and Web Push's for browsers. Only a host with
// its Ed25519 key has them, since every push is signed.

import { attentionBackgroundTasks } from '@shared/attention'
import { parseAttentionParts } from '@shared/attention-parts'
import { t } from '@shared/hosts-text'
import type {
  HostActivityBackground,
  HostActivityFollowData,
  HostActivityFollowTask,
  HostActivityLimit,
  HostActivityRunning,
  HostActivitySessionMeta,
  HostActivitySnapshot,
  HostActivityWaitingMeta,
} from '@shared/host-control'
import { addLogSecret } from '@shared/log/process-log'
import type { PairedDevice } from '@shared/remote/device'
import type { HostAttention } from '@shared/remote/host-admin'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import {
  DEFAULT_CHOICES,
  MAX_FOLLOW_PATH,
  encodeSealed,
  followSubjectKey,
  pushTag,
  type DevicePush,
  type FollowStepState,
  type LiveQuickOption,
  type LiveQuickOptions,
  type LiveQuickOptionStyle,
  type NotificationsState,
  type NotificationsUpdate,
  type PushActions,
  type PushFollowTarget,
  type StoredFollowEnd,
} from '@shared/remote/push'
import type { RelayKey } from '@shared/remote/relay'
import { MAX_WITHDRAWN, type NotificationsWithdrawn } from '@shared/remote/web-push'
import { cutText } from '@shared/whole-text'
import type { LogFn } from '../agent-host/storage'
import { publicKeyBytes, type DeviceStore } from './devices'
import {
  DEVICE_REQUEST_SUBJECT,
  Notifier,
  type Attention,
  type AttentionKind,
  type NotifierDevice,
  type PushJob,
} from './notifier'
import { PushSender, type PushSenderOptions, type PushTokenKind } from './push-sender'
import { isUsableSubscription, openWebPushSecrets, storeWebPush } from './web-push'
import { WebPushSender } from './web-push-sender'

export interface DeviceNotificationsOptions {
  devices: DeviceStore
  key: RelayKey
  hostId: string
  /** The push gateway's origin. */
  url: string
  hostName(): string
  token(): string | null
  /** Signed-in Kettu account id, or null when explicitly signed out; omit when unknown. */
  account?(): string | null
  /** Whether the device shows the session in front now. */
  showing(deviceId: string, sessionId: string): boolean
  /** Whether the device is connected and in the foreground, as a browser's page in view. */
  foreground(deviceId: string): boolean
  /** Sessions the device last showed in front (retained while backgrounded) for Live Activity focus. */
  focusedSessions?(deviceId: string): readonly string[]
  /** Sends a message to the device's connected sessions, if it has any. */
  tell(deviceId: string, message: NotificationsWithdrawn): void
  /** The key browsers' subscriptions are sealed with in the device file. */
  storeKey: Uint8Array
  log: LogFn
  fetch?: typeof fetch
  now?: () => number
  mergeMs?: number
  retry?: PushSenderOptions['retry']
}

const KINDS: readonly string[] = [
  'permission',
  'turn-ended',
  'error',
  'routine-ended',
  'routine-paused',
  'plan-limit',
] satisfies AttentionKind[]

const MAX_TEXT = 4000
const MAX_FRONT_DEVICES = 1000
const MAX_FOLLOW_ACTIVITY_ITEMS = 2000

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200

const isPath = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_FOLLOW_PATH &&
  !value.includes('\0')

const FOLLOW_STEP_STATES = new Set<FollowStepState>([
  'not_reached',
  'waiting',
  'running',
  'needs_you',
  'done',
  'error',
])

function parseStepStates(value: unknown): FollowStepState[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: FollowStepState[] = []
  for (const item of value.slice(0, 100)) {
    if (typeof item === 'string' && FOLLOW_STEP_STATES.has(item as FollowStepState)) {
      out.push(item as FollowStepState)
    }
  }
  return out.length > 0 ? out : undefined
}

function parseRunningItems(arr: unknown[], limit: number): HostActivityRunning[] {
  const out: HostActivityRunning[] = []
  for (const item of arr.slice(0, limit)) {
    if (typeof item !== 'object' || item === null) continue
    const r = item as Record<string, unknown>
    if (
      !isId(r.sessionId) ||
      !isId(r.agentId) ||
      typeof r.title !== 'string' ||
      typeof r.turnStartedAt !== 'number'
    ) {
      continue
    }
    const planRaw =
      typeof r.plan === 'object' && r.plan !== null ? (r.plan as Record<string, unknown>) : null
    const plan =
      planRaw &&
      typeof planRaw.done === 'number' &&
      typeof planRaw.total === 'number' &&
      planRaw.total > 0
        ? {
            done: planRaw.done,
            total: planRaw.total,
            ...(typeof planRaw.current === 'string' && planRaw.current
              ? { current: cutText(planRaw.current, 200) }
              : {}),
            ...(typeof planRaw.lastCompleted === 'string' && planRaw.lastCompleted
              ? { lastCompleted: cutText(planRaw.lastCompleted, 200) }
              : {}),
          }
        : undefined
    out.push({
      sessionId: r.sessionId,
      agentId: r.agentId,
      title: cutText(r.title, 200),
      turnStartedAt: r.turnStartedAt,
      ...(typeof r.project === 'string' && r.project ? { project: cutText(r.project, 120) } : {}),
      ...(typeof r.body === 'string' && r.body ? { body: cutText(r.body, 300) } : {}),
      ...(typeof r.phase === 'string' && r.phase ? { phase: cutText(r.phase, 40) } : {}),
      ...(typeof r.activityKind === 'string' && r.activityKind
        ? { activityKind: r.activityKind.slice(0, 40) }
        : {}),
      ...(plan ? { plan } : {}),
      ...(typeof r.parentId === 'string' || r.parentId === null ? { parentId: r.parentId } : {}),
      ...(r.waitsOnBackground === true ? { waitsOnBackground: true as const } : {}),
    })
  }
  return out
}

function parseRecentItems(arr: unknown[], limit: number): HostActivityBackground[] {
  const out: HostActivityBackground[] = []
  for (const item of arr.slice(0, limit)) {
    if (typeof item !== 'object' || item === null) continue
    const r = item as Record<string, unknown>
    if (
      !isId(r.sessionId) ||
      !isId(r.agentId) ||
      typeof r.title !== 'string' ||
      typeof r.endedAt !== 'number'
    ) {
      continue
    }
    out.push({
      sessionId: r.sessionId,
      agentId: r.agentId,
      title: cutText(r.title, 200),
      endedAt: r.endedAt,
      ...(typeof r.body === 'string' && r.body ? { body: cutText(r.body, 300) } : {}),
      ...(typeof r.project === 'string' && r.project ? { project: cutText(r.project, 120) } : {}),
      ...(typeof r.workedMs === 'number' && Number.isFinite(r.workedMs) && r.workedMs >= 0
        ? { workedMs: r.workedMs }
        : {}),
      ...(typeof r.changedFiles === 'number' &&
      Number.isInteger(r.changedFiles) &&
      r.changedFiles > 0
        ? { changedFiles: r.changedFiles }
        : {}),
      ...(typeof r.exitCode === 'number' && Number.isInteger(r.exitCode)
        ? { exitCode: r.exitCode }
        : {}),
      ...(typeof r.backgroundTasks === 'number' &&
      Number.isInteger(r.backgroundTasks) &&
      r.backgroundTasks > 0
        ? { backgroundTasks: r.backgroundTasks }
        : {}),
      ...(r.turnOpen === true ? { turnOpen: true as const } : {}),
    })
  }
  return out
}

function parseFollowData(value: unknown): HostActivityFollowData | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const bySession: Record<string, HostActivitySessionMeta> = {}
  if (
    typeof raw.bySession === 'object' &&
    raw.bySession !== null &&
    !Array.isArray(raw.bySession)
  ) {
    let count = 0
    for (const [sid, entry] of Object.entries(raw.bySession as Record<string, unknown>)) {
      if (count >= 2000) break
      if (!isId(sid) || typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        continue
      }
      const m = entry as Record<string, unknown>
      const steps = parseStepStates(m.steps)
      const meta: HostActivitySessionMeta = {
        ...(isId(m.botId) ? { botId: m.botId } : {}),
        ...(typeof m.botName === 'string' && m.botName ? { botName: cutText(m.botName, 120) } : {}),
        ...(m.botMain === true ? { botMain: true as const } : {}),
        ...(isPath(m.projectPath) ? { projectPath: m.projectPath } : {}),
        ...(m.scratch === true ? { scratch: true as const } : {}),
        ...(isId(m.parentId) ? { parentId: m.parentId } : {}),
        ...(isId(m.taskId) ? { taskId: m.taskId } : {}),
        ...(steps ? { steps } : {}),
        ...(typeof m.pullRequest === 'number' &&
        Number.isSafeInteger(m.pullRequest) &&
        m.pullRequest > 0
          ? { pullRequest: m.pullRequest }
          : {}),
        ...(typeof m.files === 'number' && Number.isSafeInteger(m.files) && m.files > 0
          ? { files: m.files }
          : {}),
        ...(typeof m.lastLine === 'string' && m.lastLine
          ? { lastLine: cutText(m.lastLine, 300) }
          : {}),
        ...(m.failed === true ? { failed: true as const } : {}),
        ...(typeof m.endedAt === 'number' && Number.isFinite(m.endedAt) && m.endedAt >= 0
          ? { endedAt: m.endedAt }
          : {}),
        ...(typeof m.scheduled === 'number' && Number.isSafeInteger(m.scheduled) && m.scheduled > 0
          ? { scheduled: m.scheduled }
          : {}),
        ...(typeof m.nextScheduledAt === 'number' &&
        Number.isFinite(m.nextScheduledAt) &&
        m.nextScheduledAt >= 0
          ? { nextScheduledAt: m.nextScheduledAt }
          : {}),
      }
      if (Object.keys(meta).length > 0) {
        bySession[sid] = meta
        count++
      }
    }
  }
  let sessions: string[] | undefined
  if (Array.isArray(raw.sessions)) {
    sessions = []
    for (const item of raw.sessions.slice(0, 10_000)) {
      if (isId(item)) sessions.push(item)
    }
  }
  let bots: NonNullable<HostActivityFollowData['bots']> | undefined
  if (typeof raw.bots === 'object' && raw.bots !== null && !Array.isArray(raw.bots)) {
    bots = {}
    let count = 0
    for (const [botId, entry] of Object.entries(raw.bots as Record<string, unknown>)) {
      if (count >= 500) break
      if (!isId(botId) || typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        continue
      }
      const b = entry as Record<string, unknown>
      if (typeof b.name !== 'string') continue
      bots[botId] = {
        name: cutText(b.name, 120),
        ...(isId(b.mainSessionId) ? { mainSessionId: b.mainSessionId } : {}),
        ...(b.paused === true ? { paused: true as const } : {}),
      }
      count++
    }
  }
  let projects: NonNullable<HostActivityFollowData['projects']> | undefined
  if (typeof raw.projects === 'object' && raw.projects !== null && !Array.isArray(raw.projects)) {
    projects = {}
    let count = 0
    for (const [projectPath, entry] of Object.entries(raw.projects as Record<string, unknown>)) {
      if (count >= 1000) break
      if (
        !isPath(projectPath) ||
        typeof entry !== 'object' ||
        entry === null ||
        Array.isArray(entry)
      ) {
        continue
      }
      const p = entry as Record<string, unknown>
      if (typeof p.name !== 'string') continue
      projects[projectPath] = { name: cutText(p.name, 120) }
      count++
    }
  }
  let tasks: Record<string, HostActivityFollowTask> | undefined
  if (typeof raw.tasks === 'object' && raw.tasks !== null && !Array.isArray(raw.tasks)) {
    tasks = {}
    let count = 0
    for (const [taskId, entry] of Object.entries(raw.tasks as Record<string, unknown>)) {
      if (count >= 500) break
      if (!isId(taskId) || typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        continue
      }
      const t = entry as Record<string, unknown>
      if (typeof t.title !== 'string' || (t.status !== 'running' && t.status !== 'done')) continue
      const steps = parseStepStates(t.steps)
      const sessionIds = Array.isArray(t.sessionIds)
        ? t.sessionIds.slice(0, 100).filter(isId)
        : undefined
      tasks[taskId] = {
        title: cutText(t.title, 200),
        ...(isPath(t.projectPath) ? { projectPath: t.projectPath } : {}),
        status: t.status,
        ...(t.needsYou === true ? { needsYou: true as const } : {}),
        ...(t.error === true ? { error: true as const } : {}),
        ...(steps ? { steps } : {}),
        ...(typeof t.done === 'number' && Number.isSafeInteger(t.done) && t.done >= 0
          ? { done: t.done }
          : {}),
        ...(typeof t.total === 'number' && Number.isSafeInteger(t.total) && t.total > 0
          ? { total: t.total }
          : {}),
        ...(typeof t.line === 'string' && t.line ? { line: cutText(t.line, 300) } : {}),
        ...(typeof t.since === 'number' && Number.isFinite(t.since) && t.since >= 0
          ? { since: t.since }
          : {}),
        ...(typeof t.endedAt === 'number' && Number.isFinite(t.endedAt) && t.endedAt >= 0
          ? { endedAt: t.endedAt }
          : {}),
        ...(sessionIds && sessionIds.length > 0 ? { sessionIds } : {}),
      }
      count++
    }
  }
  const running = Array.isArray(raw.running)
    ? parseRunningItems(raw.running, MAX_FOLLOW_ACTIVITY_ITEMS)
    : []
  const background = Array.isArray(raw.background)
    ? parseRecentItems(raw.background, MAX_FOLLOW_ACTIVITY_ITEMS)
    : []
  if (
    Object.keys(bySession).length === 0 &&
    running.length === 0 &&
    background.length === 0 &&
    sessions === undefined &&
    bots === undefined &&
    projects === undefined &&
    tasks === undefined
  ) {
    return undefined
  }
  return {
    bySession,
    ...(running.length > 0 ? { running } : {}),
    ...(background.length > 0 ? { background } : {}),
    ...(sessions !== undefined ? { sessions } : {}),
    ...(bots !== undefined ? { bots } : {}),
    ...(projects !== undefined ? { projects } : {}),
    ...(tasks !== undefined ? { tasks } : {}),
  }
}

function parseAnswer(value: unknown): { optionId: string; label: string } | null {
  if (typeof value !== 'object' || value === null) return null
  const { optionId, name } = value as Record<string, unknown>
  return isId(optionId) && typeof name === 'string' && name.length > 0 && name.length <= 200
    ? { optionId, label: name }
    : null
}

const ACTION_KINDS = new Set(['execute', 'edit', 'review', 'question'])
const OPTION_STYLES = new Set<LiveQuickOptionStyle>(['normal', 'recommended', 'allow', 'deny'])

/** 校验跨进程传入的灵动岛快捷选项，严格限制最多 3 项并防御超长字符串。 */
function parseQuickOptions(value: unknown): LiveQuickOptions | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (raw.target !== 'question' && raw.target !== 'permission') return null
  const rawItems = Array.isArray(raw.items) ? raw.items : []
  const items: LiveQuickOption[] = []
  for (const entry of rawItems.slice(0, 3)) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as Record<string, unknown>
    if (!isId(item.id) || typeof item.label !== 'string') continue
    const label = cutText(item.label.trim(), 80)
    if (!label) continue
    const style =
      typeof item.style === 'string' && OPTION_STYLES.has(item.style as LiveQuickOptionStyle)
        ? (item.style as LiveQuickOptionStyle)
        : 'normal'
    items.push({ id: item.id, label, style })
  }
  const total =
    typeof raw.total === 'number' && Number.isInteger(raw.total) && raw.total >= items.length
      ? raw.total
      : items.length
  const questionCount =
    typeof raw.questionCount === 'number' &&
    Number.isInteger(raw.questionCount) &&
    raw.questionCount >= 1
      ? raw.questionCount
      : 1
  const multiSelect = raw.multiSelect === true
  if (items.length === 0 && total === 0 && questionCount <= 1) return null
  return { target: raw.target, total, questionCount, multiSelect, items }
}

/**
 * An attention message from the host's parent, as the remote host reads it; null when it is not
 * one. The parent passes on the agent host's, so it is checked like any message across processes.
 */
export function parseAttention(value: unknown): Attention | null {
  if (typeof value !== 'object' || value === null) return null
  const {
    kind,
    sessionId,
    agentId,
    changedFiles,
    level,
    key,
    title,
    body,
    request,
    front,
    reminder,
    inboxItemId,
    parts,
  } = value as Record<string, unknown>
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return null
  if (typeof title !== 'string' || typeof body !== 'string') return null
  if (title.length > MAX_TEXT || body.length > MAX_TEXT) return null
  const attention: Attention = {
    kind: kind as AttentionKind,
    title,
    body,
    inFront: false,
    devices: [],
  }
  if (kind === 'routine-paused' || kind === 'plan-limit') {
    if (!isId(agentId)) return null
    attention.agentId = agentId
    if (kind === 'plan-limit') {
      if (isId(key)) attention.limitKey = key
      if (level === 'near') attention.limitLevel = 'warning'
      else if (level === 'reached' || level === 'reset') attention.limitLevel = level
    }
  } else {
    if (!isId(sessionId)) return null
    attention.sessionId = sessionId
    if (kind === 'turn-ended' && typeof reminder === 'object' && reminder !== null) {
      attention.reminder = true
    }
    if (kind === 'turn-ended' && isId(inboxItemId)) {
      attention.inboxItemId = inboxItemId
    }
    if (isId(agentId)) attention.agentId = agentId
    if (
      typeof changedFiles === 'number' &&
      Number.isInteger(changedFiles) &&
      changedFiles > 0 &&
      changedFiles <= 10_000
    ) {
      attention.changedFiles = changedFiles
    }
    const background = attentionBackgroundTasks(value as HostAttention)
    if (background > 0) attention.body = t('push.stillRunning', { count: background, body })
    const made = parseAttentionParts(parts)
    if (made && (made.kind === 'turn-ended' ? kind === 'turn-ended' : kind === 'permission')) {
      attention.parts = made
    }
  }
  if (kind === 'permission' && typeof request === 'object' && request !== null) {
    const { id, allow, deny, actionKind, quickOptions, diffAdded, diffRemoved } = request as Record<
      string,
      unknown
    >
    if (isId(id)) {
      attention.requestId = id
      const allowed = parseAnswer(allow)
      if (allowed) {
        const denied = parseAnswer(deny)
        const actions: PushActions = { allow: allowed, ...(denied ? { deny: denied } : {}) }
        attention.actions = actions
      }
      if (typeof actionKind === 'string' && ACTION_KINDS.has(actionKind)) {
        attention.actionKind = actionKind as 'execute' | 'edit' | 'review' | 'question'
      }
      const parsedQuick = parseQuickOptions(quickOptions)
      if (parsedQuick) attention.quickOptions = parsedQuick
      if (typeof diffAdded === 'number' && Number.isInteger(diffAdded) && diffAdded >= 0) {
        attention.diffAdded = diffAdded
      }
      if (typeof diffRemoved === 'number' && Number.isInteger(diffRemoved) && diffRemoved >= 0) {
        attention.diffRemoved = diffRemoved
      }
    }
  }
  if (typeof front === 'object' && front !== null) {
    const { any, local, devices } = front as Record<string, unknown>
    attention.inFront = any === true
    if (typeof local === 'boolean') attention.localInFront = local
    if (Array.isArray(devices)) {
      attention.devices = devices.slice(0, MAX_FRONT_DEVICES).filter(isId)
    }
  }
  return attention
}

/** What waits for an answer by session, as the parent passes it on; null when it is not that. */
export function parseWaiting(value: unknown): Record<string, string[]> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const waiting: Record<string, string[]> = {}
  for (const [sessionId, ids] of Object.entries(value)) {
    if (!isId(sessionId) || !Array.isArray(ids) || !ids.every(isId)) return null
    waiting[sessionId] = ids
  }
  return waiting
}

/** 校验并解析父进程转发的主机实时活动快照，防御跨进程非法字段。 */
export function parseHostActivity(value: unknown): HostActivitySnapshot | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.running) || !Array.isArray(raw.error) || !Array.isArray(raw.ended)) {
    return null
  }
  const running = parseRunningItems(raw.running, 50)
  let limit: HostActivityLimit | null = null
  if (typeof raw.limit === 'object' && raw.limit !== null) {
    const l = raw.limit as Record<string, unknown>
    if (isId(l.agentId) && typeof l.label === 'string' && l.label) {
      limit = {
        agentId: l.agentId,
        label: cutText(l.label, 60),
        ...(typeof l.planLabel === 'string' && l.planLabel
          ? { planLabel: cutText(l.planLabel, 80) }
          : {}),
        ...(typeof l.resetsAt === 'number' ? { resetsAt: l.resetsAt } : {}),
        ...(typeof l.pausedSessions === 'number' && l.pausedSessions > 0
          ? { pausedSessions: l.pausedSessions }
          : {}),
        ...(typeof l.pausedAt === 'number' && Number.isFinite(l.pausedAt) && l.pausedAt >= 0
          ? { pausedAt: l.pausedAt }
          : {}),
      }
    }
  }
  const waitingMeta: Record<string, HostActivityWaitingMeta> = {}
  if (
    typeof raw.waitingMeta === 'object' &&
    raw.waitingMeta !== null &&
    !Array.isArray(raw.waitingMeta)
  ) {
    for (const [sid, val] of Object.entries(raw.waitingMeta as Record<string, unknown>)) {
      if (!isId(sid) || typeof val !== 'object' || val === null) continue
      const m = val as Record<string, unknown>
      if (!isId(m.agentId) || typeof m.title !== 'string' || typeof m.since !== 'number') continue
      waitingMeta[sid] = {
        agentId: m.agentId,
        title: cutText(m.title, 200),
        since: m.since,
        ...(typeof m.project === 'string' && m.project ? { project: cutText(m.project, 120) } : {}),
      }
    }
  }
  const follow = parseFollowData(raw.follow)
  return {
    running,
    error: parseRecentItems(raw.error, 10),
    ended: parseRecentItems(raw.ended, 10),
    ...(Array.isArray(raw.background) ? { background: parseRecentItems(raw.background, 10) } : {}),
    limit,
    waitingMeta,
    ...(follow ? { follow } : {}),
  }
}

export class DeviceNotifications {
  private readonly notifier: Notifier
  private readonly sender: PushSender
  private readonly webSender: WebPushSender
  private readonly publicKey: string
  /**
   * Per browser, the tags of its notifications withdrawn since one of the same subject was sent,
   * by subject, oldest first. A push cannot withdraw a notification, so the page closes these.
   */
  private readonly withdrawn = new Map<string, Map<string, string>>()
  /** The discovery request the devices were told of, told once however often it changes. */
  private toldRequest: number | null = null

  constructor(private readonly options: DeviceNotificationsOptions) {
    const { devices } = options
    this.publicKey = encodeSealed(options.key.publicKey)
    for (const device of devices.list()) {
      registerTargetSecrets(devices.push(device.id)?.target ?? null)
    }
    this.sender = new PushSender({
      url: options.url,
      key: options.key,
      hostId: options.hostId,
      hostName: options.hostName,
      token: options.token,
      signedOut: () => options.account !== undefined && options.account() === null,
      device: (id) => {
        const device = devices.get(id)
        const push = devices.push(id)
        return device && push ? { publicKey: device.publicKey, push } : null
      },
      unregistered: (deviceId, token, value) => void this.unregistered(deviceId, token, value),
      shouldSend: (job) => this.notifier.isJobValid(job),
      activityStartNotSent: (job) => this.notifier.activityStartNotSent(job),
      deferredEndQueued: (job, tokenValue) => this.settleEnd(job, tokenValue),
      deferredEndDropped: (job, tokenValue) => this.settleEnd(job, tokenValue),
      log: options.log,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.retry ? { retry: options.retry } : {}),
    })
    this.webSender = new WebPushSender({
      key: options.key,
      hostId: options.hostId,
      hostName: options.hostName,
      device: (id) => {
        const device = devices.get(id)
        const push = devices.push(id)
        return device && push?.web
          ? { publicKey: device.publicKey, web: push.web, details: push.choices.details }
          : null
      },
      secrets: (deviceId, web) => openWebPushSecrets(web, deviceId, options.storeKey),
      gone: (deviceId, endpoint) => void this.webGone(deviceId, endpoint),
      log: options.log,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.retry ? { retry: options.retry } : {}),
    })
    this.notifier = new Notifier({
      devices: () =>
        devices.list().flatMap((device): NotifierDevice[] => {
          const push = devices.push(device.id)
          return push ? [{ id: device.id, push }] : []
        }),
      showing: options.showing,
      // A browser's page in view shows what the host tells it; Web Push is for a page in the
      // background or closed, which then shows none of its own.
      notifiesItself: (deviceId) => {
        const push = devices.push(deviceId)
        return Boolean(push?.web && !push.target && options.foreground(deviceId))
      },
      foreground: options.foreground,
      ...(options.focusedSessions ? { focusedSessions: options.focusedSessions } : {}),
      send: (job) => {
        const spentUpdateToken =
          job.type === 'activity' && job.action === 'end'
            ? devices.push(job.deviceId)?.target?.activity?.update
            : undefined
        const spentFollowToken =
          job.type === 'follow' && job.action === 'end' ? job.token : undefined
        const result = this.sender.send(job)
        this.sendWeb(job)
        // An ended activity's token is spent only once PushSender accepted the end push (or the
        // account is signed out so no later retry will run); keep it while deferred for a token.
        if (result === 'queued' || result === 'duplicate' || result === 'signed-out') {
          if (spentUpdateToken) {
            void this.dropActivityToken(job.deviceId, spentUpdateToken)
          }
          if (spentFollowToken) {
            void this.dropFollowToken(job.deviceId, spentFollowToken)
          }
        }
        return result
      },
      cancel: (deviceId, key) => this.sender.cancel(deviceId, key),
      setFollowActive: (deviceId, entry) => void this.setFollowActive(deviceId, entry),
      setFollowEnd: (deviceId, entry) => void this.setFollowEnd(deviceId, entry),
      clearFollowEnd: (deviceId, token) => void this.clearFollowEnd(deviceId, token),
      ...(options.now ? { now: options.now } : {}),
      ...(options.mergeMs === undefined ? {} : { mergeMs: options.mergeMs }),
    })
  }

  /** What `notifications.get` answers the device. */
  state(deviceId: string): NotificationsState {
    const push = this.options.devices.push(deviceId)
    const target = push?.target
    const withdrawn = this.withdrawn.get(deviceId)
    return {
      choices: push?.choices ?? DEFAULT_CHOICES,
      target: {
        apns: Boolean(target),
        activityStart: Boolean(target?.activity?.start),
        activityUpdate: Boolean(target?.activity?.update),
        ...(target?.activity?.version === undefined
          ? {}
          : { activityVersion: target.activity.version }),
        activityKey: Boolean(target?.activity?.key),
        activityFollows: target?.activity?.follows?.length ?? 0,
      },
      web: push?.web
        ? { endpoint: push.web.endpoint, withdrawn: withdrawn ? [...withdrawn.values()] : [] }
        : null,
      signedIn: this.options.token() !== null,
      host: { id: this.options.hostId, key: this.publicKey },
    }
  }

  /**
   * `notifications.set`: the device's new target, subscription or choices, kept with it; null when
   * the device is gone, `invalid` for a subscription whose keys are not ones.
   */
  async update(
    deviceId: string,
    update: NotificationsUpdate,
  ): Promise<NotificationsState | 'invalid' | null> {
    const { devices } = this.options
    const before = devices.push(deviceId)
    const target = update.target === undefined ? (before?.target ?? null) : update.target
    registerTargetSecrets(target)
    let web = before?.web
    if (update.web === null) web = undefined
    else if (update.web) {
      if (!isUsableSubscription(update.web)) return 'invalid'
      const { endpoint, auth, vapid } = update.web
      for (const secret of [endpoint, auth, vapid.privateKey]) addLogSecret(secret)
      web = storeWebPush(update.web, deviceId, this.options.storeKey)
    }
    // A new subscription shows none of the old one's notifications.
    if (web?.endpoint !== before?.web?.endpoint) this.withdrawn.delete(deviceId)
    const followEnds = pruneFollowEnds(before?.followEnds, target)
    const followActive = pruneFollowActive(before?.followActive, target, followEnds)
    const next: DevicePush = {
      target,
      ...(web ? { web } : {}),
      choices: { ...(before?.choices ?? DEFAULT_CHOICES), ...update.choices },
      ...(followEnds.length > 0 ? { followEnds } : {}),
      ...(followActive.length > 0 ? { followActive } : {}),
    }
    if (!(await devices.setPush(deviceId, next))) return null
    this.sender.pruneDeviceDeferred(deviceId)
    this.notifier.deviceChanged()
    return this.state(deviceId)
  }

  attention(attention: Attention): void {
    this.notifier.attention(attention)
  }

  setWaiting(sessions: Record<string, string[]>): void {
    this.notifier.setWaiting(sessions)
  }

  setActivity(activity: HostActivitySnapshot): void {
    this.notifier.setActivity(activity)
  }

  seen(sessionId: string): void {
    this.notifier.seen(sessionId)
  }

  setPresent(present: boolean): void {
    this.notifier.setPresent(present)
  }

  /** Re-evaluates device Live Activities when a device's foreground or connection state changes. */
  deviceChanged(): void {
    this.notifier.deviceChanged()
  }

  /** Replays any deferred `end` pushes once an access token becomes available again. */
  tokenChanged(): void {
    this.sender.tokenChanged()
  }

  /** Drops any deferred `end` pushes when the host signs out or switches accounts. */
  accountChanged(): void {
    this.sender.accountChanged()
  }

  /** A device of the account asks to be added, which the devices hear until it ends. */
  discoveryChanged({ requestId, request }: DiscoveryRequestEvent): void {
    if (request.state === 'closed') {
      if (this.toldRequest !== requestId) return
      this.toldRequest = null
      this.notifier.withdrawNotice(DEVICE_REQUEST_SUBJECT)
      return
    }
    if (this.toldRequest === requestId) return
    this.toldRequest = requestId
    const host = this.options.hostName()
    this.notifier.deviceNotice({
      subject: DEVICE_REQUEST_SUBJECT,
      event: { kind: 'device-request', requestId },
      title: t('push.deviceRequestTitle', { device: request.device.name, host }),
      body: t('push.deviceRequestBody'),
    })
  }

  /** A device joined: every other device hears it. */
  deviceJoined(device: PairedDevice): void {
    const host = this.options.hostName()
    this.notifier.deviceNotice(
      {
        subject: `device-joined:${device.id}`,
        event: { kind: 'device-joined', deviceId: device.id },
        title: t('push.deviceJoinedTitle', { device: device.name, host }),
        body: t('push.deviceJoinedBody'),
      },
      device.id,
    )
  }

  /** A device was removed, and its notifications with it. */
  forget(deviceId: string): void {
    this.notifier.forget(deviceId)
    this.sender.forget(deviceId)
    this.withdrawn.delete(deviceId)
  }

  stop(): void {
    this.notifier.stop()
    this.sender.stop()
    this.webSender.stop()
  }

  /**
   * A job for a browser: an alert goes as Web Push. Discovery approval requests are excluded from
   * Web Push because only the host computer and paired native mobile apps can approve them. A
   * withdrawal cannot be silent in browsers, so its tag is kept for the page to close when open.
   */
  private sendWeb(job: PushJob): void {
    if (
      job.type === 'activity' ||
      job.type === 'follow' ||
      job.subject === DEVICE_REQUEST_SUBJECT
    ) {
      return
    }
    if (!this.options.devices.push(job.deviceId)?.web) return
    const kept = this.withdrawn.get(job.deviceId)
    if (job.type === 'alert') {
      kept?.delete(job.subject)
      this.webSender.send(job)
      return
    }
    void this.withdraw(job.deviceId, job.subject)
  }

  private async withdraw(deviceId: string, subject: string): Promise<void> {
    const key = publicKeyBytes(this.options.devices.get(deviceId)?.publicKey)
    if (!key) return
    const tag = await pushTag(key, this.options.hostId, subject)
    const kept = this.withdrawn.get(deviceId) ?? new Map<string, string>()
    kept.delete(subject)
    kept.set(subject, tag)
    for (const oldest of kept.keys()) {
      if (kept.size <= MAX_WITHDRAWN) break
      kept.delete(oldest)
    }
    this.withdrawn.set(deviceId, kept)
    this.options.tell(deviceId, { type: 'notifications.withdrawn', tags: [tag] })
  }

  /** The push service dropped the subscription: the browser hears nothing until it sends one. */
  private async webGone(deviceId: string, endpoint: string): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    if (push?.web?.endpoint !== endpoint) return
    await devices.setPush(deviceId, {
      target: push.target,
      choices: push.choices,
      ...(push.followEnds?.length ? { followEnds: push.followEnds } : {}),
      ...(push.followActive?.length ? { followActive: push.followActive } : {}),
    })
    this.withdrawn.delete(deviceId)
    this.notifier.deviceChanged()
  }

  private async unregistered(
    deviceId: string,
    token: PushTokenKind,
    tokenValue?: string,
  ): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    if (!push?.target) return
    if (token === 'activity-follow') {
      if (!tokenValue) return
      const existing = push.target.activity?.follows
      if (!existing?.some((item) => item.token === tokenValue)) return
      const nextFollows = existing.filter((item) => item.token !== tokenValue)
      const target = withoutEmptyActivity({
        ...push.target,
        activity: {
          ...push.target.activity,
          follows: nextFollows.length > 0 ? nextFollows : undefined,
        },
      })
      const followEnds = pruneFollowEnds(push.followEnds, target)
      const followActive = pruneFollowActive(push.followActive, target, followEnds)
      await devices.setPush(deviceId, withFollowState(push, target, followEnds, followActive))
      this.notifier.deviceChanged()
      return
    }
    // Ignore stale 410s from an older token that has already been replaced.
    if (token === 'device' && tokenValue && push.target.apns.token !== tokenValue) return
    if (token === 'activity-start' && tokenValue && push.target.activity?.start !== tokenValue) {
      return
    }
    if (token === 'activity-update' && tokenValue && push.target.activity?.update !== tokenValue) {
      return
    }
    // A dead device token ends every push to it; a dead activity token only that activity's.
    const target =
      token === 'device'
        ? null
        : withoutEmptyActivity({
            ...push.target,
            activity: {
              ...push.target.activity,
              ...(token === 'activity-start' ? { start: undefined } : { update: undefined }),
            },
          })
    const followEnds = pruneFollowEnds(push.followEnds, target)
    const followActive = pruneFollowActive(push.followActive, target, followEnds)
    await devices.setPush(deviceId, withFollowState(push, target, followEnds, followActive))
    this.notifier.deviceChanged()
  }

  private settleEnd(job: PushJob, tokenValue: string): void {
    if (job.type === 'activity' && job.action === 'end') {
      void this.dropActivityToken(job.deviceId, tokenValue)
    } else if (job.type === 'follow' && job.action === 'end') {
      this.notifier.followEndSettled(job.deviceId, tokenValue)
      void this.dropFollowToken(job.deviceId, tokenValue)
    }
  }

  private async dropActivityToken(deviceId: string, spentToken?: string): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    const current = push?.target?.activity?.update
    if (!push?.target || !current || (spentToken && current !== spentToken)) return
    const target = withoutEmptyActivity({
      ...push.target,
      activity: { ...push.target.activity, update: undefined },
    })
    await devices.setPush(deviceId, { ...push, target })
  }

  private async dropFollowToken(deviceId: string, spentToken: string): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    const existing = push?.target?.activity?.follows
    if (!push?.target || !existing?.some((item) => item.token === spentToken)) return
    const nextFollows = existing.filter((item) => item.token !== spentToken)
    const target = withoutEmptyActivity({
      ...push.target,
      activity: {
        ...push.target.activity,
        follows: nextFollows.length > 0 ? nextFollows : undefined,
      },
    })
    const followEnds = pruneFollowEnds(push.followEnds, target)
    const followActive = pruneFollowActive(push.followActive, target, followEnds)
    await devices.setPush(deviceId, withFollowState(push, target, followEnds, followActive))
  }

  private async setFollowActive(deviceId: string, entry: PushFollowTarget): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    const follows = push?.target?.activity?.follows
    if (!push?.target || !follows?.length) return
    const key = followSubjectKey(entry.subject)
    if (
      !follows.some((item) => item.token === entry.token && followSubjectKey(item.subject) === key)
    ) {
      return
    }
    const followEnds = (push.followEnds ?? []).filter(
      (item) => item.token !== entry.token && followSubjectKey(item.subject) !== key,
    )
    const alreadyActive =
      push.followActive?.some(
        (item) => item.token === entry.token && followSubjectKey(item.subject) === key,
      ) ?? false
    if (alreadyActive && followEnds.length === (push.followEnds?.length ?? 0)) return
    const followActive = (push.followActive ?? []).filter(
      (item) => item.token !== entry.token && followSubjectKey(item.subject) !== key,
    )
    followActive.push(entry)
    await devices.setPush(deviceId, withFollowState(push, push.target, followEnds, followActive))
  }

  private async setFollowEnd(deviceId: string, entry: StoredFollowEnd): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    const follows = push?.target?.activity?.follows
    if (!push?.target || !follows?.length) return
    const key = followSubjectKey(entry.subject)
    if (
      !follows.some((item) => item.token === entry.token && followSubjectKey(item.subject) === key)
    ) {
      return
    }
    const followEnds = (push.followEnds ?? []).filter(
      (item) => item.token !== entry.token && followSubjectKey(item.subject) !== key,
    )
    followEnds.push(entry)
    const followActive = (push.followActive ?? []).filter(
      (item) => item.token !== entry.token && followSubjectKey(item.subject) !== key,
    )
    await devices.setPush(deviceId, withFollowState(push, push.target, followEnds, followActive))
  }

  private async clearFollowEnd(deviceId: string, token: string): Promise<void> {
    const { devices } = this.options
    const push = devices.push(deviceId)
    const hadEnd = push?.followEnds?.some((item) => item.token === token) ?? false
    const hadActive = push?.followActive?.some((item) => item.token === token) ?? false
    if (!push || (!hadEnd && !hadActive)) return
    const nextEnds = (push.followEnds ?? []).filter((item) => item.token !== token)
    const nextActive = (push.followActive ?? []).filter((item) => item.token !== token)
    await devices.setPush(deviceId, withFollowState(push, push.target, nextEnds, nextActive))
  }
}

function withFollowState(
  push: DevicePush,
  target: DevicePush['target'],
  followEnds: StoredFollowEnd[],
  followActive: PushFollowTarget[],
): DevicePush {
  return {
    target,
    ...(push.web ? { web: push.web } : {}),
    choices: push.choices,
    ...(followEnds.length > 0 ? { followEnds } : {}),
    ...(followActive.length > 0 ? { followActive } : {}),
  }
}

function registerTargetSecrets(target: DevicePush['target']): void {
  if (!target) return
  addLogSecret(target.apns.token)
  if (target.activity?.start) addLogSecret(target.activity.start)
  if (target.activity?.update) addLogSecret(target.activity.update)
  for (const follow of target.activity?.follows ?? []) addLogSecret(follow.token)
}

function pruneFollowEnds(
  ends: readonly StoredFollowEnd[] | undefined,
  target: DevicePush['target'],
): StoredFollowEnd[] {
  if (!ends?.length || !target?.activity?.follows?.length) return []
  const allowed = new Map<string, string>()
  for (const item of target.activity.follows) {
    allowed.set(item.token, followSubjectKey(item.subject))
  }
  return ends.filter((entry) => allowed.get(entry.token) === followSubjectKey(entry.subject))
}

function pruneFollowActive(
  active: readonly PushFollowTarget[] | undefined,
  target: DevicePush['target'],
  ends: readonly StoredFollowEnd[],
): PushFollowTarget[] {
  if (!active?.length || !target?.activity?.follows?.length) return []
  const allowed = new Map<string, string>()
  for (const item of target.activity.follows) {
    allowed.set(item.token, followSubjectKey(item.subject))
  }
  const endedTokens = new Set(ends.map((entry) => entry.token))
  const endedSubjects = new Set(ends.map((entry) => followSubjectKey(entry.subject)))
  return active.filter((entry) => {
    const key = followSubjectKey(entry.subject)
    return (
      allowed.get(entry.token) === key && !endedTokens.has(entry.token) && !endedSubjects.has(key)
    )
  })
}

/** A target without the Live Activity tokens that are gone, preserving capability metadata. */
function withoutEmptyActivity(target: NonNullable<DevicePush['target']>): DevicePush['target'] {
  const start = target.activity?.start
  const update = target.activity?.update
  const version = target.activity?.version
  const key = target.activity?.key
  const follows = target.activity?.follows?.length ? target.activity.follows : undefined
  const { apns } = target
  if (!start && !update && version === undefined && key === undefined && !follows) return { apns }
  return {
    apns,
    activity: {
      ...(start ? { start } : {}),
      ...(update ? { update } : {}),
      ...(version === undefined ? {} : { version }),
      ...(key === undefined ? {} : { key }),
      ...(follows ? { follows } : {}),
    },
  }
}
